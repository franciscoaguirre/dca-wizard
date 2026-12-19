/**
 * DCA Wizard Form Component
 * Target- and mode-aware form: HOLLAR (Hydration DCA + optional returns) or
 * dotUSD (Asset Hub swap ticks paying the beneficiaries directly).
 */

import type { WizardState, WizardAction } from './use-wizard-state';
import { isAssetHubTarget } from './use-wizard-state';
import type { ProposalOrigin, TargetAsset } from '../api/constants';
import {
  DCA_CONFIG,
  DEFAULTS,
  blocksPerDay,
  blocksToMinutes,
  formatShort,
  getTargetAsset,
} from '../api/constants';
import { frequencyChain, minFrequencyBlocks } from '../governance/builder';
import { tickShareOfPoolBps } from '../governance/asset-hub-swap';
import { Card, CardContent } from '../components/ui/card';
import { Input } from '../components/ui/input';
import { NumberInput } from '../components/ui/number-input';
import { Label } from '../components/ui/label';
import { Button } from '../components/ui/button';
import { Alert, AlertDescription } from '../components/ui/alert';
import { Slider } from '../components/ui/slider';
import { InfoPanel } from '../components/InfoPanel';
import { ArrowDown } from 'lucide-react';
import { useDotPrice } from '../api/price';
import { useEffect, useState } from 'react';
import { getProviderMode, providerMode$, type ProviderMode } from '../api/clients/provider-mode';

interface DcaWizardFormProps {
  state: WizardState;
  dispatch: React.Dispatch<WizardAction>;
  onNext: () => void;
}

const ORIGINS: Array<{ value: ProposalOrigin; label: string; description: string }> = [
  {
    value: 'treasury',
    label: 'Main Treasury',
    description: 'Spend DOT from the main Polkadot Treasury. Submitted as an Asset Hub Root referendum.',
  },
  {
    value: 'fellowship',
    label: 'Fellowship sub-treasury',
    description: 'Use the Fellowship Treasury balance. Submitted as a Collectives Architects referendum.',
  },
];

const TARGETS: Array<{ value: TargetAsset; label: string; description: string }> = [
  {
    value: 'HOLLAR',
    label: 'HOLLAR · on Hydration',
    description: "Hydration's DCA pallet trades DOT → HOLLAR; a scheduled return brings HOLLAR back to Asset Hub.",
  },
  {
    value: 'dotUSD',
    label: 'dotUSD · on Asset Hub',
    description: "Scheduled swaps on Asset Hub's DOT/dotUSD pool; each swap pays the beneficiaries directly.",
  },
];

/** Segmented card picker shared by the origin and target choices. */
function ChoiceGrid<T extends string>({
  options,
  value,
  onChange,
}: {
  options: Array<{ value: T; label: string; description: string }>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="grid grid-cols-1 md:grid-cols-2 gap-3">
      {options.map((option) => {
        const active = value === option.value;
        return (
          <button
            key={option.value}
            type="button"
            onClick={() => onChange(option.value)}
            className={`text-left rounded-nested p-4 transition-colors cursor-pointer ${
              active
                ? 'bg-selection-container-active border-2 border-default-inverted'
                : 'bg-surface-nested border-2 border-transparent hover:bg-selection-container-hover'
            }`}
          >
            <p className="text-sm font-semibold text-primary">{option.label}</p>
            <p className="text-xs text-secondary mt-1">{option.description}</p>
          </button>
        );
      })}
    </div>
  );
}

/** Errors about one part of the form, rendered where that part is. */
function FormIssues({ issues }: { issues: (string | undefined)[] }) {
  const shown = issues.filter((issue): issue is string => Boolean(issue));
  if (shown.length === 0) return null;
  return (
    <Alert variant="error" data-form-issue>
      <AlertDescription>
        {shown.length === 1 ? (
          <p className="text-sm text-error">{shown[0]}</p>
        ) : (
          <ul className="list-disc list-inside space-y-1 text-sm text-error">
            {shown.map((issue) => <li key={issue}>{issue}</li>)}
          </ul>
        )}
      </AlertDescription>
    </Alert>
  );
}

/** Scroll the first visible form error into view. */
function showFirstIssue() {
  document.querySelector('[data-form-issue]')?.scrollIntoView({ behavior: 'smooth', block: 'center' });
}

function useProviderMode(): ProviderMode {
  const [mode, setMode] = useState<ProviderMode>(getProviderMode);
  useEffect(() => {
    const subscription = providerMode$.subscribe(setMode);
    return () => subscription.unsubscribe();
  }, []);
  return mode;
}

export function DcaWizardForm({ state, dispatch, onNext }: DcaWizardFormProps) {
  const hasErrors = Object.keys(state.errors).length > 0;
  const { price: dotPrice } = useDotPrice();
  const assetHub = isAssetHubTarget(state);
  const target = getTargetAsset(state.network, state.targetAsset);
  const symbol = target.symbol;
  const showSetup = state.dcaEnabled;
  const showReturn = state.returnsEnabled && !assetHub;
  const showSplit = state.returnsEnabled || assetHub;
  const calculations = state.proposal?.calculations;
  const venue = assetHub ? 'assetHub' : 'hydration';
  const minFrequency = minFrequencyBlocks(venue);

  useEffect(() => {
    dispatch({ type: 'SET_DOT_PRICE', payload: dotPrice });
  }, [dotPrice, dispatch]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!hasErrors && state.proposal?.validation.valid) {
      onNext();
    }
  };

  const providerMode = useProviderMode();
  // Problems found while building the proposal (pool limits, quote failures), shown
  // next to the conversion they are about rather than at the end of the form.
  const buildIssues = [
    ...(state.proposal?.validation.valid === false ? state.proposal.validation.errors : []),
    ...(state.errors.general ? [`Could not build the proposal: ${state.errors.general}`] : []),
  ];
  const issueCount = Object.keys(state.errors).length + (state.proposal?.validation.valid === false ? state.proposal.validation.errors.length : 0);
  const blocked = issueCount > 0 && !state.isBuilding;
  const dotAmountNum = parseFloat(state.dotAmount) || 0;
  const usdValue = dotAmountNum * dotPrice;
  // HOLLAR: USD-peg estimate off the CoinGecko price. dotUSD: live pool quote from
  // the built proposal (null until the first build completes).
  const estimatedOutput: string | null = assetHub
    ? calculations?.estimatedStableTotal != null
      ? formatShort(calculations.estimatedStableTotal, target.decimals)
      : null
    : (usdValue * 0.99).toLocaleString(undefined, { maximumFractionDigits: 0 });

  const poolPrice =
    assetHub && calculations?.quotePerTrade != null && (calculations.dotPerTrade ?? 0n) > 0n
      ? (Number(calculations.quotePerTrade) / 10 ** target.decimals) /
        (Number(calculations.dotPerTrade) / 1e10)
      : null;
  const tickShareBps =
    assetHub && calculations?.poolDotReserve != null && calculations.dotPerTrade != null
      ? tickShareOfPoolBps(calculations.dotPerTrade, calculations.poolDotReserve)
      : null;

  return (
    <form onSubmit={handleSubmit} className="space-y-5">
      <InfoPanel />

      {/* ① Origin */}
      <Card>
        <CardContent className="pt-6">
          <h2 className="text-base font-semibold text-primary mb-1">1. Origin</h2>
          <p className="text-xs text-secondary mb-4">Where the DOT comes from, and which referendum authorizes it.</p>
          <ChoiceGrid
            options={ORIGINS}
            value={state.origin}
            onChange={(value) => dispatch({ type: 'SET_ORIGIN', payload: value })}
          />
        </CardContent>
      </Card>

      {/* ② DCA */}
      <Card>
        <CardContent className="pt-6 space-y-6">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-primary">2. DCA</h2>
              <p className="text-xs text-secondary">
                {assetHub
                  ? `Convert DOT to ${symbol} over time on Asset Hub.`
                  : `Convert DOT to ${symbol} over time on Hydration.`}
              </p>
            </div>
            {!assetHub && (
              <label className="flex items-center gap-2 text-xs text-tertiary cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={state.dcaEnabled}
                  onChange={(e) => dispatch({ type: 'SET_DCA_ENABLED', payload: e.target.checked })}
                  className="h-3.5 w-3.5 rounded border cursor-pointer"
                />
                Set up a DCA
              </label>
            )}
          </div>

          <div className="space-y-2">
            <Label className="text-xs text-tertiary uppercase tracking-wide">Target stablecoin</Label>
            <ChoiceGrid
              options={TARGETS}
              value={state.targetAsset}
              onChange={(value) => dispatch({ type: 'SET_TARGET_ASSET', payload: value })}
            />
          </div>

          {!state.dcaEnabled && (
            <p className="text-xs text-tertiary">
              DCA is off — this proposal will only schedule returns (e.g. to sweep leftover {symbol}).
            </p>
          )}

          {showSetup && (
            <>
              <div className="space-y-3">
                <div className="space-y-2">
                  <Label className="text-xs text-tertiary uppercase tracking-wide">You're converting</Label>
                  <div className="bg-surface-nested rounded-nested p-4 focus-within:outline-2 focus-within:outline-offset-[-2px] focus-within:outline-[var(--focus-ring)]">
                    <div className="flex items-center justify-between">
                      <Input
                        type="text"
                        placeholder="0"
                        value={state.dotAmount}
                        onChange={(e) =>
                          dispatch({ type: 'SET_DOT_AMOUNT', payload: e.target.value })
                        }
                        onBlur={() =>
                          dispatch({ type: 'SET_FIELD_TOUCHED', payload: 'dotAmount' })
                        }
                        className="border-0 bg-transparent text-2xl font-semibold w-full p-0 focus-visible:outline-none"
                      />
                      <span className="text-base font-semibold text-primary ml-2">DOT</span>
                    </div>
                    {dotAmountNum > 0 && (
                      <p className="text-xs text-tertiary mt-1">
                        ≈ ${usdValue.toLocaleString(undefined, { maximumFractionDigits: 2 })} USD
                      </p>
                    )}
                  </div>
                  {(state.touched.dotAmount || state.dotAmount !== '') && state.errors.dotAmount && (
                    <p className="text-xs text-error" data-form-issue>{state.errors.dotAmount}</p>
                  )}
                </div>

                <div className="flex justify-center">
                  <div className="bg-surface-container rounded-full p-2 -my-3 z-10 relative">
                    <ArrowDown className="h-4 w-4 text-tertiary" />
                  </div>
                </div>

                <div className="space-y-2">
                  <Label className="text-xs text-tertiary uppercase tracking-wide">To receive (estimated)</Label>
                  <div className="bg-surface-nested rounded-nested p-4">
                    <div className="flex items-center justify-between">
                      <span className="text-2xl font-semibold text-primary">
                        {dotAmountNum > 0 ? (estimatedOutput != null ? `≈ ${estimatedOutput}` : '…') : '0'}
                      </span>
                      <span className="text-base font-semibold text-primary ml-2">{symbol}</span>
                    </div>
                    {assetHub && dotAmountNum > 0 && estimatedOutput == null && !buildIssues.length ? (
                      <p className="text-xs text-tertiary mt-1">
                        Getting a quote from the Asset Hub DOT/{symbol} pool…
                        {providerMode === 'smoldot' &&
                          ' The light client can take a few minutes to sync. For a faster start, switch to WebSocket RPC in the connection menu.'}
                      </p>
                    ) : assetHub && (
                      <p className="text-xs text-tertiary mt-1">
                        {poolPrice != null
                          ? `Quoted from the Asset Hub DOT/${symbol} pool · 1 DOT ≈ ${poolPrice.toFixed(4)} ${symbol}`
                          : `Quoted from the Asset Hub DOT/${symbol} pool`}
                      </p>
                    )}
                  </div>
                </div>
                <FormIssues issues={buildIssues} />
              </div>

              <div>
                <h3 className="text-sm font-semibold text-primary mb-4">DCA configuration</h3>
                <div className="grid grid-cols-2 md:grid-cols-4 gap-4">
                  <div className="space-y-2">
                    <Label htmlFor="dcaFrequency">Frequency</Label>
                    <div className="flex items-center gap-2">
                      <NumberInput
                        id="dcaFrequency"
                        min={String(minFrequency)}
                        value={state.dcaFrequencyBlocks}
                        parse={(s) => parseInt(s, 10)}
                        onChange={(val) =>
                          dispatch({ type: 'SET_DCA_FREQUENCY', payload: val })
                        }
                        className="w-full"
                      />
                      <span className="text-xs text-tertiary whitespace-nowrap">blocks</span>
                    </div>
                    <p className="text-xs text-tertiary">
                      ≈ {blocksToMinutes(state.dcaFrequencyBlocks, frequencyChain(venue))} min
                      {assetHub ? ' · one XCM per tick' : ''}
                    </p>
                    {state.errors.dcaFrequencyBlocks && (
                      <p className="text-xs text-error" data-form-issue>{state.errors.dcaFrequencyBlocks}</p>
                    )}
                  </div>

                  <div className="space-y-2">
                    <Label htmlFor="dcaDuration">Duration</Label>
                    <div className="flex items-center gap-2">
                      <NumberInput
                        id="dcaDuration"
                        min="1"
                        value={state.dcaDurationDays}
                        parse={(s) => parseInt(s, 10)}
                        onChange={(val) =>
                          dispatch({ type: 'SET_DCA_DURATION', payload: val })
                        }
                        className="w-full"
                      />
                      <span className="text-xs text-tertiary whitespace-nowrap">days</span>
                    </div>
                    {state.errors.dcaDurationDays && (
                      <p className="text-xs text-error" data-form-issue>{state.errors.dcaDurationDays}</p>
                    )}
                  </div>

                  {assetHub ? (
                    <div className="space-y-2">
                      <Label>Minimum per trade</Label>
                      <div className="pt-1.5">
                        <p className="text-base font-semibold text-primary">
                          {calculations?.minOutPerTrade != null
                            ? `${formatShort(calculations.minOutPerTrade, target.decimals)} ${symbol}`
                            : '—'}
                        </p>
                        <p className="text-xs text-tertiary">
                          {DCA_CONFIG.PRICE_DECLINE_BUFFER_PERCENT}% below today's pool price, fixed at proposal time
                        </p>
                      </div>
                    </div>
                  ) : (
                    <div className="space-y-2">
                      <Label htmlFor="slippage">Slippage</Label>
                      <div className="flex items-center gap-2">
                        <NumberInput
                          id="slippage"
                          min="0.1"
                          max="10"
                          step="0.1"
                          value={state.slippagePercent}
                          onChange={(val) =>
                            dispatch({ type: 'SET_SLIPPAGE', payload: val })
                          }
                          className="w-full"
                        />
                        <span className="text-xs text-tertiary">%</span>
                      </div>
                      {state.errors.slippagePercent && (
                        <p className="text-xs text-error" data-form-issue>{state.errors.slippagePercent}</p>
                      )}
                    </div>
                  )}

                  <div className="space-y-2">
                    <Label>Total trades</Label>
                    <div className="pt-1.5">
                      <p className="text-base font-semibold text-primary">
                        {calculations?.totalTrades?.toLocaleString() ?? '—'}
                      </p>
                      {calculations?.dotPerTrade != null && (
                        <p className="text-xs text-tertiary">
                          {(Number(calculations.dotPerTrade) / 1e10).toFixed(2)} DOT each
                        </p>
                      )}
                      {calculations?.estimatedStableTotal != null &&
                        (calculations.totalTrades ?? 0) > 0 && (
                          <p className="text-xs text-tertiary">
                            ≈ {formatShort(
                              calculations.estimatedStableTotal / BigInt(calculations.totalTrades),
                              target.decimals,
                            )} {symbol} each
                          </p>
                        )}
                      {tickShareBps != null && Number.isFinite(tickShareBps) && (
                        <p className="text-xs text-tertiary">
                          {(tickShareBps / 100).toFixed(3)}% of pool DOT per trade
                        </p>
                      )}
                    </div>
                  </div>
                </div>
              </div>
            </>
          )}
        </CardContent>
      </Card>

      {/* ③ Destination */}
      <Card>
        <CardContent className="pt-6 space-y-6">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-base font-semibold text-primary">3. Destination</h2>
              <p className="text-xs text-secondary">
                {assetHub
                  ? `Each swap deposits ${symbol} straight into the Fellowship Treasury and Salary accounts on Asset Hub.`
                  : `Return ${symbol} to the Fellowship Treasury and Salary.`}
              </p>
            </div>
            {!assetHub && (
              <label className="flex items-center gap-2 text-xs text-tertiary cursor-pointer select-none">
                <input
                  type="checkbox"
                  checked={state.returnsEnabled}
                  onChange={(e) => dispatch({ type: 'SET_RETURNS_ENABLED', payload: e.target.checked })}
                  className="h-3.5 w-3.5 rounded border cursor-pointer"
                />
                Automatic returns
              </label>
            )}
          </div>

          <FormIssues issues={[state.errors.combination, ...(showSetup ? [] : buildIssues)]} />

          {showReturn && (
            <>
              {state.mode === 'return' && (
                <div>
                  <h3 className="text-sm font-semibold text-primary mb-2">Return amount</h3>
                  <div className="space-y-2">
                    <Label htmlFor="hollarPerReturn">HOLLAR per return</Label>
                    <div className="flex items-center gap-2">
                      <Input
                        id="hollarPerReturn"
                        type="text"
                        placeholder="0"
                        value={state.hollarAmountPerReturn}
                        onChange={(e) =>
                          dispatch({ type: 'SET_HOLLAR_PER_RETURN', payload: e.target.value })
                        }
                        onBlur={() =>
                          dispatch({ type: 'SET_FIELD_TOUCHED', payload: 'hollarAmountPerReturn' })
                        }
                        className="w-full"
                      />
                      <span className="text-xs text-tertiary whitespace-nowrap">HOLLAR</span>
                    </div>
                    <p className="text-xs text-tertiary">
                      Amount of HOLLAR to withdraw from the Fellowship Treasury sovereign on Hydration each return.
                    </p>
                    {(state.touched.hollarAmountPerReturn || state.hollarAmountPerReturn !== '') && state.errors.hollarAmountPerReturn && (
                      <p className="text-xs text-error" data-form-issue>{state.errors.hollarAmountPerReturn}</p>
                    )}
                  </div>
                </div>
              )}

              <div>
                <div className="flex items-center justify-between mb-4">
                  <h3 className="text-sm font-semibold text-primary">Periodic returns</h3>
                  <label className="flex items-center gap-2 text-xs text-tertiary cursor-pointer select-none">
                    <input
                      type="checkbox"
                      checked={state.returnFrequencyUnit === 'blocks'}
                      onChange={(e) =>
                        dispatch({
                          type: 'SET_RETURN_FREQUENCY_UNIT',
                          payload: e.target.checked ? 'blocks' : 'days',
                        })
                      }
                      className="h-3.5 w-3.5 rounded border cursor-pointer"
                    />
                    Test mode (blocks)
                  </label>
                </div>
                <div className="grid grid-cols-2 gap-4">
                <div className="space-y-2">
                  <Label htmlFor="returnFrequency">Return frequency</Label>
                  <div className="flex items-center gap-2">
                    {state.returnFrequencyUnit === 'days' ? (
                      <>
                        <NumberInput
                          id="returnFrequency"
                          min="1"
                          value={state.returnFrequencyDays}
                          parse={(s) => parseInt(s, 10)}
                          onChange={(val) =>
                            dispatch({ type: 'SET_RETURN_FREQUENCY', payload: val })
                          }
                          className="w-full"
                        />
                        <span className="text-xs text-tertiary whitespace-nowrap">days</span>
                      </>
                    ) : (
                      <>
                        <NumberInput
                          id="returnFrequency"
                          min="1"
                          value={Math.max(
                            1,
                            Math.round(state.returnFrequencyDays * blocksPerDay('COLLECTIVES'))
                          )}
                          parse={(s) => parseInt(s, 10)}
                          onChange={(blocks) =>
                            dispatch({
                              type: 'SET_RETURN_FREQUENCY',
                              payload: blocks / blocksPerDay('COLLECTIVES'),
                            })
                          }
                          className="w-full"
                        />
                        <span className="text-xs text-tertiary whitespace-nowrap">blocks</span>
                      </>
                    )}
                  </div>
                  <p className="text-xs text-tertiary">
                    {state.returnFrequencyUnit === 'days'
                      ? 'How often HOLLAR is returned to Treasury and Salary.'
                      : `≈ ${Math.round(state.returnFrequencyDays * 24 * 60)} min between returns`}
                  </p>
                </div>

                {state.mode === 'return' ? (
                  <div className="space-y-2">
                    <Label htmlFor="numberOfReturns">Number of returns</Label>
                    <NumberInput
                      id="numberOfReturns"
                      min="1"
                      max="52"
                      value={state.numberOfReturns}
                      parse={(s) => parseInt(s, 10)}
                      onChange={(val) =>
                        dispatch({ type: 'SET_NUMBER_OF_RETURNS', payload: val })
                      }
                      className="w-full"
                    />
                    {state.errors.numberOfReturns && (
                      <p className="text-xs text-error" data-form-issue>{state.errors.numberOfReturns}</p>
                    )}
                  </div>
                ) : (
                  <div className="space-y-2">
                    <Label>Number of returns</Label>
                    <div className="pt-1.5">
                      <p className="text-base font-semibold text-primary">
                        {state.numberOfReturns.toLocaleString()}
                      </p>
                      <p className="text-xs text-tertiary">
                        {state.returnFrequencyUnit === 'days'
                          ? `Schedule runs ≈ ${state.numberOfReturns * state.returnFrequencyDays} days`
                          : `Schedule runs ≈ ${(
                              state.numberOfReturns *
                              state.returnFrequencyDays *
                              blocksPerDay('COLLECTIVES')
                            ).toLocaleString()} blocks`}
                      </p>
                    </div>
                  </div>
                )}
              </div>

              {calculations?.estimatedStablePerReturn != null && (
                <div className="mt-4 bg-surface-nested rounded-nested p-4">
                  <div className="flex justify-between text-sm">
                    <span className="text-secondary">HOLLAR per return</span>
                    <span className="font-semibold text-primary">
                      ≈ {formatShort(calculations.estimatedStablePerReturn, target.decimals)} HOLLAR
                    </span>
                  </div>
                  <div className="flex justify-between text-sm mt-2">
                    <span className="text-secondary">Total across {state.numberOfReturns} returns</span>
                    <span className="font-semibold text-primary">
                      ≈ {formatShort(
                        calculations.estimatedStablePerReturn * BigInt(state.numberOfReturns),
                        target.decimals,
                      )} HOLLAR
                    </span>
                  </div>
                  {state.mode !== 'return' && (
                    <p className="text-xs text-tertiary mt-2">
                      Sized to one return period of DCA accumulation, less a {DEFAULTS.RETURN_BUFFER_PERCENT}% buffer for price drift and slippage.
                    </p>
                  )}
                  {state.mode === 'return' && (
                    <p className="text-xs text-tertiary mt-2">
                      The Fellowship Treasury sovereign on Hydration must hold at least this total before the first return executes.
                    </p>
                  )}
                  </div>
                )}
              </div>
            </>
          )}

          {showSplit && (
            <div>
              <h3 className="text-sm font-semibold text-primary mb-4">Beneficiary split</h3>
              <div className="space-y-4">
                <div className="flex justify-between text-xs text-secondary">
                  <span>Fellowship Treasury</span>
                  <span>Fellowship Salary</span>
                </div>

                <Slider
                  id="beneficiarySplit"
                  value={state.treasurySplitPercent}
                  onChange={(value) =>
                    dispatch({ type: 'SET_TREASURY_SPLIT', payload: value })
                  }
                  min={0}
                  max={100}
                  step={1}
                />

                <div className="flex justify-between text-base font-semibold">
                  <span className="text-primary">{state.treasurySplitPercent}%</span>
                  <span className="text-primary">{100 - state.treasurySplitPercent}%</span>
                </div>
                {state.errors.treasurySplitPercent && (
                  <p className="text-xs text-error" data-form-issue>{state.errors.treasurySplitPercent}</p>
                )}
                {assetHub && (
                  <p className="text-xs text-tertiary">
                    Applied to every swap: each tick runs one swap per beneficiary with that share of the DOT.
                  </p>
                )}
              </div>
            </div>
          )}
        </CardContent>
      </Card>

      <div className="space-y-3">
        {!state.proposal && !state.isBuilding && state.mode !== 'return' && state.dotAmount === '' && (
          <Alert>
            <AlertDescription>
              Enter a DOT amount (minimum 100 DOT) to continue.
            </AlertDescription>
          </Alert>
        )}
        {!state.proposal && !state.isBuilding && state.mode === 'return' && state.returnsEnabled && state.hollarAmountPerReturn === '' && (
          <Alert>
            <AlertDescription>Enter a HOLLAR amount per return to continue.</AlertDescription>
          </Alert>
        )}
        <div className="flex items-center justify-end gap-4">
          {blocked && (
            <p className="text-sm text-error">
              {issueCount === 1 ? 'An issue above needs fixing.' : `${issueCount} issues above need fixing.`}{' '}
              <button
                type="button"
                onClick={showFirstIssue}
                className="font-medium underline underline-offset-2 hover:text-primary transition-colors cursor-pointer"
              >
                Show
              </button>
            </p>
          )}
          <Button
            type="submit"
            size="lg"
            disabled={hasErrors || !state.proposal?.validation.valid || state.isBuilding}
            className="min-w-[200px]"
          >
            {state.isBuilding ? 'Building proposal…' : 'Continue to preview'}
          </Button>
        </div>
      </div>
    </form>
  );
}
