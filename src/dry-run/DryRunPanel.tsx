/**
 * Dry-run panel for dotUSD proposals: asks the dry-run server to fork
 * Collectives + Asset Hub, injects the encoded call with its governance origin,
 * and lets the user run the schedule tick by tick while it shows what the fork
 * did — checks against the form, schedule, balances, pool, and every tick.
 */

import { useEffect, useState } from 'react';
import { Check, ChevronDown, FlaskConical, Loader2, Minus, X } from 'lucide-react';
import { cn } from '../lib/utils';
import { Card, CardContent, CardHeader, CardTitle } from '../components/ui/card';
import { Button } from '../components/ui/button';
import { Alert, AlertDescription } from '../components/ui/alert';
import { Input } from '../components/ui/input';
import {
  ACCOUNTS,
  BLOCK_TIME_SECONDS,
  DECIMALS,
  type ProposalOrigin,
} from '../api/constants';
import type { DcaProposal } from '../governance/builder';
import type { DryRunCommand, DryRunState, TickRecord } from './protocol';
import {
  LOCAL_SERVER_URL,
  mixedContentProblem,
  selectedEndpoints,
  useDryRun,
  useDryRunAvailability,
  useServerChoice,
  type ServerKind,
} from './useDryRun';

// ---------------------------------------------------------------------------
// Formatting
// ---------------------------------------------------------------------------

function units(value: string | bigint, decimals: number, precision = 2): string {
  const amount = BigInt(value);
  const negative = amount < 0n;
  const abs = negative ? -amount : amount;
  const divisor = 10n ** BigInt(decimals);
  const fraction = ((abs % divisor) * 10n ** BigInt(precision)) / divisor;
  const text = precision > 0
    ? `${(abs / divisor).toLocaleString()}.${fraction.toString().padStart(precision, '0')}`
    : (abs / divisor).toLocaleString();
  return negative ? `−${text}` : text;
}

const dot = (value: string | bigint) => units(value, DECIMALS.DOT);
const dotUsd = (value: string | bigint) => units(value, DECIMALS.DOTUSD);

function spotPrice(poolDot: string, poolDotUsd: string): number {
  const dotReserve = Number(BigInt(poolDot)) / 10 ** DECIMALS.DOT;
  return dotReserve === 0 ? 0 : Number(BigInt(poolDotUsd)) / 10 ** DECIMALS.DOTUSD / dotReserve;
}

function duration(seconds: number): string {
  if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
  if (seconds < 86_400) return `${(seconds / 3600).toFixed(1)} h`;
  return `${(seconds / 86_400).toFixed(1)} days`;
}

const RECIPIENTS: Record<string, string> = {
  [ACCOUNTS.FELLOWSHIP_TREASURY]: 'Fellowship Treasury',
  [ACCOUNTS.FELLOWSHIP_SALARY]: 'Fellowship Salary',
};
const recipient = (address: string) => RECIPIENTS[address] ?? `${address.slice(0, 6)}…${address.slice(-4)}`;

// ---------------------------------------------------------------------------
// Checks: what the fork did vs what the form asked for
// ---------------------------------------------------------------------------

type CheckStatus = 'pass' | 'fail' | 'pending';
interface CheckItem {
  label: string;
  status: CheckStatus;
  detail?: string;
}

function computeChecks(proposal: DcaProposal, state: DryRunState): CheckItem[] {
  const { inputs, calculations } = proposal;
  const facts = state.proposal;
  const checks: CheckItem[] = [];
  if (!facts) return checks;

  const dispatched = state.dispatch.length > 0 && state.dispatch.every((item) => item.success);
  checks.push({
    label: 'Proposal dispatches with its origin',
    status: state.dispatch.length === 0 ? 'pending' : dispatched ? 'pass' : 'fail',
    detail: state.dispatch.find((item) => !item.success)?.detail,
  });

  checks.push({
    label: `Ticks every ${inputs.dcaFrequencyBlocks?.toLocaleString()} Collectives blocks`,
    status: facts.periodBlocks === inputs.dcaFrequencyBlocks && facts.afterBlocks === inputs.dcaFrequencyBlocks ? 'pass' : 'fail',
    detail: `Call: first after ${facts.afterBlocks}, then every ${facts.periodBlocks}`,
  });

  const scheduledRuns = state.schedule?.totalRuns ?? null;
  checks.push({
    label: `${calculations.totalTrades.toLocaleString()} ticks in total`,
    status:
      scheduledRuns === null
        ? 'pending'
        : facts.repetitions === calculations.totalTrades && scheduledRuns === calculations.totalTrades
          ? 'pass'
          : 'fail',
    detail: `Call: ${facts.repetitions}; scheduler: ${scheduledRuns ?? '…'}`,
  });

  const treasuryShare = (calculations.dotPerTrade * BigInt(inputs.treasurySplitPercent ?? 0)) / 100n;
  const expectedLegs = [
    { sendTo: ACCOUNTS.FELLOWSHIP_TREASURY, dotIn: treasuryShare },
    { sendTo: ACCOUNTS.FELLOWSHIP_SALARY, dotIn: calculations.dotPerTrade - treasuryShare },
  ].filter((leg) => leg.dotIn > 0n);
  const legsMatch =
    facts.legs.length === expectedLegs.length &&
    expectedLegs.every((leg, index) => facts.legs[index].sendTo === leg.sendTo && BigInt(facts.legs[index].dotIn) === leg.dotIn);
  checks.push({
    label: `Each tick sells ${dot(calculations.dotPerTrade)} DOT, split ${inputs.treasurySplitPercent}% / ${inputs.salarySplitPercent}%`,
    status: legsMatch ? 'pass' : 'fail',
    detail: facts.legs.map((leg) => `${dot(leg.dotIn)} DOT → ${recipient(leg.sendTo)}`).join(' · '),
  });

  // Ticks run under a simulated pool shock are expected to fail; judge the real ones.
  const realTicks = state.ticks.filter((tick) => tick.poolShockPercent === 0);
  const lastRealTick = realTicks.at(-1);
  checks.push({
    label: 'Tick message executes on Asset Hub (preflight)',
    status: !lastRealTick ? 'pending' : lastRealTick.preflight.ok ? 'pass' : 'fail',
    detail: lastRealTick ? lastRealTick.preflight.detail : 'Run a tick at the real pool price',
  });

  checks.push({
    label: 'Every tick at the real pool price clears its floors',
    status: realTicks.length === 0 ? 'pending' : realTicks.every((tick) => tick.outcome === 'swapped') ? 'pass' : 'fail',
    detail: realTicks.length === 0 ? 'Run a tick at the real pool price' : `${realTicks.filter((tick) => tick.outcome === 'swapped').length} of ${realTicks.length} swapped`,
  });

  if (state.balances && state.schedule) {
    const perTick = facts.legs.reduce((sum, leg) => sum + BigInt(leg.dotIn), 0n);
    const covered = perTick === 0n ? 0n : BigInt(state.balances.latest.ftDot) / perTick;
    const remaining = BigInt(state.schedule.remaining);
    checks.push({
      label: 'Fellowship Treasury holds DOT for every remaining tick',
      status: covered >= remaining ? 'pass' : 'fail',
      detail: `Covers ${covered.toLocaleString()} of ${remaining.toLocaleString()} remaining ticks`,
    });
  }

  if (facts.treasuryTransfer) {
    checks.push({
      label: 'Treasury transfer funds the swaps',
      status: BigInt(facts.treasuryTransfer.amount) >= (inputs.dotAmount ?? 0n) ? 'pass' : 'fail',
      detail: `${dot(facts.treasuryTransfer.amount)} DOT → ${recipient(facts.treasuryTransfer.to)}`,
    });
  }

  checks.push({
    label: 'Schedule ends after its last tick',
    status: state.scheduleTerminated ? 'pass' : 'pending',
    detail: state.scheduleTerminated ? 'Task left the Collectives agenda' : 'Use “Jump to last tick”',
  });

  return checks;
}

// ---------------------------------------------------------------------------
// Pieces
// ---------------------------------------------------------------------------

function StatusIcon({ status }: { status: CheckStatus }) {
  if (status === 'pass') return <Check className="h-4 w-4 text-success shrink-0" />;
  if (status === 'fail') return <X className="h-4 w-4 text-error shrink-0" />;
  return <Minus className="h-4 w-4 text-tertiary shrink-0" />;
}

function Section({ title, children, className }: { title: string; children: React.ReactNode; className?: string }) {
  return (
    <div className={cn('bg-surface-nested rounded-nested p-4', className)}>
      <h4 className="text-xs font-semibold text-tertiary uppercase tracking-wide mb-3">{title}</h4>
      {children}
    </div>
  );
}

function Row({ label, value, delta }: { label: string; value: string; delta?: { text: string; positive: boolean } }) {
  return (
    <div className="flex items-baseline justify-between gap-4 text-sm py-1">
      <span className="text-secondary">{label}</span>
      <span className="text-primary font-medium tabular-nums text-right">
        {value}
        {delta && (
          <span className={cn('ml-2 text-xs', delta.positive ? 'text-success' : 'text-error')}>{delta.text}</span>
        )}
      </span>
    </div>
  );
}

function balanceDelta(before: string, after: string, format: (value: bigint) => string) {
  const change = BigInt(after) - BigInt(before);
  if (change === 0n) return undefined;
  return { text: `${change > 0n ? '+' : ''}${format(change)}`, positive: change > 0n };
}

const OUTCOME_LABEL: Record<TickRecord['outcome'], string> = {
  swapped: 'Swapped',
  'floor-failed': 'Below floor',
  'xcm-failed': 'Failed',
};

function TicksTable({ ticks }: { ticks: TickRecord[] }) {
  return (
    <div className="overflow-x-auto">
      <table className="w-full text-sm tabular-nums">
        <thead>
          <tr className="text-left text-xs text-tertiary">
            <th className="font-medium pb-2 pr-3">Tick</th>
            <th className="font-medium pb-2 pr-3">Recipient</th>
            <th className="font-medium pb-2 pr-3 text-right">DOT in</th>
            <th className="font-medium pb-2 pr-3 text-right">dotUSD out</th>
            <th className="font-medium pb-2 pr-3 text-right">Floor</th>
            <th className="font-medium pb-2 text-right">Above floor</th>
          </tr>
        </thead>
        <tbody>
          {ticks.map((tick) =>
            tick.legs.map((leg, legIndex) => {
              const margin =
                leg.out !== null
                  ? (Number(BigInt(leg.out) - BigInt(leg.minOut)) / Number(BigInt(leg.minOut))) * 100
                  : null;
              return (
                <tr key={`${tick.index}-${legIndex}`} className={cn(legIndex === 0 && 'border-t border-divider')}>
                  <td className="py-1.5 pr-3 align-top">
                    {legIndex === 0 && (
                      <div>
                        <span className="text-primary font-medium">#{tick.index}</span>{' '}
                        <span className={cn('text-xs', tick.outcome === 'swapped' ? 'text-success' : 'text-error')}>
                          {OUTCOME_LABEL[tick.outcome]}
                        </span>
                        {tick.poolShockPercent !== 0 && (
                          <span className="block text-xs text-warning">pool {tick.poolShockPercent}%</span>
                        )}
                      </div>
                    )}
                  </td>
                  <td className="py-1.5 pr-3 text-secondary">{recipient(leg.sendTo)}</td>
                  <td className="py-1.5 pr-3 text-right text-primary">{dot(leg.dotIn)}</td>
                  <td className="py-1.5 pr-3 text-right text-primary">{leg.out !== null ? dotUsd(leg.out) : '—'}</td>
                  <td className="py-1.5 pr-3 text-right text-secondary">{dotUsd(leg.minOut)}</td>
                  <td className={cn('py-1.5 text-right', margin === null ? 'text-tertiary' : 'text-primary')}>
                    {margin === null ? '—' : `${margin.toFixed(1)}%`}
                  </td>
                </tr>
              );
            }),
          )}
        </tbody>
      </table>
    </div>
  );
}

function useMinutesLeft(expiresAt: number | undefined): number | null {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 30_000);
    return () => clearInterval(timer);
  }, []);
  return expiresAt ? Math.max(0, Math.round((expiresAt - now) / 60_000)) : null;
}

// ---------------------------------------------------------------------------
// Panel
// ---------------------------------------------------------------------------

const SERVER_KINDS: { kind: ServerKind; label: string }[] = [
  { kind: 'local', label: 'This computer' },
  { kind: 'other', label: 'Another server' },
];

function ServerPicker({ kind, otherUrl, onKind, onOtherUrl }: {
  kind: ServerKind;
  otherUrl: string;
  onKind: (kind: ServerKind) => void;
  onOtherUrl: (url: string) => void;
}) {
  return (
    <div className="space-y-2">
      <div className="flex flex-wrap items-center gap-3">
        <span className="text-sm font-medium text-secondary">Server</span>
        <div role="radiogroup" aria-label="Dry-run server" className="inline-flex rounded-small bg-surface-nested p-0.5">
          {SERVER_KINDS.map((option) => (
            <button
              key={option.kind}
              type="button"
              role="radio"
              aria-checked={kind === option.kind}
              onClick={() => onKind(option.kind)}
              className={cn(
                'rounded-small px-3 py-1 text-sm font-medium transition-colors cursor-pointer',
                kind === option.kind
                  ? 'bg-selection-container-active text-primary'
                  : 'text-secondary hover:bg-selection-container-hover',
              )}
            >
              {option.label}
            </button>
          ))}
        </div>
        {kind === 'local' && <span className="font-mono text-xs text-tertiary">{LOCAL_SERVER_URL}</span>}
      </div>
      {kind === 'other' && (
        <Input
          value={otherUrl}
          onChange={(event) => onOtherUrl(event.target.value)}
          placeholder="https://dry-run.example.org"
          aria-label="Dry-run server URL"
          spellCheck={false}
          autoComplete="off"
          className="font-mono text-sm cursor-text"
        />
      )}
    </div>
  );
}

interface DryRunPanelProps {
  proposal: DcaProposal;
  callHex: string;
}

export function DryRunPanel({ proposal, callHex }: DryRunPanelProps) {
  const [serverChoice, setServerChoice] = useServerChoice();
  const endpoints = selectedEndpoints(serverChoice);
  const blocked = endpoints ? mixedContentProblem(endpoints) : null;
  const [availability, recheck] = useDryRunAvailability(blocked ? null : endpoints);
  const session = useDryRun();
  const [logOpen, setLogOpen] = useState(false);
  const state = session.state;
  const status = state?.session.status;
  const minutesLeft = useMinutesLeft(state?.session.expiresAt);
  const origin: ProposalOrigin = proposal.inputs.origin ?? 'fellowship';

  const running = session.connection === 'connecting' || session.connection === 'open';
  const ready = status === 'ready';
  const working = status === 'spawning' || status === 'injecting' || status === 'busy' || session.connection === 'connecting';
  const ended = status === 'ended' || status === 'error' || session.connection === 'closed';

  const run = (command: DryRunCommand) => session.command(command);
  const start = () => endpoints && session.start(endpoints, callHex, origin);

  const intro = (
    <p className="text-sm text-secondary">
      Forks Collectives and Asset Hub at their current state, enacts this call with its {origin === 'treasury' ? 'Root' : 'Fellowship Architects'} origin,
      and lets you run the swap ticks one by one. Nothing is submitted to Polkadot.
    </p>
  );

  if (!state && !running) {
    return (
      <Card>
        <CardHeader className="pb-2">
          <CardTitle className="flex items-center gap-2">
            <FlaskConical className="h-5 w-5" /> Dry run on a fork
          </CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {intro}
          {session.error && (
            <Alert variant="error">
              <AlertDescription>{session.error}</AlertDescription>
            </Alert>
          )}
          <ServerPicker
            kind={serverChoice.kind}
            otherUrl={serverChoice.otherUrl}
            onKind={(kind) => setServerChoice({ ...serverChoice, kind })}
            onOtherUrl={(otherUrl) => setServerChoice({ ...serverChoice, otherUrl })}
          />
          {!endpoints ? (
            <p className="text-sm text-warning">Enter the dry-run server's URL, e.g. https://dry-run.example.org.</p>
          ) : blocked ? (
            <p className="text-sm text-warning">{blocked}</p>
          ) : availability.kind === 'unreachable' ? (
            <div className="flex flex-wrap items-center gap-3">
              <p className="text-sm text-warning">
                No dry-run server answered at {endpoints.base}.
                {serverChoice.kind === 'local' && <> Start one with <code className="font-mono">npm run dry-run-server</code>.</>}
              </p>
              <Button variant="outline" size="sm" onClick={recheck}>Check again</Button>
            </div>
          ) : (
            <div className="flex items-center gap-3">
              <Button onClick={start} disabled={availability.kind !== 'available'}>Start dry run</Button>
              {availability.kind === 'checking' && <span className="text-xs text-tertiary">Checking {endpoints.base}…</span>}
              {availability.kind === 'available' && (
                <span className="text-xs text-tertiary">
                  {availability.health.active} of {availability.health.capacity} forks in use · forking takes about a minute
                </span>
              )}
            </div>
          )}
        </CardContent>
      </Card>
    );
  }

  const facts = state?.proposal ?? null;
  const schedule = state?.schedule ?? null;
  const balances = state?.balances ?? null;
  const checks = state ? computeChecks(proposal, state) : [];
  const collectivesBlock = BLOCK_TIME_SECONDS.COLLECTIVES;
  const perTick = facts ? facts.legs.reduce((sum, leg) => sum + BigInt(leg.dotIn), 0n) : 0n;

  return (
    <Card>
      <CardHeader className="pb-2">
        <div className="flex items-start justify-between gap-4">
          <div>
            <CardTitle className="flex items-center gap-2">
              <FlaskConical className="h-5 w-5" /> Dry run on a fork
            </CardTitle>
            <p className="text-xs text-tertiary mt-1 tabular-nums">
              {state?.session.forkBlocks
                ? `Forked at Collectives #${state.session.forkBlocks.collectives.toLocaleString()} · Asset Hub #${state.session.forkBlocks.assetHub.toLocaleString()}`
                : 'Forking…'}
              {!ended && minutesLeft !== null && ` · ends in ${minutesLeft} min`}
              {endpoints && ` · ${endpoints.base}`}
            </p>
          </div>
          {ended ? (
            <Button variant="outline" size="sm" onClick={start}>Start again</Button>
          ) : (
            <Button variant="ghost" size="sm" onClick={session.stop}>Stop</Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-4">
        {(working || session.progress) && !ended && (
          <p className="flex items-center gap-2 text-sm text-secondary">
            <Loader2 className="h-4 w-4 animate-spin" />
            {session.progress ?? (status === 'spawning' ? 'Forking Collectives and Asset Hub' : 'Working')}
          </p>
        )}
        {(session.error || state?.session.error) && (
          <Alert variant={ended ? 'error' : 'warning'}>
            <AlertDescription>
              {session.error ?? state?.session.error}
              {ended && state?.session.stderrTail.length ? (
                <pre className="mt-2 text-xs whitespace-pre-wrap text-tertiary">{state.session.stderrTail.join('\n')}</pre>
              ) : null}
            </AlertDescription>
          </Alert>
        )}

        {!ended && (
          <div className="flex flex-wrap gap-2">
            <Button size="sm" disabled={!ready || !schedule?.nextTickBlock} onClick={() => run({ kind: 'tick' })}>Next tick</Button>
            <Button size="sm" variant="outline" disabled={!ready || !schedule?.nextTickBlock} onClick={() => run({ kind: 'ticks', count: 5 })}>Run 5 ticks</Button>
            <Button size="sm" variant="outline" disabled={!ready || !schedule?.nextTickBlock} onClick={() => run({ kind: 'lastTick' })}>Jump to last tick</Button>
            <Button size="sm" variant="outline" disabled={!ready} onClick={() => run({ kind: 'shockPool', percent: -10 })}>Pool price −10%</Button>
            <Button size="sm" variant="outline" disabled={!ready} onClick={() => run({ kind: 'shockPool', percent: -60 })}>Pool price −60%</Button>
            <Button size="sm" variant="ghost" disabled={!ready} onClick={() => run({ kind: 'reset' })}>Reset</Button>
          </div>
        )}

        {checks.length > 0 && (
          <Section title="Checks">
            <ul className="space-y-2">
              {checks.map((check) => (
                <li key={check.label} className="flex items-start gap-2 text-sm">
                  <StatusIcon status={check.status} />
                  <div>
                    <p className={cn(check.status === 'fail' ? 'text-error' : 'text-primary')}>{check.label}</p>
                    {check.detail && <p className="text-xs text-tertiary">{check.detail}</p>}
                  </div>
                </li>
              ))}
            </ul>
          </Section>
        )}

        {schedule && facts && (
          <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
            <Section title="Schedule">
              <Row label="Ticks left" value={`${schedule.remaining.toLocaleString()} of ${schedule.totalRuns.toLocaleString()}`} />
              <Row label="Run on this fork" value={schedule.executed.toLocaleString()} />
              {schedule.skipped > 0 && <Row label="Skipped by the jump" value={schedule.skipped.toLocaleString()} />}
              <Row label="Tick interval on Polkadot" value={duration(facts.periodBlocks * collectivesBlock)} />
              <Row label="Time left on Polkadot" value={schedule.remaining > 0 ? duration(schedule.remaining * facts.periodBlocks * collectivesBlock) : 'Done'} />
              <p className="text-xs text-tertiary mt-2">
                Each tick is moved to the next fork block; times assume {collectivesBlock} s Collectives blocks.
              </p>
            </Section>

            {balances && (
              <Section title="Balances on Asset Hub">
                <Row label="Fellowship Treasury DOT" value={dot(balances.latest.ftDot)} delta={balanceDelta(balances.initial.ftDot, balances.latest.ftDot, dot)} />
                <Row label="Fellowship Treasury dotUSD" value={dotUsd(balances.latest.ftDotUsd)} delta={balanceDelta(balances.initial.ftDotUsd, balances.latest.ftDotUsd, dotUsd)} />
                <Row label="Fellowship Salary dotUSD" value={dotUsd(balances.latest.salaryDotUsd)} delta={balanceDelta(balances.initial.salaryDotUsd, balances.latest.salaryDotUsd, dotUsd)} />
                {origin === 'treasury' && (
                  <Row label="Main Treasury DOT" value={dot(balances.latest.mainTreasuryDot)} delta={balanceDelta(balances.initial.mainTreasuryDot, balances.latest.mainTreasuryDot, dot)} />
                )}
                <p className="text-xs text-tertiary mt-2">Changes since before the proposal was enacted.</p>
              </Section>
            )}

            {balances && (
              <Section title="DOT / dotUSD pool">
                <Row label="Price" value={`${spotPrice(balances.latest.poolDot, balances.latest.poolDotUsd).toFixed(4)} dotUSD`} />
                <Row label="DOT reserve" value={dot(balances.latest.poolDot)} />
                <Row label="dotUSD reserve" value={dotUsd(balances.latest.poolDotUsd)} />
                <Row
                  label="One tick vs DOT reserve"
                  value={`${((Number(perTick) / Number(BigInt(balances.latest.poolDot) || 1n)) * 100).toFixed(2)}%`}
                />
                {state?.ticks.at(-1) && (
                  <Row
                    label="Last tick moved the price"
                    value={`${(((Number(state.ticks.at(-1)!.priceAfter) - Number(state.ticks.at(-1)!.priceBefore)) / Number(state.ticks.at(-1)!.priceBefore)) * 100).toFixed(2)}%`}
                  />
                )}
                {state && state.poolShockPercent !== 0 && (
                  <p className="text-xs text-warning mt-2">Price moved {state.poolShockPercent}% by a simulated shock. Reset to undo.</p>
                )}
              </Section>
            )}
          </div>
        )}

        {state && state.ticks.length > 0 && (
          <Section title="Ticks">
            <TicksTable ticks={state.ticks} />
          </Section>
        )}

        {state && state.log.length > 0 && (
          <div>
            <button
              type="button"
              onClick={() => setLogOpen((open) => !open)}
              className="flex items-center gap-1 text-xs text-secondary hover:text-secondary-hover cursor-pointer transition-colors"
            >
              <ChevronDown className={cn('h-4 w-4 transition-transform', logOpen && 'rotate-180')} />
              Chain events ({state.log.length})
            </button>
            {logOpen && (
              <ul className="mt-2 space-y-1 text-xs font-mono max-h-72 overflow-y-auto bg-surface-nested rounded-nested p-3">
                {state.log.map((entry, index) => (
                  <li key={index} className="text-secondary break-all">
                    <span className="text-tertiary">
                      {entry.chain === 'assetHub' ? 'AH' : 'COL'} #{entry.block}
                    </span>{' '}
                    <span className="text-primary">{entry.section}.{entry.method}</span> {entry.summary}
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </CardContent>
    </Card>
  );
}
