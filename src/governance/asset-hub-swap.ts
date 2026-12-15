/**
 * Asset Hub Swap Logic (dotUSD target)
 *
 * dotUSD (pallet-assets id 7873 on Asset Hub) is not listed on Hydration, so its
 * DCA runs on Asset Hub's AssetConversion DOT/dotUSD pool instead: a periodic
 * task on the Collectives scheduler sends one XCM per tick that Transacts a
 * `Utility.batch_all` of `swap_exact_tokens_for_tokens` calls as the Fellowship
 * Treasury account. Each leg's `send_to` is a beneficiary (Treasury / Salary), so
 * proceeds land directly on Asset Hub and no return leg is needed.
 */

import { Binary } from 'polkadot-api';
import type { NetworkType } from '../api/constants';
import { ACCOUNTS, ASSET_HUB_ASSETS, DCA_CONFIG } from '../api/constants';
import { getAssetHubApi } from '../api/clients/dotAh';
import { DOT_ASSET_ID_V5, assetHubLocalAssetLocationV5 } from './xcm-messages';

/** One swap leg: DOT in, minimum dotUSD out, paid to `sendTo`. */
export interface SwapLeg {
  amountIn: bigint;
  amountOutMin: bigint;
  sendTo: string;
}

/** Collectives scheduler parameters for the swap ticks. */
export interface SwapSchedule {
  initialDelayBlocks: number;
  periodBlocks: number;
  repetitions: number;
}

export interface PoolReserves {
  dot: bigint;
  stable: bigint;
}

function dotUsdLocation(network: NetworkType) {
  return assetHubLocalAssetLocationV5(ASSET_HUB_ASSETS[network].DOTUSD);
}

/**
 * Quote `amountIn` DOT → dotUSD against the live pool, fees included. This is the
 * basis for `amount_out_min`, so it deliberately has no off-chain fallback: if
 * the pool cannot be quoted, the proposal must not be built.
 */
export async function quoteDotForDotUsd(
  network: NetworkType,
  amountIn: bigint,
): Promise<bigint> {
  const api = await getAssetHubApi(network);
  const quote = await api.apis.AssetConversionApi.quote_price_exact_tokens_for_tokens(
    DOT_ASSET_ID_V5,
    dotUsdLocation(network),
    amountIn,
    true,
  );
  if (quote === undefined) {
    throw new Error('Asset Hub DOT/dotUSD pool returned no quote');
  }
  return quote;
}

/** Current DOT / dotUSD reserves of the Asset Hub pool. */
export async function getDotUsdPoolReserves(network: NetworkType): Promise<PoolReserves> {
  const api = await getAssetHubApi(network);
  const reserves = await api.apis.AssetConversionApi.get_reserves(
    DOT_ASSET_ID_V5,
    dotUsdLocation(network),
  );
  if (reserves === undefined) {
    throw new Error('Asset Hub DOT/dotUSD pool not found');
  }
  return { dot: reserves[0], stable: reserves[1] };
}

/**
 * Split one tick's DOT across the beneficiaries and attach a per-leg floor.
 *
 * `amount_out_min` = quote(leg) × (1 − bufferPercent/100). AssetConversion has no
 * oracle-relative slippage check, so this static floor is the only protection; it
 * is kept wide (PRICE_DECLINE_BUFFER_PERCENT) so a DOT drawdown does not brick
 * the schedule, while pool-depth gating in the builder bounds sandwich exposure.
 *
 * A 0% / 100% split collapses to a single leg: `swap_exact_tokens_for_tokens`
 * rejects zero amounts.
 */
export async function calculateSwapTickLegs(
  dotPerTrade: bigint,
  treasurySplitPercent: number,
  quote: (amountIn: bigint) => Promise<bigint>,
  bufferPercent: number = DCA_CONFIG.PRICE_DECLINE_BUFFER_PERCENT,
): Promise<SwapLeg[]> {
  if (dotPerTrade <= 0n) {
    throw new Error('Cannot build swap legs: DOT per trade must be > 0');
  }
  const treasuryIn = (dotPerTrade * BigInt(treasurySplitPercent)) / 100n;
  const salaryIn = dotPerTrade - treasuryIn;

  const candidates: Array<{ amountIn: bigint; sendTo: string }> = [
    { amountIn: treasuryIn, sendTo: ACCOUNTS.FELLOWSHIP_TREASURY },
    { amountIn: salaryIn, sendTo: ACCOUNTS.FELLOWSHIP_SALARY },
  ].filter((leg) => leg.amountIn > 0n);

  return Promise.all(
    candidates.map(async (leg) => {
      const expectedOut = await quote(leg.amountIn);
      const amountOutMin = (expectedOut * BigInt(100 - bufferPercent)) / 100n;
      if (amountOutMin <= 0n) {
        throw new Error('Swap floor rounds to zero; increase DOT per trade');
      }
      return { ...leg, amountOutMin };
    }),
  );
}

/**
 * Encode the Asset Hub call executed by the swap-tick Transact: a
 * `Utility.batch_all` of one swap per leg (both-or-nothing), or the bare swap
 * when there is a single leg.
 */
export async function encodeSwapTickCall(
  network: NetworkType,
  legs: SwapLeg[],
): Promise<Binary> {
  if (legs.length === 0) {
    throw new Error('Cannot encode swap tick: no legs');
  }
  const api = await getAssetHubApi(network);
  const path = [DOT_ASSET_ID_V5, dotUsdLocation(network)];

  const swaps = legs.map((leg) =>
    api.tx.AssetConversion.swap_exact_tokens_for_tokens({
      path,
      amount_in: leg.amountIn,
      amount_out_min: leg.amountOutMin,
      send_to: leg.sendTo,
      keep_alive: true,
    }),
  );

  if (swaps.length === 1) {
    return swaps[0].getEncodedData();
  }
  return api.tx.Utility.batch_all({
    calls: swaps.map((swap) => swap.decodedCall) as never,
  }).getEncodedData();
}

/**
 * Scheduler parameters: first tick one period after enactment, then one tick
 * per period for `totalTrades` runs (pallet-scheduler counts the first run in
 * `maybe_periodic`'s repetitions, as the return schedule already relies on).
 */
export function calculateSwapSchedule(
  frequencyBlocks: number,
  totalTrades: number,
): SwapSchedule {
  return {
    initialDelayBlocks: frequencyBlocks,
    periodBlocks: frequencyBlocks,
    repetitions: totalTrades,
  };
}

/** Per-tick size relative to the pool's DOT reserve, in basis points. */
export function tickShareOfPoolBps(dotPerTrade: bigint, poolDotReserve: bigint): number {
  if (poolDotReserve <= 0n) return Number.POSITIVE_INFINITY;
  return Number((dotPerTrade * 10_000n) / poolDotReserve);
}
