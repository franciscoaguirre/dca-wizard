/**
 * Share-via-URL serialization for the DCA wizard.
 *
 * The wizard's input parameters live in the URL as readable query params
 * (`?asset=HOLLAR&mode=both&dotAmount=1500&dcaFrequencyBlocks=100&...`). This
 * makes a shared link a human-inspectable record of exactly what the sender
 * typed — the companion to the opaque encoded call they also share.
 *
 * Only user-input fields are serialized; derived/transient state
 * (`dotPriceUsd`, `errors`, `touched`, `proposal`, `isBuilding`, `currentStep`)
 * is excluded. Parsing is fully tolerant: unknown or malformed params are
 * ignored and fall back to the value already in the base state. Links created
 * before the `asset` param existed load as HOLLAR.
 */

import type { NetworkType, ProposalMode, ProposalOrigin, TargetAsset } from '../api/constants';
import { TARGET_ASSET_LIST } from '../api/constants';
import { calculateNumberOfReturns } from '../governance/periodic-return';
import {
  deriveProposalMode,
  hasDcaLeg,
  hasReturnLeg,
  hasSplit,
  targetVenue,
} from '../governance/builder';
import { applyTargetAsset, type WizardState } from './use-wizard-state';

const MODES: ProposalMode[] = ['setup', 'return', 'both'];
const NETWORKS: NetworkType[] = ['polkadot', 'paseo'];
const FREQUENCY_UNITS: WizardState['returnFrequencyUnit'][] = ['days', 'blocks'];
const ORIGINS: ProposalOrigin[] = ['treasury', 'fellowship'];

/**
 * Serialize the shareable fields of the current state into a query string
 * (without a leading `?`). Only fields relevant to the active mode / venue are
 * emitted, keeping URLs clean. Returns `''` when there is nothing to share.
 */
export function buildSearchParams(state: WizardState): string {
  const params = new URLSearchParams();
  const legs = { network: state.network, mode: state.mode, targetAsset: state.targetAsset };

  params.set('asset', state.targetAsset);
  params.set('mode', state.mode);
  params.set('network', state.network);
  params.set('origin', state.origin);
  params.set('dcaEnabled', String(state.dcaEnabled));
  params.set('returnsEnabled', String(state.returnsEnabled));

  if (hasDcaLeg(legs)) {
    if (state.dotAmount) params.set('dotAmount', state.dotAmount);
    params.set('dcaFrequencyBlocks', String(state.dcaFrequencyBlocks));
    params.set('dcaDurationDays', String(state.dcaDurationDays));
    if (targetVenue(legs) === 'hydration') {
      params.set('slippagePercent', String(state.slippagePercent));
    }
  }

  if (hasSplit(legs)) {
    params.set('treasurySplitPercent', String(state.treasurySplitPercent));
  }

  if (hasReturnLeg(legs)) {
    params.set('returnFrequencyDays', String(state.returnFrequencyDays));
    params.set('returnFrequencyUnit', state.returnFrequencyUnit);
    // In 'both' mode the count is derived from duration / frequency, so we
    // don't serialize it — it would be redundant and could drift.
    if (state.mode === 'return') {
      params.set('numberOfReturns', String(state.numberOfReturns));
    }
  }

  if (state.mode === 'return' && state.hollarAmountPerReturn) {
    params.set('hollarAmountPerReturn', state.hollarAmountPerReturn);
  }

  return params.toString();
}

/** Coerce a query value to a finite number, or `undefined` if not parseable. */
function num(value: string | null): number | undefined {
  if (value === null || value.trim() === '') return undefined;
  const n = Number(value);
  return Number.isFinite(n) ? n : undefined;
}

/**
 * Merge query params from `search` (e.g. `window.location.search`) onto a base
 * state. Invalid or missing params keep the base value. The caller is
 * responsible for re-running validation on the result.
 */
export function applyParamsToState(search: string, base: WizardState): WizardState {
  const params = new URLSearchParams(search);
  let next: WizardState = { ...base };

  const mode = params.get('mode');
  if (mode && (MODES as string[]).includes(mode)) {
    next.mode = mode as ProposalMode;
  }

  const network = params.get('network');
  if (network && (NETWORKS as string[]).includes(network)) {
    next.network = network as NetworkType;
  }

  const origin = params.get('origin');
  if (origin && (ORIGINS as string[]).includes(origin)) {
    next.origin = origin as ProposalOrigin;
  }

  // Prefer explicit toggles; fall back to a legacy `mode` param if present.
  const dcaParam = params.get('dcaEnabled');
  const returnsParam = params.get('returnsEnabled');
  if (dcaParam !== null || returnsParam !== null) {
    next.dcaEnabled = dcaParam === null ? next.dcaEnabled : dcaParam === 'true';
    next.returnsEnabled = returnsParam === null ? next.returnsEnabled : returnsParam === 'true';
  } else if (next.mode) {
    next.dcaEnabled = next.mode !== 'return';
    next.returnsEnabled = next.mode !== 'setup';
  }
  next.mode = deriveProposalMode(next.dcaEnabled, next.returnsEnabled) ?? next.mode;

  // String amounts are kept verbatim (decimal strings); validation happens later.
  const dotAmount = params.get('dotAmount');
  if (dotAmount !== null) next.dotAmount = dotAmount;

  const hollarAmountPerReturn = params.get('hollarAmountPerReturn');
  if (hollarAmountPerReturn !== null) next.hollarAmountPerReturn = hollarAmountPerReturn;

  const dcaFrequencyBlocks = num(params.get('dcaFrequencyBlocks'));
  if (dcaFrequencyBlocks !== undefined) next.dcaFrequencyBlocks = dcaFrequencyBlocks;

  const dcaDurationDays = num(params.get('dcaDurationDays'));
  if (dcaDurationDays !== undefined) next.dcaDurationDays = dcaDurationDays;

  const slippagePercent = num(params.get('slippagePercent'));
  if (slippagePercent !== undefined) next.slippagePercent = slippagePercent;

  const returnFrequencyDays = num(params.get('returnFrequencyDays'));
  if (returnFrequencyDays !== undefined) next.returnFrequencyDays = returnFrequencyDays;

  const returnFrequencyUnit = params.get('returnFrequencyUnit');
  if (returnFrequencyUnit && (FREQUENCY_UNITS as string[]).includes(returnFrequencyUnit)) {
    next.returnFrequencyUnit = returnFrequencyUnit as WizardState['returnFrequencyUnit'];
  }

  const treasurySplitPercent = num(params.get('treasurySplitPercent'));
  if (treasurySplitPercent !== undefined) next.treasurySplitPercent = treasurySplitPercent;

  if (next.mode === 'return') {
    const numberOfReturns = num(params.get('numberOfReturns'));
    if (numberOfReturns !== undefined) next.numberOfReturns = numberOfReturns;
  } else {
    // Keep 'both'/'setup' internally consistent regardless of the URL.
    next.numberOfReturns = calculateNumberOfReturns(
      next.dcaDurationDays,
      next.returnFrequencyDays,
    );
  }

  // Target asset last: an Asset Hub target pins the toggles / mode regardless of
  // what the URL says about them, so it must win over the derivation above.
  // Hydration targets keep whatever toggles the URL carried.
  const asset = params.get('asset');
  if (asset && (TARGET_ASSET_LIST as string[]).includes(asset)) {
    const targetAsset = asset as TargetAsset;
    next = { ...next, targetAsset };
    if (targetVenue(next) === 'assetHub') {
      next = applyTargetAsset(next, targetAsset);
    }
  }

  return next;
}
