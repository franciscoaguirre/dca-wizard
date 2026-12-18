/**
 * Chopsticks checks for the dotUSD (Asset Hub swap) path.
 *
 * The wizard's dotUSD proposal parks a periodic `PolkadotXcm.send` on the
 * Collectives scheduler; every tick Transacts an AssetConversion swap on Asset
 * Hub as the Fellowship Treasury account. These helpers locate that task in the
 * forked Collectives agenda, dry-run its XCM on the forked Asset Hub, advance to
 * the first tick, and report swap events and dotUSD balance deltas.
 */

import type { ChopsticksClients } from "./setup";
import { advanceAllBlocks } from "./setup";
import { DECIMALS } from "./constants";
import {
  dryRunSwapTick,
  findSwapTickTask,
  snapshotBalances,
} from "../server/dotusd-chain";
import type { BalancesSnapshot } from "../src/dry-run/protocol";

const show = (value: unknown) =>
  JSON.stringify(value, (_, v) => (typeof v === "bigint" ? v.toString() : v));

function fmt(amount: bigint, decimals: number): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = amount / divisor;
  const frac = (amount % divisor).toString().padStart(decimals, "0").replace(/0+$/, "") || "0";
  return `${whole.toLocaleString()}.${frac}`;
}

export function printDotUsdSnapshot(label: string, snapshot: BalancesSnapshot) {
  console.log(`\n  ${label}`);
  console.log(`    FT DOT          : ${fmt(BigInt(snapshot.ftDot), DECIMALS.DOT)}`);
  console.log(`    FT dotUSD       : ${fmt(BigInt(snapshot.ftDotUsd), DECIMALS.DOTUSD)}`);
  console.log(`    Salary dotUSD   : ${fmt(BigInt(snapshot.salaryDotUsd), DECIMALS.DOTUSD)}`);
  console.log(
    `    Pool reserves   : ${fmt(BigInt(snapshot.poolDot), DECIMALS.DOT)} DOT / ${fmt(BigInt(snapshot.poolDotUsd), DECIMALS.DOTUSD)} dotUSD`,
  );
}

export function printDotUsdDelta(before: BalancesSnapshot, after: BalancesSnapshot) {
  const delta = (field: keyof BalancesSnapshot) => BigInt(after[field]) - BigInt(before[field]);
  console.log(`\n  Deltas (after − before)`);
  console.log(`    FT DOT          : ${fmt(delta("ftDot"), DECIMALS.DOT)}`);
  console.log(`    FT dotUSD       : +${fmt(delta("ftDotUsd"), DECIMALS.DOTUSD)}`);
  console.log(`    Salary dotUSD   : +${fmt(delta("salaryDotUsd"), DECIMALS.DOTUSD)}`);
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
  const before = await snapshotBalances(clients);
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
  const dryRun = await dryRunSwapTick(clients, task.message);
  console.log(`  Dry run execution_result: ${dryRun.detail}`);
  for (const event of dryRun.events) {
    if (["AssetConversion", "Assets", "Balances", "PolkadotXcm"].includes(event.section)) {
      console.log(`    event ${event.section}.${event.method}: ${show(event.payload)}`);
    }
  }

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
  const after = await snapshotBalances(clients);
  printDotUsdSnapshot("After", after);
  printDotUsdDelta(before, after);

  const remainingTask = await findSwapTickTask(clients);
  if (remainingTask) {
    console.log(
      `\n  Next tick at block ${remainingTask.block}, remaining ${remainingTask.remaining}`,
    );
  }
}
