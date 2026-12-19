/**
 * Ongoing Fellowship DCA status.
 *
 * Detects whether a DCA the Fellowship already set up is live, from its two
 * on-chain footprints:
 *
 *  1. Hydration — `DCA.schedule`s whose `owner` is the Fellowship Treasury pallet
 *     sovereign account on Hydration (the authoritative DOT→HOLLAR signal).
 *  2. Collectives — periodic tasks parked in `Scheduler.Agenda` as `PolkadotXcm.send`
 *     calls to Asset Hub, of two kinds:
 *       - HOLLAR "cash-out" returns that deposit accumulated HOLLAR back to the
 *         Fellowship Treasury / Salary accounts on Asset Hub (InitiateTransfer).
 *       - dotUSD swap ticks that Transact an AssetConversion swap as the Fellowship
 *         Treasury account, paying the beneficiaries directly (Transact).
 */

import { useEffect, useState } from 'react';
import { getSs58AddressInfo } from 'polkadot-api';
import {
  ACCOUNTS,
  ASSET_HUB_ASSETS,
  HYDRATION_ASSETS,
  type NetworkType,
  type TargetAsset,
} from './constants';
import { getHydrationApi } from './clients/hydration';
import { getCollectivesApi } from './clients/collectives';
import { getAssetHubApi } from './clients/dotAh';
import { getFellowshipTreasurySovereignOnHydration } from '../governance/dca-setup';
import { providerModeChange$ } from './clients/provider-mode';

export interface HydrationSchedule {
  id: number;
  /** DOT sold per trade (planck, 10 decimals). */
  amountPerTrade: bigint;
  /** Blocks between trades. */
  period: number;
  /** Next planned execution block, if tracked. */
  nextExecutionBlock: number | null;
}

export interface HydrationDcaStatus {
  /** FT sovereign account on Hydration that owns the schedules. */
  owner: string;
  schedules: HydrationSchedule[];
  /**
   * Owner's free DOT balance on Hydration (asset_in). The wizard schedules with
   * `total_amount: 0`, so the DCA trades until this balance is exhausted — this
   * is the real "DOT left to convert", not `DCA.RemainingAmounts`.
   */
  dotRemaining: bigint;
  /**
   * Owner's free HOLLAR balance on Hydration (asset_out) — the proceeds the DCA
   * has accumulated so far, i.e. what the next return will cash out.
   */
  hollarAccumulated: bigint;
  currentBlock: number;
}

export interface CollectivesSwapDetails {
  /** Stablecoin bought per tick, if recognised (null for an unknown pool asset). */
  asset: TargetAsset | null;
  /** DOT sold per tick across all legs (planck, 10 decimals). */
  dotPerTick: bigint;
  /** Accounts the swap proceeds are paid to. */
  beneficiaries: string[];
}

export interface CollectivesScheduledTask {
  /** `return`: HOLLAR cash-out from Hydration. `swap`: Asset Hub swap tick. */
  kind: 'return' | 'swap';
  /** Agenda block the task is scheduled for. */
  block: number;
  /** Blocks between repetitions, if periodic. */
  periodBlocks: number | null;
  /** Remaining repetitions, if periodic. */
  remaining: number | null;
  /** Present for `kind === 'swap'`. */
  swap?: CollectivesSwapDetails;
}

export interface CollectivesScheduleStatus {
  /** All recognised tasks, soonest first. */
  tasks: CollectivesScheduledTask[];
  /** Convenience views of `tasks` by kind. */
  returns: CollectivesScheduledTask[];
  swaps: CollectivesScheduledTask[];
  currentBlock: number;
}

export interface DcaStatusResult {
  hydration: HydrationDcaStatus | null;
  collectives: CollectivesScheduleStatus | null;
  loading: boolean;
  error: string | null;
}

const REFRESH_MS = 30_000;

/** Lower-case hex (no `0x`) of an SS58 account's 32-byte public key. */
function publicKeyHex(address: string): string {
  const info = getSs58AddressInfo(address);
  if (!info.isValid) throw new Error(`Failed to decode SS58 address: ${address}`);
  return [...info.publicKey].map((b) => b.toString(16).padStart(2, '0')).join('');
}

const TREASURY_KEY_HEX = publicKeyHex(ACCOUNTS.FELLOWSHIP_TREASURY);
const SALARY_KEY_HEX = publicKeyHex(ACCOUNTS.FELLOWSHIP_SALARY);

/**
 * Active DCAs on Hydration owned by the Fellowship Treasury sovereign.
 * Exported (not just via the hook) so the Chopsticks harness can call it directly.
 */
export async function fetchHydrationDcaStatus(
  network: NetworkType,
): Promise<HydrationDcaStatus> {
  const api = await getHydrationApi(network);
  const owner = await getFellowshipTreasurySovereignOnHydration(network);
  const hollarId = HYDRATION_ASSETS[network].HOLLAR;
  const dotId = HYDRATION_ASSETS[network].DOT;

  const [currentBlock, ownership, dotRemaining, hollarAccumulated] = await Promise.all([
    api.query.System.Number.getValue(),
    // Partial-key prefix on the owner of the [owner, scheduleId] NMap.
    api.query.DCA.ScheduleOwnership.getEntries(owner),
    // Owner balances via CurrenciesApi: HOLLAR is Aave-backed, so its true free
    // balance comes from the runtime API, not a raw Tokens.Accounts read.
    // DOT (asset_in) — the real budget the DCA draws down.
    api.apis.CurrenciesApi.free_balance(dotId, owner),
    // HOLLAR (asset_out) — proceeds accumulated so far.
    api.apis.CurrenciesApi.free_balance(hollarId, owner),
  ]);

  const ids = ownership.map(
    (entry: { keyArgs: [string, number] }) => entry.keyArgs[1],
  );

  const schedules: HydrationSchedule[] = [];
  await Promise.all(
    ids.map(async (id: number) => {
      const [schedule, nextBlock] = await Promise.all([
        api.query.DCA.Schedules.getValue(id),
        api.query.DCA.ScheduleExecutionBlock.getValue(id),
      ]);
      if (!schedule) return;
      // Only surface DOT→HOLLAR sells, matching what this wizard creates.
      if (schedule.order.type !== 'Sell' || schedule.order.value.asset_out !== hollarId) {
        return;
      }
      schedules.push({
        id,
        amountPerTrade: schedule.order.value.amount_in,
        period: schedule.period,
        nextExecutionBlock: nextBlock ?? null,
      });
    }),
  );

  schedules.sort((a, b) => a.id - b.id);
  return { owner, schedules, dotRemaining, hollarAccumulated, currentBlock };
}

// Loosely-typed views of decoded calls / instructions. The typed descriptors
// model these as deep anonymous unions; we only need a few fields.
interface DecodedCall {
  type: string;
  value: { type: string; value: unknown };
}
interface SwapArgs {
  path: Array<{ parents: number; interior: { type: string; value: unknown } }>;
  amount_in: bigint;
  send_to: string;
}
interface V5Instruction {
  type: string;
  value: unknown;
}

/** The pallet-assets id a swap-path location points at, if it is an AH local asset. */
function localAssetIdOf(location: SwapArgs['path'][number]): number | null {
  if (location.parents !== 0 || location.interior.type !== 'X2') return null;
  const junctions = location.interior.value as Array<{ type: string; value: unknown }>;
  const index = junctions.find((junction) => junction.type === 'GeneralIndex');
  return index ? Number(index.value as bigint) : null;
}

/**
 * Decode the Transact payload of a swap-tick XCM into its swap legs. Accepts a
 * bare `AssetConversion.swap_exact_tokens_for_tokens` or a `Utility.batch_all`
 * of them; anything else returns null.
 */
async function decodeSwapTick(
  network: NetworkType,
  callBytes: Parameters<Awaited<ReturnType<typeof getAssetHubApi>>['txFromCallData']>[0],
): Promise<CollectivesSwapDetails | null> {
  const ah = await getAssetHubApi(network);
  let decoded: DecodedCall;
  try {
    decoded = (await ah.txFromCallData(callBytes)).decodedCall as DecodedCall;
  } catch {
    return null;
  }

  const calls: DecodedCall[] =
    decoded.type === 'Utility' && decoded.value.type === 'batch_all'
      ? ((decoded.value.value as { calls: DecodedCall[] }).calls ?? [])
      : [decoded];

  if (calls.length === 0) return null;

  let dotPerTick = 0n;
  const beneficiaries: string[] = [];
  let asset: TargetAsset | null = null;

  for (const call of calls) {
    if (call.type !== 'AssetConversion' || call.value.type !== 'swap_exact_tokens_for_tokens') {
      return null;
    }
    const args = call.value.value as SwapArgs;
    dotPerTick += args.amount_in;
    beneficiaries.push(args.send_to);
    const outId = localAssetIdOf(args.path[args.path.length - 1]);
    if (outId !== null && outId === ASSET_HUB_ASSETS[network].DOTUSD) asset = 'dotUSD';
  }

  return { asset, dotPerTick, beneficiaries };
}

/**
 * Periodic tasks on the Collectives scheduler that belong to the Fellowship DCA.
 * Iterates the agenda, decodes each future task, keeps `PolkadotXcm.send` calls,
 * and classifies the V5 message: an InitiateTransfer paying the Fellowship
 * Treasury / Salary accounts is a HOLLAR return; a Transact whose payload is an
 * AssetConversion swap paid to those accounts is a dotUSD swap tick. Exported for
 * the Chopsticks harness.
 */
export async function fetchCollectivesScheduleStatus(
  network: NetworkType,
): Promise<CollectivesScheduleStatus> {
  const c = await getCollectivesApi(network);

  const [currentBlock, agenda] = await Promise.all([
    c.query.System.Number.getValue(),
    c.query.Scheduler.Agenda.getEntries(),
  ]);

  const tasks: CollectivesScheduledTask[] = [];

  for (const entry of agenda) {
    const block = entry.keyArgs[0];
    if (block < currentBlock) continue;

    for (const task of entry.value) {
      if (!task) continue;

      // Resolve the SCALE-encoded call bytes (inline or via preimage lookup).
      let bytes;
      if (task.call.type === 'Inline') {
        bytes = task.call.value;
      } else if (task.call.type === 'Lookup') {
        bytes = await c.query.Preimage.PreimageFor.getValue([
          task.call.value.hash,
          task.call.value.len,
        ]);
      }
      if (!bytes) continue;

      // Confirm it is a PolkadotXcm.send and pull out the V5 instruction list.
      let instructions: V5Instruction[] | null = null;
      try {
        const decoded = (await c.txFromCallData(bytes)).decodedCall as DecodedCall;
        if (decoded.type !== 'PolkadotXcm' || decoded.value.type !== 'send') continue;
        const message = (decoded.value.value as { message: { type: string; value: unknown } }).message;
        if (message.type === 'V5') instructions = message.value as V5Instruction[];
      } catch {
        continue; // undecodable call — not ours
      }

      const periodic = task.maybe_periodic;
      const base = {
        block,
        periodBlocks: periodic ? periodic[0] : null,
        remaining: periodic ? periodic[1] : null,
      };

      const transact = instructions?.find((instruction) => instruction.type === 'Transact');
      if (transact) {
        const swap = await decodeSwapTick(
          network,
          (transact.value as { call: Parameters<typeof decodeSwapTick>[1] }).call,
        );
        if (!swap) continue;
        const ours = swap.beneficiaries.every(
          (account) => account === ACCOUNTS.FELLOWSHIP_TREASURY || account === ACCOUNTS.FELLOWSHIP_SALARY,
        );
        if (!ours) continue;
        tasks.push({ kind: 'swap', ...base, swap });
        continue;
      }

      // Return leg (V5 InitiateTransfer, or an older message version): match the
      // beneficiary account ids embedded in the return XCM.
      const hex = bytes.asHex().toLowerCase();
      if (!hex.includes(TREASURY_KEY_HEX) && !hex.includes(SALARY_KEY_HEX)) continue;
      tasks.push({ kind: 'return', ...base });
    }
  }

  tasks.sort((a, b) => a.block - b.block);
  return {
    tasks,
    returns: tasks.filter((task) => task.kind === 'return'),
    swaps: tasks.filter((task) => task.kind === 'swap'),
    currentBlock,
  };
}

export function useFellowshipDcaStatus(network: NetworkType): DcaStatusResult {
  const [hydration, setHydration] = useState<HydrationDcaStatus | null>(null);
  const [collectives, setCollectives] = useState<CollectivesScheduleStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    // Bumped on a provider switch: a load still waiting on the destroyed clients
    // must not overwrite the one started on the new provider.
    let generation = 0;

    const load = async () => {
      const started = generation;
      const stale = () => cancelled || started !== generation;
      try {
        const [h, c] = await Promise.all([
          fetchHydrationDcaStatus(network),
          fetchCollectivesScheduleStatus(network),
        ]);
        if (stale()) return;
        setHydration(h);
        setCollectives(c);
        setError(null);
      } catch (e) {
        if (stale()) return;
        setError(e instanceof Error ? e.message : 'Failed to load DCA status');
      } finally {
        if (!stale()) setLoading(false);
      }
    };

    load();
    const interval = setInterval(load, REFRESH_MS);
    // Switching provider destroys the chain clients; reload now instead of at
    // the next refresh, which also reconnects the chains this hook reads.
    const providerSwitch = providerModeChange$.subscribe(() => {
      generation += 1;
      void load();
    });
    return () => {
      cancelled = true;
      clearInterval(interval);
      providerSwitch.unsubscribe();
    };
  }, [network]);

  return { hydration, collectives, loading, error };
}
