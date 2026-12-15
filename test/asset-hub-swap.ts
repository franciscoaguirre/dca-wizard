/**
 * Chopsticks checks for the dotUSD (Asset Hub swap) path.
 *
 * The wizard's dotUSD proposal parks a periodic `PolkadotXcm.send` on the
 * Collectives scheduler; every tick Transacts an AssetConversion swap on Asset
 * Hub as the Fellowship Treasury account. These helpers locate that task in the
 * forked Collectives agenda, dry-run its XCM on the forked Asset Hub, advance to
 * the first tick, and report swap events and dotUSD balance deltas.
 */

import { Binary } from "polkadot-api";
import {
  XcmVersionedLocation,
  XcmVersionedXcm,
  XcmV5Instruction,
  XcmV5Junction,
  XcmV5Junctions,
  XcmV3JunctionBodyId,
  XcmV2JunctionBodyPart,
} from "@polkadot-api/descriptors";
import type { ChopsticksClients } from "./setup";
import { advanceAllBlocks } from "./setup";
import { ACCOUNTS, ASSET_HUB_ASSETS, DECIMALS, PARACHAIN_IDS } from "./constants";
import { DOT_ASSET_ID_V5, assetHubLocalAssetLocationV5 } from "../src/governance/xcm-messages";

const DOTUSD_ID = ASSET_HUB_ASSETS.polkadot.DOTUSD;
const show = (value: unknown) =>
  JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

function fmt(amount: bigint, decimals: number): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = amount / divisor;
  const frac = (amount % divisor).toString().padStart(decimals, "0").replace(/0+$/, "") || "0";
  return `${whole.toLocaleString()}.${frac}`;
}

export interface DotUsdSnapshot {
  ftDot: bigint;
  ftDotUsd: bigint;
  salaryDotUsd: bigint;
  poolDot: bigint;
  poolDotUsd: bigint;
}

export async function snapshotDotUsd(clients: ChopsticksClients): Promise<DotUsdSnapshot> {
  const api = clients.ahApi;
  const [ft, ftDotUsd, salaryDotUsd, reserves] = await Promise.all([
    api.query.System.Account.getValue(ACCOUNTS.FELLOWSHIP_TREASURY),
    api.query.Assets.Account.getValue(DOTUSD_ID, ACCOUNTS.FELLOWSHIP_TREASURY),
    api.query.Assets.Account.getValue(DOTUSD_ID, ACCOUNTS.FELLOWSHIP_SALARY),
    api.apis.AssetConversionApi.get_reserves(
      DOT_ASSET_ID_V5,
      assetHubLocalAssetLocationV5(DOTUSD_ID),
    ),
  ]);
  return {
    ftDot: ft.data.free,
    ftDotUsd: ftDotUsd?.balance ?? 0n,
    salaryDotUsd: salaryDotUsd?.balance ?? 0n,
    poolDot: reserves?.[0] ?? 0n,
    poolDotUsd: reserves?.[1] ?? 0n,
  };
}

export function printDotUsdSnapshot(label: string, snapshot: DotUsdSnapshot) {
  console.log(`\n  ${label}`);
  console.log(`    FT DOT          : ${fmt(snapshot.ftDot, DECIMALS.DOT)}`);
  console.log(`    FT dotUSD       : ${fmt(snapshot.ftDotUsd, DECIMALS.DOTUSD)}`);
  console.log(`    Salary dotUSD   : ${fmt(snapshot.salaryDotUsd, DECIMALS.DOTUSD)}`);
  console.log(
    `    Pool reserves   : ${fmt(snapshot.poolDot, DECIMALS.DOT)} DOT / ${fmt(snapshot.poolDotUsd, DECIMALS.DOTUSD)} dotUSD`,
  );
}

export function printDotUsdDelta(before: DotUsdSnapshot, after: DotUsdSnapshot) {
  console.log(`\n  Deltas (after − before)`);
  console.log(`    FT DOT          : ${fmt(after.ftDot - before.ftDot, DECIMALS.DOT)}`);
  console.log(`    FT dotUSD       : +${fmt(after.ftDotUsd - before.ftDotUsd, DECIMALS.DOTUSD)}`);
  console.log(`    Salary dotUSD   : +${fmt(after.salaryDotUsd - before.salaryDotUsd, DECIMALS.DOTUSD)}`);
}

export interface SwapTickTask {
  block: number;
  periodBlocks: number | null;
  remaining: number | null;
  message: XcmVersionedXcm;
}

/**
 * Find the first future Collectives agenda task that is a `PolkadotXcm.send`
 * whose V5 message carries a `Transact` (the swap tick).
 */
export async function findSwapTickTask(clients: ChopsticksClients): Promise<SwapTickTask | null> {
  const api = clients.collectivesApi;
  const [now, agenda] = await Promise.all([
    api.query.System.Number.getValue(),
    api.query.Scheduler.Agenda.getEntries(),
  ]);

  const candidates: SwapTickTask[] = [];
  for (const entry of agenda) {
    const block = entry.keyArgs[0];
    if (block < now) continue;
    for (const task of entry.value) {
      if (!task) continue;
      let bytes: Binary | undefined;
      if (task.call.type === "Inline") {
        bytes = task.call.value;
      } else if (task.call.type === "Lookup") {
        bytes = await api.query.Preimage.PreimageFor.getValue([
          task.call.value.hash,
          task.call.value.len,
        ]);
      }
      if (!bytes) continue;
      try {
        const decoded = (await api.txFromCallData(bytes)).decodedCall as {
          type: string;
          value: { type: string; value: { message: XcmVersionedXcm } };
        };
        if (decoded.type !== "PolkadotXcm" || decoded.value.type !== "send") continue;
        const message = decoded.value.value.message;
        if (message.type !== "V5") continue;
        if (!message.value.some((instruction) => instruction.type === "Transact")) continue;
        candidates.push({
          block,
          periodBlocks: task.maybe_periodic ? task.maybe_periodic[0] : null,
          remaining: task.maybe_periodic ? task.maybe_periodic[1] : null,
          message,
        });
      } catch {
        continue;
      }
    }
  }
  candidates.sort((a, b) => a.block - b.block);
  return candidates[0] ?? null;
}

/**
 * Dry-run the swap tick on Asset Hub exactly as it would arrive from Collectives:
 * origin = sibling Collectives, message = DescendOrigin(Architects plurality) +
 * the scheduled XCM. Surfaces barrier / alias / dispatch problems with a real
 * error code before any blocks are burned.
 */
export async function dryRunSwapTick(clients: ChopsticksClients, task: SwapTickTask) {
  if (task.message.type !== "V5") throw new Error("expected a V5 message");
  const architectsInterior = XcmV5Junctions.X2([
    XcmV5Junction.Plurality({
      id: XcmV3JunctionBodyId.Technical(),
      part: XcmV2JunctionBodyPart.Voice(),
    }),
    XcmV5Junction.GeneralIndex(4n),
  ] as const);
  const xcm = XcmVersionedXcm.V5([
    XcmV5Instruction.DescendOrigin(architectsInterior),
    ...task.message.value,
  ]);
  const origin = XcmVersionedLocation.V5({
    parents: 1,
    interior: XcmV5Junctions.X1(XcmV5Junction.Parachain(PARACHAIN_IDS.polkadot.COLLECTIVES)),
  });

  const result = await clients.ahApi.apis.DryRunApi.dry_run_xcm(origin, xcm);
  if (!result.success) {
    console.log(`  Dry run failed: ${show(result.value)}`);
    return result;
  }
  console.log(`  Dry run execution_result: ${show(result.value.execution_result)}`);
  for (const event of result.value.emitted_events) {
    const e = event as { type: string; value: { type: string; value: unknown } };
    if (["AssetConversion", "Assets", "Balances", "PolkadotXcm"].includes(e.type)) {
      console.log(`    event ${e.type}.${e.value.type}: ${show(e.value.value)}`);
    }
  }
  return result;
}

/**
 * Advance Asset Hub block by block, printing swap and message-queue events.
 */
export async function monitorAssetHubSwapEvents(clients: ChopsticksClients, blocks: number) {
  let swaps = 0;
  for (let i = 0; i < blocks; i++) {
    const block = await clients.ahApi.query.System.Number.getValue();
    const [swapEvents, processed] = await Promise.all([
      clients.ahApi.event.AssetConversion.SwapExecuted.pull(),
      clients.ahApi.event.MessageQueue.Processed.pull(),
    ]);
    for (const event of processed) {
      console.log(`  [AH ${block}] MessageQueue.Processed success=${event.payload.success}`);
    }
    for (const event of swapEvents) {
      swaps++;
      const p = event.payload;
      console.log(
        `  [AH ${block}] AssetConversion.SwapExecuted who=${p.who} send_to=${p.send_to} in=${fmt(p.amount_in, DECIMALS.DOT)} DOT out=${fmt(p.amount_out, DECIMALS.DOTUSD)} dotUSD`,
      );
    }
    await clients.ahClient._request("dev_newBlock", [{ count: 1 }]);
  }
  return swaps;
}

/** Build Collectives blocks in chunks, logging progress. */
async function advanceCollectivesTo(clients: ChopsticksClients, targetBlock: number) {
  let now = await clients.collectivesApi.query.System.Number.getValue();
  while (now < targetBlock) {
    const step = Math.min(20, targetBlock - now);
    await clients.collectivesClient._request("dev_newBlock", [{ count: step }]);
    now = await clients.collectivesApi.query.System.Number.getValue();
    console.log(`  Collectives at block ${now} / ${targetBlock}`);
  }
}

/**
 * Full dotUSD check: snapshot → locate tick → dry run → advance to the tick →
 * deliver to Asset Hub → report swap events and balance deltas.
 */
export async function runDotUsdChecks(clients: ChopsticksClients) {
  console.log("\n[dotUSD · 1] Snapshot before the first tick\n");
  const before = await snapshotDotUsd(clients);
  printDotUsdSnapshot("Before", before);

  console.log("\n[dotUSD · 2] Locating the swap tick on the Collectives scheduler\n");
  const task = await findSwapTickTask(clients);
  if (!task) {
    console.log("  No swap-tick task found in the Collectives agenda.");
    return;
  }
  const now = await clients.collectivesApi.query.System.Number.getValue();
  console.log(
    `  Tick at block ${task.block} (now ${now}), period ${task.periodBlocks}, remaining ${task.remaining}`,
  );

  console.log("\n[dotUSD · 3] Dry-running the tick XCM on Asset Hub\n");
  await dryRunSwapTick(clients, task);

  console.log("\n[dotUSD · 4] Advancing Collectives to the tick block\n");
  await advanceCollectivesTo(clients, task.block + 1);
  const dispatched = await clients.collectivesApi.event.Scheduler.Dispatched.pull();
  for (const event of dispatched) {
    console.log(`  Collectives Scheduler.Dispatched result=${show(event.payload.result)}`);
  }
  const feesPaid = await clients.collectivesApi.event.PolkadotXcm.FeesPaid.pull();
  for (const event of feesPaid) {
    console.log(`  Collectives PolkadotXcm.FeesPaid: ${show(event.payload)}`);
  }

  console.log("\n[dotUSD · 5] Delivering the XCM to Asset Hub\n");
  await advanceAllBlocks(clients, 2);
  const swaps = await monitorAssetHubSwapEvents(clients, 4);
  console.log(`  ${swaps} SwapExecuted event(s)`);

  console.log("\n[dotUSD · 6] Snapshot after the first tick\n");
  const after = await snapshotDotUsd(clients);
  printDotUsdSnapshot("After", after);
  printDotUsdDelta(before, after);

  const remainingTask = await findSwapTickTask(clients);
  if (remainingTask) {
    console.log(
      `\n  Next tick at block ${remainingTask.block}, remaining ${remainingTask.remaining}`,
    );
  }
}
