/**
 * Call Encoder Utilities
 * Helpers for encoding and displaying the batched proposal.
 * Batch contents vary by target venue and ProposalMode (setup / return / both).
 */

import type { DcaProposal } from './builder';
import { hasDcaLeg, hasReturnLeg, resolveTargetAsset, targetVenue } from './builder';
import { getTargetAsset } from '../api/constants';

export interface CallBreakdownEntry {
  name: string;
  description: string;
  pallet: string;
  call: string;
  timing: string;
}

/**
 * Get transaction breakdown for the batched proposal.
 * Returns only the calls that are actually included for the current mode.
 */
export function getTransactionBreakdown(
  proposal: DcaProposal
): {
  calls: CallBreakdownEntry[];
  totalCalls: number;
} {
  const { inputs, calculations } = proposal;
  const dotAmountDisplay = Number(inputs.dotAmount ?? 0n) / 1e10;
  const symbol = getTargetAsset(inputs.network, resolveTargetAsset(inputs)).symbol;

  const calls: CallBreakdownEntry[] = [];

  const isTreasury = (inputs.origin ?? 'fellowship') === 'treasury';
  const venue = targetVenue(inputs);

  if (isTreasury && hasDcaLeg(inputs)) {
    calls.push({
      name: 'Treasury spend',
      pallet: 'Utility → Balances',
      call: 'dispatch_as(Treasury) → transfer_keep_alive',
      description: `Transfer ${dotAmountDisplay.toLocaleString()} DOT from the main Treasury to the Fellowship Treasury account on Asset Hub`,
      timing: 'Immediate',
    });
  }

  if (venue === 'assetHub') {
    const totalTrades = calculations?.totalTrades ?? 0;
    const dotPerTrade = Number(calculations?.dotPerTrade ?? 0n) / 1e10;
    const frequency = inputs.dcaFrequencyBlocks ?? 0;
    calls.push({
      name: 'Scheduled swaps',
      pallet: isTreasury ? 'PolkadotXcm → Collectives → Scheduler' : 'Scheduler → PolkadotXcm',
      call: isTreasury
        ? 'send → Transact(Superuser) → dispatch_as(Architects) → schedule_after(periodic) → send → Transact(batch_all swap × 2)'
        : 'schedule_after(periodic) → send → Asset Hub → Transact(batch_all swap × 2)',
      description: `Every ${frequency.toLocaleString()} blocks, ${totalTrades.toLocaleString()} times, an XCM from Collectives swaps ${dotPerTrade.toFixed(2)} DOT → ${symbol} on Asset Hub's AssetConversion pool as the Fellowship Treasury account, paying ${inputs.treasurySplitPercent ?? 0}% of the ${symbol} to the Fellowship Treasury and ${inputs.salarySplitPercent ?? 0}% to Salary${isTreasury ? ' — scheduled on the Collectives scheduler, like the fellowship path' : ''}`,
      timing: `Every ${frequency.toLocaleString()} blocks`,
    });
    return { calls, totalCalls: calls.length };
  }

  if (hasDcaLeg(inputs)) {
    calls.push({
      name: 'Setup DCA',
      pallet: isTreasury ? 'PolkadotXcm → Collectives → PolkadotXcm' : 'PolkadotXcm',
      call: isTreasury
        ? 'send → Transact(Superuser) → dispatch_as(Architects) → send'
        : 'send → Asset Hub',
      description: isTreasury
        ? `Root routes through Collectives, re-entering the Fellowship Architects origin: a single V5 XCM transfers ${dotAmountDisplay} DOT from the Fellowship Treasury account (funded by the Treasury spend above) to its Hydration sovereign and starts the DCA schedule (DOT → ${symbol}) in one inbound message`
        : `Single V5 XCM: transfer ${dotAmountDisplay} DOT from Fellowship Treasury to its Hydration sovereign and start the DCA schedule (DOT → ${symbol}) in one inbound message`,
      timing: 'Immediate',
    });
  }

  if (hasReturnLeg(inputs)) {
    calls.push({
      name: 'Periodic Returns',
      pallet: isTreasury ? 'PolkadotXcm → Collectives → Scheduler' : 'Scheduler → PolkadotXcm',
      call: isTreasury
        ? 'send → Transact(Superuser) → dispatch_as(Architects) → schedule_after(periodic) → send'
        : 'schedule_after(periodic) → send → Asset Hub',
      description: `XCM (AH → Hydration → AH) returning ${symbol} to Fellowship Treasury (${inputs.treasurySplitPercent ?? 0}%) / Salary (${inputs.salarySplitPercent ?? 0}%) every ${inputs.returnFrequencyDays ?? 0} days, ${inputs.numberOfReturns ?? 0} times${isTreasury ? ' — scheduled on the Collectives scheduler, like the fellowship path' : ''}`,
      timing: `Every ${inputs.returnFrequencyDays ?? 0} days`,
    });
  }

  return {
    calls,
    totalCalls: calls.length,
  };
}

/**
 * Encode the batched proposal
 */
export async function encodeProposal(
  proposal: DcaProposal,
  dotPriceInUsd: number
): Promise<{
  encoded: string | null;
  error: string | null;
}> {
  try {
    const { encodeBatchCall } = await import('./builder');
    const encoded = await encodeBatchCall(proposal, dotPriceInUsd);
    return {
      encoded,
      error: null,
    };
  } catch (error) {
    console.error('Encoding error:', error);
    return {
      encoded: null,
      error: error instanceof Error ? error.message + '\n\nStack: ' + error.stack : 'Failed to encode proposal call',
    };
  }
}
