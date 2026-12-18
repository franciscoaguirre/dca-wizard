/**
 * Main Governance Proposal Builder
 *
 * HOLLAR (Hydration venue) emits one of:
 *   - setup  : single `PolkadotXcm.send → Asset Hub` call (combined V5 transfer +
 *              DCA.schedule Transact in one inbound XCM on Hydration)
 *   - return : single `Scheduler.schedule_after(periodic) → PolkadotXcm.send → AH`
 *              call (return XCM per cycle: AH → Hydration → AH)
 *   - both   : `Utility.batch_all` of [setup, return-scheduler] (2 calls)
 *
 * dotUSD (Asset Hub venue) always emits a single
 *   `Scheduler.schedule_after(periodic) → PolkadotXcm.send → AH` call whose XCM
 *   Transacts an AssetConversion swap as the FT account on every tick, paying the
 *   proceeds straight to the beneficiaries. No setup XCM, no return leg.
 *
 * The treasury origin wraps those same Collectives calls for an Asset Hub Root
 * referendum: a Treasury transfer plus `PolkadotXcm.send(Collectives,
 * Transact(Superuser, dispatch_as(Architects, <call>)))` — see encodeTreasuryBatchCall.
 *
 * Custody: for HOLLAR the DOT moves to the Fellowship Treasury pallet sovereign on
 * Hydration — same entity as the FT pallet on Collectives (and as the AliasOrigin
 * target on AH) — for both proposal origins. For dotUSD the DOT stays in the FT
 * account on Asset Hub and each tick draws from its general balance.
 */

import type {
  NetworkType,
  ProposalMode,
  ProposalOrigin,
  SchedulingChain,
  TargetAsset,
  Venue,
} from '../api/constants';
import {
  DEFAULTS,
  DCA_CONFIG,
  VALIDATION,
  PER_HOP_FEE_PLANCK,
  COLLECTIVES_DELIVERY_FEE_PLANCK,
  blocksToMinutes,
  daysToBlocks,
  getParachainId,
  getTargetAsset,
  ACCOUNTS,
} from '../api/constants';
import { XcmVersionedLocation, MultiAddress } from '@polkadot-api/descriptors';
import { getCollectivesApi } from '../api/clients/collectives';
import { getAssetHubApi } from '../api/clients/dotAh';
import {
  buildSetupXcm,
  buildPeriodicReturnXcm,
  buildSwapTickXcm,
  buildSuperuserTransactXcm,
  parachainLocationV5,
} from './xcm-messages';
import {
  getFellowshipTreasurySovereignOnHydration,
  calculateTotalTrades,
  calculateDotPerTrade,
  encodeDcaScheduleCall,
  calculateDcaParams,
  estimateStableFromDot,
} from './dca-setup';
import {
  calculatePeriodicReturnParams,
  calculateRateBasedHollarPerReturn,
} from './periodic-return';
import {
  quoteDotForDotUsd,
  getDotUsdPoolReserves,
  calculateSwapTickLegs,
  encodeSwapTickCall,
  calculateSwapSchedule,
  tickShareOfPoolBps,
} from './asset-hub-swap';

/**
 * User Input Parameters for DCA Wizard.
 *
 * Per-mode required fields (HOLLAR):
 *   - setup  / both: dotAmount, dcaFrequencyBlocks, dcaDurationDays, slippagePercent
 *   - return / both: returnFrequencyDays, numberOfReturns, treasurySplitPercent, salarySplitPercent
 *   - return only:   hollarAmountPerReturn (HOLLAR sitting on the FT sovereign on
 *                    Hydration to divide across returns)
 *
 * dotUSD (mode is always 'setup'): dotAmount, dcaFrequencyBlocks, dcaDurationDays,
 *   treasurySplitPercent, salarySplitPercent. Slippage and return fields unused.
 */
export interface DcaWizardInputs {
  network: NetworkType;
  mode: ProposalMode;
  // Which treasury funds the DCA + which referendum authorizes it. Defaults to
  // 'fellowship' (the original Collectives Architects flow) when unset.
  origin?: ProposalOrigin;
  // Stablecoin to buy. Defaults to 'HOLLAR' (the original Hydration flow) when unset.
  targetAsset?: TargetAsset;

  // Setup-mode inputs
  dotAmount?: bigint;
  dcaFrequencyBlocks?: number;
  dcaDurationDays?: number;
  slippagePercent?: number;

  // Return-mode inputs
  hollarAmountPerReturn?: bigint;
  returnFrequencyDays?: number;
  numberOfReturns?: number;
  treasurySplitPercent?: number;
  salarySplitPercent?: number;
}

type LegInputs = Pick<DcaWizardInputs, 'network' | 'mode' | 'targetAsset'>;

/** The target asset, defaulting to HOLLAR for inputs built before the field existed. */
export function resolveTargetAsset(inputs: Pick<DcaWizardInputs, 'targetAsset'>): TargetAsset {
  return inputs.targetAsset ?? 'HOLLAR';
}

/** Where the trades execute for these inputs. */
export function targetVenue(inputs: Pick<DcaWizardInputs, 'network' | 'targetAsset'>): Venue {
  return getTargetAsset(inputs.network, resolveTargetAsset(inputs)).venue;
}

/** The proposal includes a DCA (setup XCM on Hydration, or swap ticks on Asset Hub). */
export function hasDcaLeg(inputs: Pick<DcaWizardInputs, 'mode'>): boolean {
  return inputs.mode !== 'return';
}

/** The proposal includes Hydration → Asset Hub return cycles (HOLLAR only). */
export function hasReturnLeg(inputs: LegInputs): boolean {
  return inputs.mode !== 'setup' && targetVenue(inputs) === 'hydration';
}

/** The treasury / salary split applies: on every return (HOLLAR) or every tick (dotUSD). */
export function hasSplit(inputs: LegInputs): boolean {
  return hasReturnLeg(inputs) || targetVenue(inputs) === 'assetHub';
}

/**
 * The chain whose blocks `dcaFrequencyBlocks` counts: Hydration's DCA pallet for
 * HOLLAR, the Collectives scheduler for the Asset Hub swap ticks.
 */
export function frequencyChain(venue: Venue): SchedulingChain {
  return venue === 'assetHub' ? 'COLLECTIVES' : 'HYDRATION';
}

/** Minimum DCA frequency for the venue: Hydration DCA blocks vs Collectives scheduler ticks. */
export function minFrequencyBlocks(venue: Venue): number {
  return venue === 'assetHub'
    ? DCA_CONFIG.ASSET_HUB.MIN_TICK_BLOCKS
    : VALIDATION.MIN_DCA_FREQUENCY_BLOCKS;
}

/**
 * Derive the call-composition mode from the two UI toggles.
 * Returns null for the invalid "nothing selected" combination.
 */
export function deriveProposalMode(
  dcaEnabled: boolean,
  returnsEnabled: boolean,
): ProposalMode | null {
  if (dcaEnabled && returnsEnabled) return 'both';
  if (dcaEnabled && !returnsEnabled) return 'setup';
  if (!dcaEnabled && returnsEnabled) return 'return';
  return null;
}

/**
 * Calculated values and estimates
 */
export interface DcaCalculations {
  targetAsset: TargetAsset;
  totalTrades: number;             // 0 when return-only
  dotPerTrade: bigint;             // 0n when return-only
  estimatedStableTotal: bigint;    // 0n when return-only; base units of targetAsset
  estimatedStablePerReturn: bigint; // HOLLAR only; 0n for dotUSD
  totalDurationBlocks: number;     // 0 when return-only; blocks of frequencyChain(venue)
  sovereignAccount: string;        // FT pallet sovereign on Hydration (HOLLAR) / FT account on AH (dotUSD)
  feeEstimate: bigint;
  // Asset Hub venue only — null for HOLLAR.
  quotePerTrade: bigint | null;    // pool quote for one full tick, fees included
  minOutPerTrade: bigint | null;   // sum of the per-leg amount_out_min floors
  poolDotReserve: bigint | null;   // DOT side of the pool at build time
}

/**
 * Complete proposal structure
 */
export interface DcaProposal {
  inputs: DcaWizardInputs;
  calculations: DcaCalculations;
  validation: {
    valid: boolean;
    errors: string[];
    warnings: string[];
  };
}

// DOT buffer added to the treasury spend to cover the setup XCM hop fees (HOLLAR)
// or keep-alive headroom on the FT account (dotUSD).
const SETUP_FEE_BUFFER_PLANCK = PER_HOP_FEE_PLANCK * 2n;

// ---------------------------------------------------------------------------
// Fee estimates
// ---------------------------------------------------------------------------

/**
 * Conservative DOT fee estimate (with buffer) for the proposal.
 *   - Hydration setup hop count: 2 (AH outer + Hydration inner)
 *   - Hydration return hop count per cycle: 3 (AH outer + Hydration inner + AH inner)
 *   - Asset Hub swap: one Collectives delivery fee per tick; execution is unpaid
 */
function calculateFeeEstimate(
  inputs: LegInputs,
  numberOfReturns: number,
  totalTrades: number,
): bigint {
  const buffer = BigInt(DEFAULTS.FEE_BUFFER_PERCENT);
  if (targetVenue(inputs) === 'assetHub') {
    return (COLLECTIVES_DELIVERY_FEE_PLANCK * BigInt(totalTrades) * (100n + buffer)) / 100n;
  }
  let hops = 0n;
  if (hasDcaLeg(inputs)) hops += 2n;
  if (hasReturnLeg(inputs)) hops += 3n * BigInt(numberOfReturns);
  return (PER_HOP_FEE_PLANCK * hops * (100n + buffer)) / 100n;
}

// ---------------------------------------------------------------------------
// Validation
// ---------------------------------------------------------------------------

function validateInputs(inputs: DcaWizardInputs): { valid: boolean; errors: string[] } {
  const errors: string[] = [];
  const venue = targetVenue(inputs);

  if (venue === 'assetHub' && inputs.mode !== 'setup') {
    errors.push('dotUSD proposals schedule swaps only (no return leg)');
  }

  if (hasDcaLeg(inputs)) {
    if (!inputs.dotAmount || inputs.dotAmount <= 0n) {
      errors.push('DOT amount must be greater than 0');
    }
    const minFrequency = minFrequencyBlocks(venue);
    if (!inputs.dcaFrequencyBlocks || inputs.dcaFrequencyBlocks < minFrequency) {
      errors.push(`DCA frequency must be at least ${minFrequency} blocks`);
    }
    if (!inputs.dcaDurationDays || inputs.dcaDurationDays <= 0) {
      errors.push('DCA duration must be greater than 0 days');
    }
    if (
      venue === 'hydration' &&
      (inputs.slippagePercent === undefined ||
        inputs.slippagePercent < 0.1 ||
        inputs.slippagePercent > 10)
    ) {
      errors.push('Slippage must be between 0.1% and 10%');
    }
    if (venue === 'assetHub' && inputs.dcaFrequencyBlocks && inputs.dcaDurationDays) {
      const totalTrades = calculateTotalTrades(
        inputs.dcaDurationDays,
        inputs.dcaFrequencyBlocks,
        frequencyChain(venue),
      );
      if (totalTrades > DCA_CONFIG.ASSET_HUB.MAX_TICKS) {
        errors.push(
          `Too many swap ticks (${totalTrades.toLocaleString()}); the maximum is ${DCA_CONFIG.ASSET_HUB.MAX_TICKS.toLocaleString()}. Lower the frequency or shorten the duration.`,
        );
      }
    }
  }

  if (hasSplit(inputs)) {
    if (
      inputs.treasurySplitPercent === undefined ||
      inputs.treasurySplitPercent < 0 ||
      inputs.treasurySplitPercent > 100
    ) {
      errors.push('Treasury split must be between 0% and 100%');
    }
  }

  if (hasReturnLeg(inputs)) {
    if (!inputs.returnFrequencyDays || inputs.returnFrequencyDays <= 0) {
      errors.push('Return frequency must be greater than 0 days');
    }
    if (!inputs.numberOfReturns || inputs.numberOfReturns <= 0) {
      errors.push('Number of returns must be greater than 0');
    }
  }

  if (inputs.mode === 'return') {
    if (!inputs.hollarAmountPerReturn || inputs.hollarAmountPerReturn <= 0n) {
      errors.push('HOLLAR per return must be greater than 0');
    }
  }

  return { valid: errors.length === 0, errors };
}

function generateWarnings(inputs: DcaWizardInputs, calculations: DcaCalculations): string[] {
  const warnings: string[] = [];
  const venue = targetVenue(inputs);
  const symbol = getTargetAsset(inputs.network, resolveTargetAsset(inputs)).symbol;

  if (hasDcaLeg(inputs)) {
    if (venue === 'hydration' && (inputs.dcaFrequencyBlocks ?? 0) < 100) {
      warnings.push(
        'DCA frequency is very high. This may result in higher fees relative to trade size.'
      );
    }
    const largeAmount = BigInt(10000) * BigInt(10 ** 10);
    if ((inputs.dotAmount ?? 0n) > largeAmount) {
      warnings.push(
        'This is a large DOT amount. Consider testing with smaller amounts first on Paseo testnet.'
      );
    }
    if (venue === 'hydration' && (inputs.slippagePercent ?? 0) > 5) {
      warnings.push('High slippage tolerance may result in unfavorable trade execution.');
    }
    if (venue === 'assetHub') {
      warnings.push(
        `Each swap's minimum ${symbol} output is fixed at proposal time (${DCA_CONFIG.PRICE_DECLINE_BUFFER_PERCENT}% below today's pool price). Ticks skip and retry next period while the pool pays less than that.`,
      );
      warnings.push(
        'Ticks draw DOT from the Fellowship Treasury account on Asset Hub; the amount is not set aside. Spending that DOT elsewhere makes later ticks fail.',
      );
      if (calculations.poolDotReserve != null) {
        const shareBps = tickShareOfPoolBps(calculations.dotPerTrade, calculations.poolDotReserve);
        if (shareBps > DCA_CONFIG.ASSET_HUB.WARN_TICK_BPS_OF_POOL) {
          warnings.push(
            `Each tick is ${(shareBps / 100).toFixed(2)}% of the pool's DOT reserve. Larger ticks are easier to sandwich; consider a higher frequency or a smaller amount.`,
          );
        }
      }
    } else {
      warnings.push(
        `Estimates assume current DOT price. Actual ${symbol} amounts will vary with market prices.`
      );
    }
  }

  return warnings;
}

// ---------------------------------------------------------------------------
// Build / encode
// ---------------------------------------------------------------------------

function invalidProposal(inputs: DcaWizardInputs, errors: string[]): DcaProposal {
  return {
    inputs,
    calculations: {} as DcaCalculations,
    validation: { valid: false, errors, warnings: [] },
  };
}

/**
 * Rejection text for a dotUSD tick above MAX_TICK_BPS_OF_POOL of the pool's DOT,
 * with the two ways to fix it: smaller ticks (more frequent) or less DOT.
 * One tick is about amount × frequency / durationBlocks, so the largest
 * frequency that fits is MAX_BPS × reserve × durationBlocks / (amount × 10 000).
 */
function tickTooLargeMessage(
  shareBps: number,
  dotAmount: bigint,
  poolDotReserve: bigint,
  durationBlocks: number,
  totalTrades: number,
): string {
  const maxBps = BigInt(DCA_CONFIG.ASSET_HUB.MAX_TICK_BPS_OF_POOL);
  const head = `Each tick would be ${(shareBps / 100).toFixed(2)}% of the pool's DOT reserve (max ${DCA_CONFIG.ASSET_HUB.MAX_TICK_BPS_OF_POOL / 100}%).`;
  const fixes: string[] = [];

  const maxFrequency = Number((maxBps * poolDotReserve * BigInt(durationBlocks)) / (dotAmount * 10_000n));
  if (maxFrequency >= minFrequencyBlocks('assetHub')) {
    const minutes = Math.floor(blocksToMinutes(maxFrequency, 'COLLECTIVES'));
    fixes.push(`use ticks of at most ${maxFrequency} blocks (~${minutes} min)`);
  }
  const maxAmount = (maxBps * poolDotReserve * BigInt(totalTrades)) / 10_000n;
  if (maxAmount > 0n) {
    fixes.push(`convert at most ${(maxAmount / 10n ** 10n).toLocaleString()} DOT over this duration`);
  }
  if (fixes.length === 0) return `${head} Reduce the DOT amount.`;
  const sentence = fixes.join(', or ');
  return `${head} To fit, ${sentence}.`;
}

export async function buildDcaProposal(
  inputs: DcaWizardInputs,
  dotPriceInUsd: number,
): Promise<DcaProposal> {
  const validation = validateInputs(inputs);
  if (!validation.valid) {
    return invalidProposal(inputs, validation.errors);
  }

  const targetAsset = resolveTargetAsset(inputs);
  const venue = targetVenue(inputs);
  const assetInfo = getTargetAsset(inputs.network, targetAsset);

  const sovereignAccount =
    venue === 'assetHub'
      ? ACCOUNTS.FELLOWSHIP_TREASURY
      : await getFellowshipTreasurySovereignOnHydration(inputs.network);

  const numberOfReturns = inputs.numberOfReturns ?? 0;

  let totalTrades = 0;
  let dotPerTrade = 0n;
  let totalDurationBlocks = 0;
  let estimatedStableTotal = 0n;
  let quotePerTrade: bigint | null = null;
  let minOutPerTrade: bigint | null = null;
  let poolDotReserve: bigint | null = null;
  // Set when the inputs are well-formed but the proposal must not be submitted.
  // The calculations are still returned so the form can show the quote and why.
  const rejections: string[] = [];

  if (hasDcaLeg(inputs)) {
    const chain = frequencyChain(venue);
    totalTrades = calculateTotalTrades(inputs.dcaDurationDays!, inputs.dcaFrequencyBlocks!, chain);
    dotPerTrade = calculateDotPerTrade(inputs.dotAmount!, totalTrades);
    totalDurationBlocks = daysToBlocks(inputs.dcaDurationDays!, chain);

    if (venue === 'assetHub') {
      // Pool-based estimate and floor; the quote is a safety parameter, so there is
      // no off-chain fallback — a failed quote fails the build.
      const [reserves, legs] = await Promise.all([
        getDotUsdPoolReserves(inputs.network),
        calculateSwapTickLegs(
          dotPerTrade,
          inputs.treasurySplitPercent!,
          (amountIn) => quoteDotForDotUsd(inputs.network, amountIn),
        ),
      ]);
      poolDotReserve = reserves.dot;
      quotePerTrade = await quoteDotForDotUsd(inputs.network, dotPerTrade);
      minOutPerTrade = legs.reduce((sum, leg) => sum + leg.amountOutMin, 0n);
      estimatedStableTotal = quotePerTrade * BigInt(totalTrades);

      const shareBps = tickShareOfPoolBps(dotPerTrade, poolDotReserve);
      if (shareBps > DCA_CONFIG.ASSET_HUB.MAX_TICK_BPS_OF_POOL) {
        rejections.push(tickTooLargeMessage(shareBps, inputs.dotAmount!, poolDotReserve, totalDurationBlocks, totalTrades));
      }
    } else {
      estimatedStableTotal = estimateStableFromDot(
        inputs.dotAmount!,
        dotPriceInUsd,
        assetInfo.decimals,
      );
    }
  }

  let estimatedStablePerReturn = 0n;
  if (hasReturnLeg(inputs)) {
    if (inputs.mode === 'return') {
      estimatedStablePerReturn =
        numberOfReturns > 0
          ? (inputs.hollarAmountPerReturn ?? 0n)
          : 0n;
    } else {
      // Match per-return amount to the DCA accumulation rate over one return
      // period. If numberOfReturns × returnPeriod exceeds totalDuration, the
      // total requested across returns will exceed the accumulated HOLLAR,
      // which the UI can detect by comparing total vs. estimatedStableTotal.
      estimatedStablePerReturn = calculateRateBasedHollarPerReturn(
        estimatedStableTotal,
        inputs.returnFrequencyDays!,
        inputs.dcaDurationDays!,
      );
    }
  }

  const feeEstimate = calculateFeeEstimate(inputs, numberOfReturns, totalTrades);

  const calculations: DcaCalculations = {
    targetAsset,
    totalTrades,
    dotPerTrade,
    estimatedStableTotal,
    estimatedStablePerReturn,
    totalDurationBlocks,
    sovereignAccount,
    feeEstimate,
    quotePerTrade,
    minOutPerTrade,
    poolDotReserve,
  };

  if (rejections.length > 0) {
    return { inputs, calculations, validation: { valid: false, errors: rejections, warnings: [] } };
  }

  const warnings = generateWarnings(inputs, calculations);

  return {
    inputs,
    calculations,
    validation: { valid: true, errors: [], warnings },
  };
}

/**
 * Build the Collectives-side calls that carry the Fellowship's authority:
 *   - HOLLAR setup / both: `PolkadotXcm.send(Asset Hub, setup XCM)`
 *   - HOLLAR both / return: `Scheduler.schedule_after(periodic, PolkadotXcm.send(AH, return XCM))`
 *   - dotUSD:               `Scheduler.schedule_after(periodic, PolkadotXcm.send(AH, swap-tick XCM))`
 * They dispatch with the Architects origin either directly from a Collectives
 * referendum (fellowship path) or via `dispatch_as` from a Superuser Transact
 * (treasury path), so both paths share the same bytes and the same FT custody.
 */
async function buildFellowshipTxs(proposal: DcaProposal, dotPriceInUsd: number) {
  const network = proposal.inputs.network;
  const collectivesApi = await getCollectivesApi(network);
  const assetHubDest = XcmVersionedLocation.V5(
    parachainLocationV5(getParachainId(network, 'ASSET_HUB')),
  );

  const inputs = proposal.inputs;
  type Tx = ReturnType<typeof collectivesApi.tx.PolkadotXcm.send>;

  const buildSetupTx = async (): Promise<Tx> => {
    const dotPerTrade = proposal.calculations.dotPerTrade;
    const hollarDecimals = getTargetAsset(network, 'HOLLAR').decimals;
    const dcaParams = calculateDcaParams(
      network,
      proposal.calculations.sovereignAccount,
      inputs.dcaFrequencyBlocks!,
      inputs.slippagePercent!,
      dotPerTrade,
      estimateStableFromDot(dotPerTrade, dotPriceInUsd, hollarDecimals),
    );
    const dcaCallEncoded = await encodeDcaScheduleCall(network, dcaParams);
    const setupXcm = buildSetupXcm(
      network,
      inputs.dotAmount!,
      PER_HOP_FEE_PLANCK,
      dcaCallEncoded,
    );
    return collectivesApi.tx.PolkadotXcm.send({
      dest: assetHubDest,
      message: setupXcm,
    });
  };

  const buildReturnTx = (): Tx => {
    const periodicReturnParams = calculatePeriodicReturnParams(
      inputs.returnFrequencyDays!,
      inputs.numberOfReturns!,
      proposal.calculations.estimatedStablePerReturn,
    );
    const returnXcm = buildPeriodicReturnXcm(
      network,
      periodicReturnParams.hollarAmountPerReturn,
      PER_HOP_FEE_PLANCK,
      PER_HOP_FEE_PLANCK,
      inputs.treasurySplitPercent!,
    );
    const returnSendCall = collectivesApi.tx.PolkadotXcm.send({
      dest: assetHubDest,
      message: returnXcm,
    });
    return collectivesApi.tx.Scheduler.schedule_after({
      after: periodicReturnParams.initialDelayBlocks,
      maybe_periodic: [
        periodicReturnParams.periodBlocks,
        periodicReturnParams.repetitions,
      ] as [number, number],
      priority: 128,
      call: returnSendCall.decodedCall,
    }) as Tx;
  };

  const buildSwapScheduleTx = async (): Promise<Tx> => {
    const legs = await calculateSwapTickLegs(
      proposal.calculations.dotPerTrade,
      inputs.treasurySplitPercent!,
      (amountIn) => quoteDotForDotUsd(network, amountIn),
    );
    const swapCallEncoded = await encodeSwapTickCall(network, legs);
    const tickXcm = buildSwapTickXcm(network, swapCallEncoded);
    const tickSendCall = collectivesApi.tx.PolkadotXcm.send({
      dest: assetHubDest,
      message: tickXcm,
    });
    const schedule = calculateSwapSchedule(
      inputs.dcaFrequencyBlocks!,
      proposal.calculations.totalTrades,
    );
    return collectivesApi.tx.Scheduler.schedule_after({
      after: schedule.initialDelayBlocks,
      maybe_periodic: [schedule.periodBlocks, schedule.repetitions] as [number, number],
      priority: 128,
      call: tickSendCall.decodedCall,
    }) as Tx;
  };

  const txCalls: Tx[] =
    targetVenue(inputs) === 'assetHub'
      ? [await buildSwapScheduleTx()]
      : await Promise.all([
          hasDcaLeg(inputs) ? buildSetupTx() : null,
          hasReturnLeg(inputs) ? buildReturnTx() : null,
        ]).then((arr) => arr.filter((tx): tx is Tx => tx !== null));

  return { collectivesApi, txCalls };
}

/**
 * Encode the proposal call. Single-call modes return the call hex directly;
 * `both` mode wraps the two calls in `Utility.batch_all`.
 */
export async function encodeBatchCall(
  proposal: DcaProposal,
  dotPriceInUsd: number,
): Promise<string> {
  if ((proposal.inputs.origin ?? 'fellowship') === 'treasury') {
    return encodeTreasuryBatchCall(proposal, dotPriceInUsd);
  }

  const { collectivesApi, txCalls } = await buildFellowshipTxs(proposal, dotPriceInUsd);

  if (txCalls.length === 1) {
    return (await txCalls[0].getEncodedData()).asHex();
  }

  const batchCall = collectivesApi.tx.Utility.batch_all({
    calls: txCalls.map((c) => c.decodedCall) as never,
  });
  return (await batchCall.getEncodedData()).asHex();
}

/**
 * Encode the treasury-origin batch for submission as an OpenGov Root referendum
 * on Asset Hub.
 *
 * Root cannot act as the Fellowship Treasury locally on Asset Hub:
 * `PolkadotXcm.execute` only converts Signed origins (`ExecuteXcmOrigin` is
 * `SignedToAccountId32`), and AH's aliasers only let the Fellowship Architects
 * plurality (rank ≥ 4) alias into the FT pallet location
 * (`FellowshipArchitectsAliases`). Root's authority is instead routed through
 * Collectives, which grants Superuser to Asset Hub's chain location
 * (`LocationAsSuperuser`): each Transact dispatches as Root there, and
 * `dispatch_as(FellowshipOrigins::Architects)` re-enters the exact fellowship-path
 * calls — same XCMs, same FT custody, and the periodic task scheduled on the
 * Collectives scheduler.
 *
 * Composition follows the derived mode:
 *   - setup / both: dispatch_as(Treasury) → transfer  (pre-funds the FT account on AH)
 *   - always:       PolkadotXcm.send(Collectives, [UnpaidExecution,
 *                     Transact(Superuser, dispatch_as(Architects, <call>)) × 1..2])
 * A single resulting call is returned directly; 2 are wrapped in Utility.batch_all.
 */
async function encodeTreasuryBatchCall(
  proposal: DcaProposal,
  dotPriceInUsd: number,
): Promise<string> {
  const network = proposal.inputs.network;
  const ahApi = await getAssetHubApi(network);

  const { collectivesApi, txCalls } = await buildFellowshipTxs(proposal, dotPriceInUsd);

  const architectsOrigin = {
    type: 'FellowshipOrigins' as const,
    value: { type: 'Architects' as const, value: undefined },
  };

  // One Transact per fellowship call — buildSuperuserTransactXcm explains why they
  // must not be combined into a single batch_all (XCM decode-depth limit).
  const transactCalls = await Promise.all(
    txCalls.map((tx) =>
      collectivesApi.tx.Utility.dispatch_as({
        as_origin: architectsOrigin as never,
        call: tx.decodedCall,
      }).getEncodedData(),
    ),
  );

  const sendTx = ahApi.tx.PolkadotXcm.send({
    dest: XcmVersionedLocation.V5(
      parachainLocationV5(getParachainId(network, 'COLLECTIVES')),
    ),
    message: buildSuperuserTransactXcm(transactCalls),
  });

  if (!hasDcaLeg(proposal.inputs)) {
    return (await sendTx.getEncodedData()).asHex();
  }

  // Treasury spend: dispatch_as(Treasury) → transfer DOT to the FT account on AH,
  // pre-funding the setup XCM's WithdrawAsset plus hop fees (HOLLAR) or the swap
  // ticks plus keep-alive headroom (dotUSD).
  const treasurySignedOrigin = {
    type: 'system' as const,
    value: { type: 'Signed' as const, value: ACCOUNTS.MAIN_TREASURY },
  };
  const spendTx = ahApi.tx.Utility.dispatch_as({
    as_origin: treasurySignedOrigin as never,
    call: ahApi.tx.Balances.transfer_keep_alive({
      dest: MultiAddress.Id(ACCOUNTS.FELLOWSHIP_TREASURY),
      value: proposal.inputs.dotAmount! + SETUP_FEE_BUFFER_PLANCK,
    }).decodedCall,
  });

  const batchCall = ahApi.tx.Utility.batch_all({
    calls: [spendTx.decodedCall, sendTx.decodedCall] as never,
  });
  return (await batchCall.getEncodedData()).asHex();
}
