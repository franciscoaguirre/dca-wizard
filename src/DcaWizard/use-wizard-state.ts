/**
 * DCA Wizard State Management
 * Uses useReducer to manage form state and validation across the target assets
 * (HOLLAR on Hydration, dotUSD on Asset Hub) and the three ProposalMode flows:
 * setup / return / both. dotUSD is always `setup` (swap ticks only).
 */

import { useReducer, useEffect, useState } from 'react';
import { getProviderMode, providerMode$, type ProviderMode } from '../api/clients/provider-mode';
import type { NetworkType, ProposalMode, ProposalOrigin, TargetAsset } from '../api/constants';
import type { DcaWizardInputs, DcaProposal } from '../governance/builder';
import {
  DEFAULTS,
  DCA_CONFIG,
  VALIDATION,
  getTargetAsset,
  parseDotAmount,
  parseUnits,
} from '../api/constants';
import {
  buildDcaProposal,
  deriveProposalMode,
  hasDcaLeg,
  hasReturnLeg,
  hasSplit,
  minFrequencyBlocks,
  targetVenue,
} from '../governance/builder';
import { calculateNumberOfReturns } from '../governance/periodic-return';
import { applyParamsToState, buildSearchParams } from './share-url';

/**
 * Form State
 */
export interface WizardState {
  network: NetworkType;
  mode: ProposalMode;
  origin: ProposalOrigin;
  targetAsset: TargetAsset;
  dcaEnabled: boolean;
  returnsEnabled: boolean;

  // Setup-mode inputs (stringified for controlled inputs)
  dotAmount: string;
  dcaFrequencyBlocks: number;
  dcaDurationDays: number;
  slippagePercent: number;

  // Return-mode inputs
  hollarAmountPerReturn: string;      // user-entered for return-only mode
  returnFrequencyDays: number;
  returnFrequencyUnit: 'days' | 'blocks'; // testing toggle: enter frequency in raw blocks
  numberOfReturns: number;
  treasurySplitPercent: number;

  // DOT price (from oracle/API)
  dotPriceUsd: number;

  // Validation
  errors: Record<string, string>;
  touched: Record<string, boolean>;

  // Proposal
  proposal: DcaProposal | null;
  isBuilding: boolean;

  // UI state
  currentStep: 'form' | 'preview' | 'submit';
}

/**
 * State Actions
 */
export type WizardAction =
  | { type: 'SET_MODE'; payload: ProposalMode }
  | { type: 'SET_ORIGIN'; payload: ProposalOrigin }
  | { type: 'SET_TARGET_ASSET'; payload: TargetAsset }
  | { type: 'SET_DCA_ENABLED'; payload: boolean }
  | { type: 'SET_RETURNS_ENABLED'; payload: boolean }
  | { type: 'SET_DOT_AMOUNT'; payload: string }
  | { type: 'SET_HOLLAR_PER_RETURN'; payload: string }
  | { type: 'SET_DCA_FREQUENCY'; payload: number }
  | { type: 'SET_DCA_DURATION'; payload: number }
  | { type: 'SET_SLIPPAGE'; payload: number }
  | { type: 'SET_RETURN_FREQUENCY'; payload: number }
  | { type: 'SET_RETURN_FREQUENCY_UNIT'; payload: 'days' | 'blocks' }
  | { type: 'SET_NUMBER_OF_RETURNS'; payload: number }
  | { type: 'SET_TREASURY_SPLIT'; payload: number }
  | { type: 'SET_DOT_PRICE'; payload: number }
  | { type: 'SET_FIELD_TOUCHED'; payload: string }
  | { type: 'BUILD_PROPOSAL_START' }
  | { type: 'BUILD_PROPOSAL_SUCCESS'; payload: DcaProposal }
  | { type: 'BUILD_PROPOSAL_ERROR'; payload: string }
  /** A build was superseded (inputs or provider changed) before it finished. */
  | { type: 'BUILD_PROPOSAL_ABANDONED' }
  | { type: 'GO_TO_STEP'; payload: 'form' | 'preview' | 'submit' }
  | { type: 'RESET' };

/**
 * Initial State
 */
const initialState: WizardState = {
  network: 'polkadot',
  mode: 'both',
  origin: 'fellowship',
  targetAsset: 'HOLLAR',
  dcaEnabled: true,
  returnsEnabled: true,
  dotAmount: '',
  hollarAmountPerReturn: '',
  dcaFrequencyBlocks: DEFAULTS.DCA_FREQUENCY_BLOCKS,
  dcaDurationDays: DEFAULTS.DCA_DURATION_DAYS,
  slippagePercent: DEFAULTS.SLIPPAGE_PERCENT,
  returnFrequencyDays: DEFAULTS.RETURN_FREQUENCY_DAYS,
  returnFrequencyUnit: 'days',
  numberOfReturns: DEFAULTS.NUMBER_OF_RETURNS,
  treasurySplitPercent: DEFAULTS.TREASURY_SPLIT_PERCENT,
  dotPriceUsd: 5.0,
  errors: {},
  touched: {},
  proposal: null,
  isBuilding: false,
  currentStep: 'form',
};

type ValidatableField =
  | 'dotAmount'
  | 'hollarAmountPerReturn'
  | 'dcaFrequencyBlocks'
  | 'dcaDurationDays'
  | 'slippagePercent'
  | 'numberOfReturns'
  | 'treasurySplitPercent';

function getFieldValue(state: WizardState, field: ValidatableField): WizardState[ValidatableField] {
  return state[field];
}

/** Copy of `errors` without `key`. */
function withoutError(errors: Record<string, string>, key: string): Record<string, string> {
  const rest = { ...errors };
  delete rest[key];
  return rest;
}

/** The subset of state the venue / leg predicates need. */
function legInputs(state: WizardState) {
  return { network: state.network, mode: state.mode, targetAsset: state.targetAsset };
}

/** Whether the selected target trades on Asset Hub (dotUSD) rather than Hydration. */
export function isAssetHubTarget(state: Pick<WizardState, 'network' | 'targetAsset'>): boolean {
  return targetVenue(state) === 'assetHub';
}

/**
 * Validate individual field. Some fields are only relevant for certain modes or
 * venues — return null for fields not applicable to the current state.
 */
function validateField(field: string, value: WizardState[ValidatableField], state: WizardState): string | null {
  const legs = legInputs(state);
  const venue = targetVenue(legs);

  switch (field) {
    case 'dotAmount': {
      if (!hasDcaLeg(legs)) return null;
      const strValue = value as string;
      if (!strValue || strValue === '') {
        return 'DOT amount is required';
      }
      try {
        const amount = parseDotAmount(strValue);
        if (amount <= 0n) {
          return 'DOT amount must be greater than 0';
        }
        if (amount < VALIDATION.MIN_DOT_AMOUNT) {
          return `Minimum DOT amount is ${Number(VALIDATION.MIN_DOT_AMOUNT) / 1e10} DOT`;
        }
      } catch {
        return 'Invalid DOT amount format';
      }
      return null;
    }

    case 'hollarAmountPerReturn': {
      if (state.mode !== 'return') return null;
      const strValue = value as string;
      if (!strValue || strValue === '') {
        return 'HOLLAR per return is required';
      }
      try {
        const amount = parseUnits(strValue, getTargetAsset(state.network, 'HOLLAR').decimals);
        if (amount <= 0n) {
          return 'HOLLAR per return must be greater than 0';
        }
      } catch {
        return 'Invalid HOLLAR amount format';
      }
      return null;
    }

    case 'dcaFrequencyBlocks': {
      if (!hasDcaLeg(legs)) return null;
      const numValue = value as number;
      const minimum = minFrequencyBlocks(venue);
      if (numValue < minimum) {
        return `Minimum DCA frequency is ${minimum} blocks`;
      }
      return null;
    }

    case 'dcaDurationDays': {
      if (!hasDcaLeg(legs)) return null;
      const numValue = value as number;
      if (numValue <= 0) {
        return 'DCA duration must be greater than 0 days';
      }
      return null;
    }

    case 'slippagePercent': {
      // Only Hydration's DCA pallet has a per-trade slippage parameter.
      if (!hasDcaLeg(legs) || venue !== 'hydration') return null;
      const numValue = value as number;
      if (numValue < 0.1 || numValue > 10) {
        return 'Slippage must be between 0.1% and 10%';
      }
      return null;
    }

    case 'numberOfReturns': {
      // In 'both' mode the count is auto-derived from duration / frequency, so
      // it doesn't need a UI cap. 'return' mode is user-input → validate.
      if (state.mode !== 'return') return null;
      const numValue = value as number;
      if (numValue < VALIDATION.MIN_RETURNS || numValue > VALIDATION.MAX_RETURNS) {
        return `Number of returns must be between ${VALIDATION.MIN_RETURNS} and ${VALIDATION.MAX_RETURNS}`;
      }
      return null;
    }

    case 'treasurySplitPercent': {
      if (!hasSplit(legs)) return null;
      const numValue = value as number;
      if (numValue < 0 || numValue > 100) {
        return 'Treasury split must be between 0 and 100';
      }
      return null;
    }

    default:
      return null;
  }
}

/**
 * Validate all fields for the current mode.
 */
function validateAllFields(state: WizardState): Record<string, string> {
  const errors: Record<string, string> = {};

  const fields: ValidatableField[] = [
    'dotAmount',
    'hollarAmountPerReturn',
    'dcaFrequencyBlocks',
    'dcaDurationDays',
    'slippagePercent',
    'numberOfReturns',
    'treasurySplitPercent',
  ];

  for (const field of fields) {
    const error = validateField(field, getFieldValue(state, field), state);
    if (error) {
      errors[field] = error;
    }
  }

  return errors;
}

function updateFieldWithValidation<K extends ValidatableField>(
  state: WizardState,
  field: K,
  value: WizardState[K]
): WizardState {
  const nextState = { ...state, [field]: value };
  const error = validateField(field, value, nextState);
  const restErrors = withoutError(state.errors, field);
  return {
    ...nextState,
    errors: error ? { ...restErrors, [field]: error } : restErrors,
  };
}

/**
 * The DCA-off + returns-off combination produces no calls. Surface it as a
 * general error so the form blocks progression.
 */
function validateCombination(dcaEnabled: boolean, returnsEnabled: boolean): string | null {
  if (!dcaEnabled && !returnsEnabled) {
    return 'Enable the DCA, automatic returns, or both to build a proposal.';
  }
  return null;
}

/**
 * Apply a target-asset choice to the toggles / mode. dotUSD has exactly one call
 * shape (scheduled swaps), so it pins DCA on, returns off and mode 'setup', and
 * lifts the frequency to the Asset Hub minimum. HOLLAR restores the full set of
 * toggles with the DCA + returns default.
 */
export function applyTargetAsset(state: WizardState, targetAsset: TargetAsset): WizardState {
  if (targetVenue({ network: state.network, targetAsset }) === 'assetHub') {
    return {
      ...state,
      targetAsset,
      dcaEnabled: true,
      returnsEnabled: false,
      mode: 'setup',
      dcaFrequencyBlocks: Math.max(
        state.dcaFrequencyBlocks,
        state.targetAsset === targetAsset
          ? DCA_CONFIG.ASSET_HUB.MIN_TICK_BLOCKS
          : DCA_CONFIG.ASSET_HUB.DEFAULT_TICK_BLOCKS,
      ),
      errors: withoutError(state.errors, 'combination'),
    };
  }
  const dcaEnabled = true;
  const returnsEnabled = true;
  return {
    ...state,
    targetAsset,
    dcaEnabled,
    returnsEnabled,
    mode: deriveProposalMode(dcaEnabled, returnsEnabled) ?? state.mode,
  };
}

/**
 * Reducer
 */
function wizardReducer(state: WizardState, action: WizardAction): WizardState {
  switch (action.type) {
    case 'SET_MODE': {
      // Re-validate all fields under the new mode.
      const nextState = { ...state, mode: action.payload };
      return { ...nextState, errors: validateAllFields(nextState) };
    }

    case 'SET_ORIGIN':
      return { ...state, origin: action.payload };

    case 'SET_TARGET_ASSET': {
      if (state.targetAsset === action.payload) return state;
      const nextState = applyTargetAsset(state, action.payload);
      return { ...nextState, errors: validateAllFields(nextState) };
    }

    case 'SET_DCA_ENABLED': {
      if (isAssetHubTarget(state)) return state; // pinned on for dotUSD
      const dcaEnabled = action.payload;
      const mode = deriveProposalMode(dcaEnabled, state.returnsEnabled) ?? state.mode;
      const nextState = { ...state, dcaEnabled, mode };
      const errors = validateAllFields(nextState);
      const combo = validateCombination(dcaEnabled, state.returnsEnabled);
      return {
        ...nextState,
        errors: combo ? { ...errors, combination: combo } : errors,
      };
    }

    case 'SET_RETURNS_ENABLED': {
      if (isAssetHubTarget(state)) return state; // no return leg for dotUSD
      const returnsEnabled = action.payload;
      const mode = deriveProposalMode(state.dcaEnabled, returnsEnabled) ?? state.mode;
      const nextState = { ...state, returnsEnabled, mode };
      const errors = validateAllFields(nextState);
      const combo = validateCombination(state.dcaEnabled, returnsEnabled);
      return {
        ...nextState,
        errors: combo ? { ...errors, combination: combo } : errors,
      };
    }

    case 'SET_DOT_AMOUNT':
      return updateFieldWithValidation(state, 'dotAmount', action.payload);

    case 'SET_HOLLAR_PER_RETURN':
      return updateFieldWithValidation(state, 'hollarAmountPerReturn', action.payload);

    case 'SET_DCA_FREQUENCY':
      return updateFieldWithValidation(state, 'dcaFrequencyBlocks', action.payload);

    case 'SET_DCA_DURATION': {
      const newState = updateFieldWithValidation(state, 'dcaDurationDays', action.payload);
      // Auto-calc returns only relevant when DCA is part of the batch.
      if (state.mode !== 'return') {
        const numberOfReturns = calculateNumberOfReturns(action.payload, newState.returnFrequencyDays);
        return { ...newState, numberOfReturns };
      }
      return newState;
    }

    case 'SET_SLIPPAGE':
      return updateFieldWithValidation(state, 'slippagePercent', action.payload);

    case 'SET_RETURN_FREQUENCY': {
      // In 'both' mode, the count is fully derived from duration / frequency;
      // 'return' mode keeps the manual count knob.
      if (state.mode !== 'return') {
        const numberOfReturns = calculateNumberOfReturns(state.dcaDurationDays, action.payload);
        return { ...state, returnFrequencyDays: action.payload, numberOfReturns };
      }
      return { ...state, returnFrequencyDays: action.payload };
    }

    case 'SET_RETURN_FREQUENCY_UNIT':
      return { ...state, returnFrequencyUnit: action.payload };

    case 'SET_NUMBER_OF_RETURNS':
      return updateFieldWithValidation(state, 'numberOfReturns', action.payload);

    case 'SET_TREASURY_SPLIT':
      return updateFieldWithValidation(state, 'treasurySplitPercent', action.payload);

    case 'SET_DOT_PRICE':
      if (state.dotPriceUsd === action.payload) return state;
      return { ...state, dotPriceUsd: action.payload };

    case 'SET_FIELD_TOUCHED':
      return {
        ...state,
        touched: { ...state.touched, [action.payload]: true },
      };

    case 'BUILD_PROPOSAL_START':
      return { ...state, isBuilding: true, errors: withoutError(state.errors, 'general') };

    case 'BUILD_PROPOSAL_ABANDONED':
      return { ...state, isBuilding: false };

    case 'BUILD_PROPOSAL_SUCCESS':
      return {
        ...state,
        proposal: action.payload,
        isBuilding: false,
      };

    case 'BUILD_PROPOSAL_ERROR':
      return {
        ...state,
        errors: { ...state.errors, general: action.payload },
        isBuilding: false,
      };

    case 'GO_TO_STEP':
      return { ...state, currentStep: action.payload };

    case 'RESET':
      return initialState;

    default:
      return state;
  }
}

/**
 * Hydrate initial state from the URL query params so a shared link lands on a
 * pre-filled form. Runs synchronously in the reducer's lazy initializer, so the
 * form renders filled on first paint and the auto-build effect picks it up.
 */
function initFromUrl(): WizardState {
  if (typeof window === 'undefined') return initialState;
  const merged = applyParamsToState(window.location.search, initialState);
  return { ...merged, errors: validateAllFields(merged) };
}

/**
 * Hook
 */
export function useWizardState() {
  const [state, dispatch] = useReducer(wizardReducer, initialState, initFromUrl);

  // Keep the address bar in sync with the form so the URL is always a
  // shareable record of the config. replaceState (not pushState) avoids
  // polluting browser history on every keystroke.
  useEffect(() => {
    if (typeof window === 'undefined') return;
    const qs = buildSearchParams(state);
    const url = qs ? `${window.location.pathname}?${qs}` : window.location.pathname;
    window.history.replaceState(null, '', url);
  }, [
    state.network,
    state.mode,
    state.origin,
    state.targetAsset,
    state.dcaEnabled,
    state.returnsEnabled,
    state.dotAmount,
    state.hollarAmountPerReturn,
    state.dcaFrequencyBlocks,
    state.dcaDurationDays,
    state.slippagePercent,
    state.returnFrequencyDays,
    state.returnFrequencyUnit,
    state.numberOfReturns,
    state.treasurySplitPercent,
  ]);

  // Rebuild when the provider changes: switching it destroys the chain clients,
  // and a build waiting on the old client would never finish.
  const [providerMode, setProviderModeState] = useState<ProviderMode>(getProviderMode);
  useEffect(() => {
    const subscription = providerMode$.subscribe(setProviderModeState);
    return () => subscription.unsubscribe();
  }, []);

  // Auto-build proposal when inputs change (debounced)
  useEffect(() => {
    // Set when this build is superseded; its late result must not overwrite a newer one.
    let superseded = false;
    let started = false;
    let finished = false;
    const timer = setTimeout(async () => {
      // Only build if we have valid inputs for the current mode.
      const errors = validateAllFields(state);
      if (Object.keys(errors).length > 0) {
        return;
      }

      const legs = legInputs(state);
      const dca = hasDcaLeg(legs);
      const returns = hasReturnLeg(legs);
      const split = hasSplit(legs);
      const hydration = targetVenue(legs) === 'hydration';

      // Gate: per-mode, ensure required inputs are non-empty.
      if (dca && !state.dotAmount) return;
      if (state.mode === 'return' && !state.hollarAmountPerReturn) return;

      try {
        started = true;
        dispatch({ type: 'BUILD_PROPOSAL_START' });

        const inputs: DcaWizardInputs = {
          network: state.network,
          mode: state.mode,
          origin: state.origin,
          targetAsset: state.targetAsset,
          dotAmount: dca ? parseDotAmount(state.dotAmount) : undefined,
          dcaFrequencyBlocks: dca ? state.dcaFrequencyBlocks : undefined,
          dcaDurationDays: dca ? state.dcaDurationDays : undefined,
          slippagePercent: dca && hydration ? state.slippagePercent : undefined,
          hollarAmountPerReturn:
            state.mode === 'return'
              ? parseUnits(state.hollarAmountPerReturn, getTargetAsset(state.network, 'HOLLAR').decimals)
              : undefined,
          returnFrequencyDays: returns ? state.returnFrequencyDays : undefined,
          numberOfReturns: returns ? state.numberOfReturns : undefined,
          treasurySplitPercent: split ? state.treasurySplitPercent : undefined,
          salarySplitPercent: split ? 100 - state.treasurySplitPercent : undefined,
        };

        const proposal = await buildDcaProposal(inputs, state.dotPriceUsd);
        finished = true;
        if (!superseded) dispatch({ type: 'BUILD_PROPOSAL_SUCCESS', payload: proposal });
      } catch (error) {
        finished = true;
        if (superseded) return;
        dispatch({
          type: 'BUILD_PROPOSAL_ERROR',
          payload: error instanceof Error ? error.message : 'Failed to build proposal',
        });
      }
    }, 500);

    return () => {
      superseded = true;
      clearTimeout(timer);
      if (started && !finished) dispatch({ type: 'BUILD_PROPOSAL_ABANDONED' });
    };
  }, [
    providerMode,
    state.network,
    state.mode,
    state.origin,
    state.targetAsset,
    state.dotAmount,
    state.hollarAmountPerReturn,
    state.dcaFrequencyBlocks,
    state.dcaDurationDays,
    state.slippagePercent,
    state.returnFrequencyDays,
    state.numberOfReturns,
    state.treasurySplitPercent,
    state.dotPriceUsd,
  ]);

  // Derived values
  const hasRequiredInput =
    state.mode === 'return' ? !!state.hollarAmountPerReturn : !!state.dotAmount;
  const isFormValid = Object.keys(state.errors).length === 0 && hasRequiredInput;
  const canProceedToPreview =
    isFormValid && state.proposal !== null && state.proposal.validation.valid && !state.isBuilding;

  return {
    state,
    dispatch,
    isFormValid,
    canProceedToPreview,
  };
}
