/**
 * Ongoing Fellowship DCA status.
 * Surfaces live DOT→HOLLAR schedules on Hydration owned by the Fellowship Treasury
 * sovereign, and the periodic tasks on Collectives: HOLLAR cash-out returns and
 * dotUSD swap ticks on Asset Hub.
 */

import { Card, CardContent } from './ui/card';
import {
  useFellowshipDcaStatus,
  type HydrationDcaStatus,
  type CollectivesScheduleStatus,
  type CollectivesScheduledTask,
} from '../api/dca-status';
import { BLOCK_TIME_SECONDS, DECIMALS, formatShort, type SchedulingChain } from '../api/constants';

const formatDot = (amount: bigint) => formatShort(amount, DECIMALS.DOT);
const formatHollar = (amount: bigint) => formatShort(amount, DECIMALS.HOLLAR);

/** Human "~N min / hr / days" from a block delta, using `chain`'s block time. */
function formatBlockDelta(blocks: number, chain: SchedulingChain): string {
  const seconds = blocks * BLOCK_TIME_SECONDS[chain];
  if (seconds < 3600) return `~${Math.max(1, Math.round(seconds / 60))} min`;
  if (seconds < 86_400) return `~${(seconds / 3600).toFixed(1)} hr`;
  return `~${(seconds / 86_400).toFixed(1)} days`;
}

export function DcaStatus({ bare = false }: { bare?: boolean }) {
  const { hydration, collectives, loading, error } = useFellowshipDcaStatus('polkadot');

  const active =
    (hydration?.schedules.length ?? 0) > 0 || (collectives?.tasks.length ?? 0) > 0;
  const dcaIds = hydration?.schedules.map((s) => s.id) ?? [];

  const body = (
    <>
      <div className="flex items-baseline justify-between mb-4">
        <h2 className="text-base font-semibold text-primary">Active Fellowship DCA</h2>
        {error ? (
          <span className="text-xs text-tertiary">Status unavailable</span>
        ) : !loading ? (
          <span className="text-xs text-tertiary">
            {active ? 'Ongoing DCA detected' : 'No ongoing DCA'}
            {dcaIds.length > 0 && (
              <span className="ml-1.5 text-secondary font-medium tabular-nums">
                {dcaIds.map((id) => `#${id}`).join(', ')}
              </span>
            )}
          </span>
        ) : null}
      </div>
      <div className="grid grid-cols-1 md:grid-cols-2 gap-4">
        <HydrationColumn status={hydration} loading={loading} />
        <CollectivesColumn
          status={collectives}
          hollarAccumulated={hydration?.hollarAccumulated ?? null}
          loading={loading}
        />
      </div>
    </>
  );

  if (bare) return body;

  return (
    <Card>
      <CardContent className="pt-6">{body}</CardContent>
    </Card>
  );
}

function ColumnShell({ title, children }: { title: string; children: React.ReactNode }) {
  return (
    <div className="bg-surface-nested rounded-nested p-4">
      <p className="text-xs text-tertiary uppercase tracking-wide mb-3">{title}</p>
      <div className="space-y-2">{children}</div>
    </div>
  );
}

function Skeleton() {
  return <span className="inline-block h-4 w-32 bg-surface-container rounded animate-pulse" />;
}

function HydrationColumn({
  status,
  loading,
}: {
  status: HydrationDcaStatus | null;
  loading: boolean;
}) {
  return (
    <ColumnShell title="Hydration — DCA trades">
      {loading && !status ? (
        <Skeleton />
      ) : !status || status.schedules.length === 0 ? (
        <span className="text-sm text-secondary">No active DCA on Hydration</span>
      ) : (
        <>
          <p className="text-sm text-secondary tabular-nums">
            <span className="text-primary font-medium">{formatDot(status.dotRemaining)} DOT</span>{' '}
            left to convert
          </p>
          {status.schedules.map((s) => {
            const blocksAway =
              s.nextExecutionBlock != null ? s.nextExecutionBlock - status.currentBlock : null;
            return (
              <div key={s.id} className="text-sm text-secondary space-y-0.5">
                <p className="text-primary font-medium tabular-nums">
                  {formatDot(s.amountPerTrade)} DOT → HOLLAR
                  <span className="text-tertiary font-normal">
                    {' '}every {formatBlockDelta(s.period, 'HYDRATION')}
                  </span>
                </p>
                {blocksAway != null && blocksAway > 0 && (
                  <p className="text-tertiary tabular-nums">
                    next in {formatBlockDelta(blocksAway, 'HYDRATION')}
                  </p>
                )}
              </div>
            );
          })}
        </>
      )}
    </ColumnShell>
  );
}

/** Total future runs across tasks: a periodic task is one agenda entry but `remaining` runs. */
function countRuns(tasks: CollectivesScheduledTask[]): number {
  return tasks.reduce((n, task) => n + (task.remaining ?? 1), 0);
}

function NextRun({ task, currentBlock }: { task: CollectivesScheduledTask; currentBlock: number }) {
  const blocksAway = task.block - currentBlock;
  return (
    <p className="text-tertiary tabular-nums">
      next at block {task.block.toLocaleString()}
      {blocksAway > 0 ? ` (${formatBlockDelta(blocksAway, 'COLLECTIVES')})` : ''}
      {task.periodBlocks != null ? ` · every ${formatBlockDelta(task.periodBlocks, 'COLLECTIVES')}` : ''}
    </p>
  );
}

function CollectivesColumn({
  status,
  hollarAccumulated,
  loading,
}: {
  status: CollectivesScheduleStatus | null;
  hollarAccumulated: bigint | null;
  loading: boolean;
}) {
  const returns = status?.returns ?? [];
  const swaps = status?.swaps ?? [];
  const swapRuns = countRuns(swaps);
  const returnRuns = countRuns(returns);

  return (
    <ColumnShell title="Collectives — scheduled tasks">
      {loading && !status ? (
        <Skeleton />
      ) : (
        <div className="text-sm text-secondary space-y-3">
          <div className="space-y-0.5">
            {hollarAccumulated != null && (
              <p className="tabular-nums">
                <span className="text-primary font-medium">
                  {formatHollar(hollarAccumulated)} HOLLAR
                </span>{' '}
                accumulated · cashed out next return
              </p>
            )}
            {returns.length === 0 ? (
              <p className="text-secondary">No scheduled returns</p>
            ) : (
              <>
                <p className="text-primary font-medium">
                  {returnRuns} scheduled cash-out{returnRuns === 1 ? '' : 's'}
                </p>
                <NextRun task={returns[0]} currentBlock={status!.currentBlock} />
              </>
            )}
          </div>

          <div className="space-y-0.5">
            {swaps.length === 0 ? (
              <p className="text-secondary">No scheduled Asset Hub swaps</p>
            ) : (
              <>
                <p className="text-primary font-medium tabular-nums">
                  {formatDot(swaps[0].swap!.dotPerTick)} DOT → {swaps[0].swap!.asset ?? 'stable'}
                  <span className="text-tertiary font-normal"> on Asset Hub</span>
                </p>
                <p className="text-tertiary">
                  {swapRuns} swap{swapRuns === 1 ? '' : 's'} left · proceeds show in the balances above
                </p>
                <NextRun task={swaps[0]} currentBlock={status!.currentBlock} />
              </>
            )}
          </div>
        </div>
      )}
    </ColumnShell>
  );
}
