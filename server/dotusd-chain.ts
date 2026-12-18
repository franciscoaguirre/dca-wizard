/**
 * dotUSD reads on a forked Collectives + Asset Hub, shared by the dry-run server
 * and the CLI harness (test/asset-hub-swap.ts).
 *
 *   - balance and pool snapshots
 *   - locating the swap-tick task on the Collectives scheduler
 *   - dry-running one tick's XCM on Asset Hub exactly as Collectives sends it
 */

import type { TypedApi } from 'polkadot-api';
import {
  XcmV2JunctionBodyPart,
  XcmV3JunctionBodyId,
  XcmV5Instruction,
  XcmV5Junction,
  XcmV5Junctions,
  XcmVersionedLocation,
  XcmVersionedXcm,
  type collectives,
  type dotAh,
} from '@polkadot-api/descriptors';
import { ACCOUNTS, ASSET_HUB_ASSETS, PARACHAIN_IDS } from '../src/api/constants';
import { DOT_ASSET_ID_V5, assetHubLocalAssetLocationV5 } from '../src/governance/xcm-messages';
import type { BalancesSnapshot } from '../src/dry-run/protocol';

export const DOTUSD_ID = ASSET_HUB_ASSETS.polkadot.DOTUSD;
export const DOTUSD_LOCATION = assetHubLocalAssetLocationV5(DOTUSD_ID);

export interface DotUsdChains {
  ahApi: TypedApi<typeof dotAh>;
  collectivesApi: TypedApi<typeof collectives>;
}

type AgendaTask = NonNullable<
  Awaited<ReturnType<DotUsdChains['collectivesApi']['query']['Scheduler']['Agenda']['getValue']>>[number]
>;

export interface SwapTickTask {
  block: number;
  /** Index of the task within its block's agenda. */
  index: number;
  /** Tasks (Some entries) in the same agenda block, ours included. */
  tasksInBlock: number;
  task: AgendaTask;
  periodBlocks: number | null;
  remaining: number | null;
  message: XcmVersionedXcm;
}

export async function snapshotBalances(chains: DotUsdChains): Promise<BalancesSnapshot> {
  const api = chains.ahApi;
  const [ft, mainTreasury, ftDotUsd, salaryDotUsd, reserves] = await Promise.all([
    api.query.System.Account.getValue(ACCOUNTS.FELLOWSHIP_TREASURY),
    api.query.System.Account.getValue(ACCOUNTS.MAIN_TREASURY),
    api.query.Assets.Account.getValue(DOTUSD_ID, ACCOUNTS.FELLOWSHIP_TREASURY),
    api.query.Assets.Account.getValue(DOTUSD_ID, ACCOUNTS.FELLOWSHIP_SALARY),
    api.apis.AssetConversionApi.get_reserves(DOT_ASSET_ID_V5, DOTUSD_LOCATION),
  ]);
  return {
    ftDot: ft.data.free.toString(),
    ftDotUsd: (ftDotUsd?.balance ?? 0n).toString(),
    salaryDotUsd: (salaryDotUsd?.balance ?? 0n).toString(),
    mainTreasuryDot: mainTreasury.data.free.toString(),
    poolDot: (reserves?.[0] ?? 0n).toString(),
    poolDotUsd: (reserves?.[1] ?? 0n).toString(),
  };
}

/** Pool quote for `dotIn` DOT → dotUSD, fees included; null when the pool cannot quote. */
export async function quoteDotUsd(chains: DotUsdChains, dotIn: bigint): Promise<bigint | null> {
  const quote = await chains.ahApi.apis.AssetConversionApi.quote_price_exact_tokens_for_tokens(
    DOT_ASSET_ID_V5,
    DOTUSD_LOCATION,
    dotIn,
    true,
  );
  return quote ?? null;
}

/** dotUSD per DOT as a decimal string with 6 fractional digits. */
export function poolPrice(snapshot: Pick<BalancesSnapshot, 'poolDot' | 'poolDotUsd'>): string {
  const dot = BigInt(snapshot.poolDot);
  if (dot === 0n) return '0.000000';
  // dotUSD has 6 decimals and DOT 10: price × 10^6 = dotUsd × 10^10 / dot.
  const scaled = (BigInt(snapshot.poolDotUsd) * 10n ** 10n) / dot;
  return `${scaled / 10n ** 6n}.${(scaled % 10n ** 6n).toString().padStart(6, '0')}`;
}

async function decodeTaskMessage(
  chains: DotUsdChains,
  task: AgendaTask,
): Promise<XcmVersionedXcm | null> {
  const api = chains.collectivesApi;
  const bytes =
    task.call.type === 'Inline'
      ? task.call.value
      : task.call.type === 'Lookup'
        ? await api.query.Preimage.PreimageFor.getValue([task.call.value.hash, task.call.value.len])
        : undefined;
  if (!bytes) return null;
  try {
    const decoded = (await api.txFromCallData(bytes)).decodedCall as {
      type: string;
      value: { type: string; value: { message: XcmVersionedXcm } };
    };
    if (decoded.type !== 'PolkadotXcm' || decoded.value.type !== 'send') return null;
    const message = decoded.value.value.message;
    if (message.type !== 'V5' || !message.value.some((instruction) => instruction.type === 'Transact')) {
      return null;
    }
    return message;
  } catch {
    return null;
  }
}

/** The swap-tick task in one agenda block, if any. */
export async function swapTickTaskAt(chains: DotUsdChains, block: number): Promise<SwapTickTask | null> {
  const agenda = await chains.collectivesApi.query.Scheduler.Agenda.getValue(block);
  const tasksInBlock = agenda.filter(Boolean).length;
  for (const [index, task] of agenda.entries()) {
    if (!task) continue;
    const message = await decodeTaskMessage(chains, task);
    if (!message) continue;
    return {
      block,
      index,
      tasksInBlock,
      task,
      periodBlocks: task.maybe_periodic ? task.maybe_periodic[0] : null,
      remaining: task.maybe_periodic ? task.maybe_periodic[1] : null,
      message,
    };
  }
  return null;
}

/**
 * The earliest future swap-tick task anywhere in the Collectives agenda: a
 * `PolkadotXcm.send` whose V5 message carries a `Transact`. Scans every agenda
 * entry, so prefer `swapTickTaskAt` when the block is known.
 */
export async function findSwapTickTask(chains: DotUsdChains): Promise<SwapTickTask | null> {
  const api = chains.collectivesApi;
  const [now, agenda] = await Promise.all([
    api.query.System.Number.getValue(),
    api.query.Scheduler.Agenda.getEntries(),
  ]);
  const blocks = agenda
    .map((entry) => entry.keyArgs[0])
    .filter((block) => block >= now)
    .sort((a, b) => a - b);
  for (const block of blocks) {
    const found = await swapTickTaskAt(chains, block);
    if (found) return found;
  }
  return null;
}

/** "Stopped at instruction 5 (ExpectationFalse)" from an XCM outcome. */
function describeOutcome(outcome: { type: string; value: unknown }): string {
  const error = (outcome.value as { error?: { index?: number; error?: { type?: string } } } | undefined)?.error;
  const reason = error?.error?.type ?? (outcome.value as { type?: string } | undefined)?.type ?? 'unknown error';
  return error?.index !== undefined
    ? `Stopped at XCM instruction ${error.index + 1} (${reason})`
    : `${outcome.type} (${reason})`;
}

export interface TickDryRun {
  ok: boolean;
  detail: string;
  /** Pallet-assets account that paid out dotUSD (the pool), when the swap ran. */
  poolAccount: string | null;
  events: Array<{ section: string; method: string; payload: unknown }>;
}

/**
 * Dry-run a tick's XCM on Asset Hub as it arrives from Collectives: origin is
 * the sibling Collectives chain and the message starts with
 * DescendOrigin(Architects plurality), which `PolkadotXcm.send` prepends.
 */
export async function dryRunSwapTick(chains: DotUsdChains, message: XcmVersionedXcm): Promise<TickDryRun> {
  if (message.type !== 'V5') throw new Error('expected a V5 message');
  const architectsInterior = XcmV5Junctions.X2([
    XcmV5Junction.Plurality({ id: XcmV3JunctionBodyId.Technical(), part: XcmV2JunctionBodyPart.Voice() }),
    XcmV5Junction.GeneralIndex(4n),
  ] as const);
  const xcm = XcmVersionedXcm.V5([XcmV5Instruction.DescendOrigin(architectsInterior), ...message.value]);
  const origin = XcmVersionedLocation.V5({
    parents: 1,
    interior: XcmV5Junctions.X1(XcmV5Junction.Parachain(PARACHAIN_IDS.polkadot.COLLECTIVES)),
  });

  const result = await chains.ahApi.apis.DryRunApi.dry_run_xcm(origin, xcm);
  if (!result.success) {
    return { ok: false, detail: `Dry run API error: ${JSON.stringify(result.value)}`, poolAccount: null, events: [] };
  }
  const execution = result.value.execution_result;
  const events = result.value.emitted_events.map((event) => {
    const outer = event as { type: string; value: { type: string; value: unknown } };
    return { section: outer.type, method: outer.value.type, payload: outer.value.value };
  });
  const poolWithdrawal = events.find(
    (event) =>
      event.section === 'Assets' &&
      event.method === 'Withdrawn' &&
      (event.payload as { asset_id: number }).asset_id === DOTUSD_ID,
  );
  const ok = execution.type === 'Complete';
  return {
    ok,
    detail: ok ? 'Executed completely' : describeOutcome(execution),
    poolAccount: poolWithdrawal ? (poolWithdrawal.payload as { who: string }).who : null,
    events,
  };
}
