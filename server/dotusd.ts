/**
 * Interactive dotUSD dry-run on a Collectives + Asset Hub fork.
 *
 *   inject     store the proposal preimage, schedule it with the proposal's
 *              origin, dispatch it, and locate the periodic swap-tick task
 *   tick       move the task to the next Collectives block, dispatch it, deliver
 *              the XCM to Asset Hub, and record what each swap leg did
 *   lastTick   make the next run the final one, run it, and confirm the task
 *              leaves the agenda
 *   shockPool  move the pool price by editing the pool's dotUSD balance
 *   reset      rewind both chains to just after injection
 *
 * Counting runs: pallet-scheduler stores `maybe_periodic = (period, n - 1)` for
 * n requested repetitions, and does one last run after the stored count reaches
 * zero (with `maybe_periodic` cleared). So the runs left, counting the next one,
 * are stored + 1 while the task is periodic, and 1 once it is not.
 */

import { Binary } from 'polkadot-api';
import { ACCOUNTS, PARACHAIN_IDS } from '../src/api/constants';
import type {
  BalancesSnapshot,
  ChainId,
  DispatchResult,
  DryRunState,
  LogEntry,
  ProposalFacts,
  ScheduleState,
  TickLegResult,
  TickRecord,
} from '../src/dry-run/protocol';
import {
  EventScanner,
  agendaKey,
  blockHash,
  encodeU32,
  headNumber,
  incompleteSinceKey,
  jsonSafe,
  newBlock,
  preimageEntry,
  rewindFork,
  setStorage,
  type ChainEvent,
  type Fork,
} from './fork';
import {
  DOTUSD_ID,
  dryRunSwapTick,
  poolPrice,
  quoteDotUsd,
  snapshotBalances,
  swapTickTaskAt,
  type SwapTickTask,
} from './dotusd-chain';

const LOG_LIMIT = 200;
/** Asset Hub blocks to wait for the tick's XCM to be processed. */
const MAX_DELIVERY_BLOCKS = 3;
/** How far past the head to look for an empty agenda block to move the task into. */
const MAX_RELOCATION_SEARCH = 10;

export class SimulationError extends Error {}

type SimulationState = Pick<
  DryRunState,
  'dispatch' | 'schedule' | 'scheduleTerminated' | 'ticks' | 'poolShockPercent' | 'log'
> & { initial: BalancesSnapshot | null; latest: BalancesSnapshot | null };

interface ResetPoint {
  hashes: Record<ChainId, string>;
  state: SimulationState;
}

/** Runs left on the task, counting the next one (see the module comment). */
function runsLeft(task: SwapTickTask): number {
  return task.remaining === null ? 1 : task.remaining + 1;
}

const LOGGED: Record<string, string[]> = {
  Scheduler: ['Dispatched', 'Scheduled', 'CallUnavailable', 'PeriodicFailed', 'PermanentlyOverweight'],
  PolkadotXcm: ['Sent'],
  XcmpQueue: ['XcmpMessageSent'],
  MessageQueue: ['Processed', 'ProcessingFailed'],
  AssetConversion: ['SwapExecuted'],
  Utility: ['BatchCompleted', 'BatchInterrupted', 'DispatchedAs', 'ItemFailed'],
  Balances: ['Transfer'],
};

function summarize(event: ChainEvent): string {
  const payload = event.payload as Record<string, unknown> | undefined;
  if (event.section === 'MessageQueue' && event.method === 'Processed') {
    return `success=${String(payload?.success)} from ${jsonSafe(payload?.origin)}`;
  }
  if (event.section === 'AssetConversion' && event.method === 'SwapExecuted') {
    return `to=${String(payload?.send_to)} in=${String(payload?.amount_in)} out=${String(payload?.amount_out)}`;
  }
  const text = jsonSafe(payload);
  return text.length > 200 ? `${text.slice(0, 200)}…` : text;
}

function dispatchedResult(event: ChainEvent | undefined): { success: boolean; detail: string } {
  if (!event) return { success: false, detail: 'No Scheduler.Dispatched event' };
  const result = (event.payload as { result: { success: boolean; value?: unknown } }).result;
  return { success: result.success, detail: result.success ? 'Ok' : `Error: ${jsonSafe(result.value)}` };
}

function isProcessedFrom(event: ChainEvent, paraId: number): boolean {
  if (event.section !== 'MessageQueue' || event.method !== 'Processed') return false;
  const origin = (event.payload as { origin?: { type: string; value?: unknown } }).origin;
  return origin?.type === 'Sibling' && origin.value === paraId;
}

/** Chopsticks JSON form of our agenda task, with a chosen `maybePeriodic`. */
function taskJson(task: SwapTickTask['task'], maybePeriodic: [number, number] | null) {
  const origin = task.origin as { type: string; value?: { type?: string } };
  if (origin.type !== 'FellowshipOrigins' || origin.value?.type !== 'Architects') {
    throw new SimulationError(`Unexpected task origin ${jsonSafe(task.origin)}`);
  }
  let call: unknown;
  if (task.call.type === 'Lookup') {
    call = { Lookup: { hash: task.call.value.hash.asHex(), len: task.call.value.len } };
  } else if (task.call.type === 'Inline') {
    call = { Inline: task.call.value.asHex() };
  } else {
    throw new SimulationError(`Unsupported task call kind ${task.call.type}`);
  }
  return {
    maybeId: task.maybe_id ? task.maybe_id.asHex() : null,
    priority: task.priority,
    call,
    maybePeriodic,
    origin: { FellowshipOrigins: 'Architects' },
  };
}

export class DotUsdSimulation {
  private readonly scanner: EventScanner;
  private state: SimulationState = {
    dispatch: [],
    schedule: null,
    scheduleTerminated: false,
    ticks: [],
    poolShockPercent: 0,
    log: [],
    initial: null,
    latest: null,
  };
  private poolAccount: string | null = null;
  private resetPoint: ResetPoint | null = null;
  private readonly fork: Fork;
  private readonly facts: ProposalFacts;
  private readonly callHex: string;
  private readonly progress: (text: string) => void;

  constructor(fork: Fork, facts: ProposalFacts, callHex: string, progress: (text: string) => void) {
    this.fork = fork;
    this.facts = facts;
    this.callHex = callHex;
    this.progress = progress;
    this.scanner = new EventScanner(fork);
  }

  /** The simulation's part of the session state. */
  snapshot(): Omit<DryRunState, 'session' | 'proposal'> {
    const { initial, latest, ...rest } = this.state;
    return { ...rest, balances: initial && latest ? { initial, latest } : null };
  }

  private log(events: ChainEvent[]) {
    for (const event of events) {
      if (!LOGGED[event.section]?.includes(event.method)) continue;
      const entry: LogEntry = {
        chain: event.chain,
        block: event.block,
        section: event.section,
        method: event.method,
        summary: summarize(event),
      };
      this.state.log.push(entry);
    }
    if (this.state.log.length > LOG_LIMIT) this.state.log.splice(0, this.state.log.length - LOG_LIMIT);
  }

  private async buildAndScan(chain: ChainId): Promise<ChainEvent[]> {
    const events = await this.scanner.buildAndScan(chain);
    this.log(events);
    return events;
  }

  private chains() {
    return { ahApi: this.fork.ahApi, collectivesApi: this.fork.collectivesApi };
  }

  private recordDispatch(result: DispatchResult) {
    this.state.dispatch.push(result);
    if (!result.success) {
      throw new SimulationError(`Proposal dispatch failed on ${result.chain} #${result.block}: ${result.detail}`);
    }
  }

  // -------------------------------------------------------------------------
  // inject
  // -------------------------------------------------------------------------

  async inject(): Promise<void> {
    await this.scanner.markHeads();
    this.state.initial = await snapshotBalances(this.chains());

    const collectivesEvents =
      this.facts.origin === 'treasury' ? await this.injectTreasury() : await this.injectFellowship();

    const scheduled = collectivesEvents.find(
      (event) => event.section === 'Scheduler' && event.method === 'Scheduled',
    );
    if (!scheduled) throw new SimulationError('The proposal did not schedule a task on Collectives.');
    const when = (scheduled.payload as { when: number }).when;
    const task = await swapTickTaskAt(this.chains(), when);
    if (!task) throw new SimulationError(`No swap-tick task found in the Collectives agenda at #${when}.`);

    this.state.schedule = {
      firstTickBlock: when,
      periodBlocks: task.periodBlocks ?? 0,
      totalRuns: runsLeft(task),
      remaining: runsLeft(task),
      executed: 0,
      skipped: 0,
      nextTickBlock: when,
    };

    // A dry run of the first tick reveals the pool's account, needed by shockPool.
    const preflight = await dryRunSwapTick(this.chains(), task.message);
    this.poolAccount = preflight.poolAccount;

    this.state.latest = await snapshotBalances(this.chains());
    this.resetPoint = {
      hashes: {
        assetHub: await blockHash(this.fork, 'assetHub'),
        collectives: await blockHash(this.fork, 'collectives'),
      },
      state: structuredClone(this.state),
    };
    await this.sealHeads();
  }

  /**
   * Build an empty block on both chains. Chopsticks' dev_setStorage mutates the
   * head block in place, so without this a later edit (moving the task, shocking
   * the pool) would also change the reset point's state.
   */
  private async sealHeads(): Promise<void> {
    await newBlock(this.fork, 'assetHub');
    await newBlock(this.fork, 'collectives');
    await this.scanner.markHeads();
  }

  private callBytes(): Uint8Array {
    return Binary.fromHex(this.callHex).asBytes();
  }

  private async injectFellowship(): Promise<ChainEvent[]> {
    this.progress('Scheduling the proposal on Collectives with the Fellowship Architects origin');
    const preimage = preimageEntry(this.callBytes());
    const at = (await headNumber(this.fork, 'collectives')) + 1;
    await setStorage(this.fork, 'collectives', [[preimage.key, preimage.value]]);
    await setStorage(this.fork, 'collectives', {
      scheduler: {
        agenda: [
          [
            [at],
            [
              {
                maybeId: null,
                priority: 0,
                call: { Lookup: { hash: preimage.hash, len: preimage.len } },
                maybePeriodic: null,
                origin: { FellowshipOrigins: 'Architects' },
              },
            ],
          ],
        ],
        incompleteSince: at,
      },
    });
    const events = await this.buildAndScan('collectives');
    const dispatched = events.find(
      (event) =>
        event.section === 'Scheduler' &&
        event.method === 'Dispatched' &&
        (event.payload as { task: [number, number] }).task[0] === at,
    );
    this.recordDispatch({ chain: 'collectives', block: at, ...dispatchedResult(dispatched) });
    return events;
  }

  private async injectTreasury(): Promise<ChainEvent[]> {
    this.progress('Scheduling the proposal on Asset Hub with the Root origin');
    const preimage = preimageEntry(this.callBytes());
    // Asset Hub's scheduler counts relay-chain block numbers.
    const at = Number(await this.fork.ahApi.query.ParachainSystem.LastRelayChainBlockNumber.getValue());
    await setStorage(this.fork, 'assetHub', [[preimage.key, preimage.value]]);
    await setStorage(this.fork, 'assetHub', {
      scheduler: {
        agenda: [
          [
            [at],
            [
              {
                maybeId: null,
                priority: 0,
                call: { Lookup: { hash: preimage.hash, len: preimage.len } },
                maybePeriodic: null,
                origin: { system: 'Root' },
              },
            ],
          ],
        ],
        incompleteSince: at,
      },
    });
    const ahEvents = await this.buildAndScan('assetHub');
    const ahBlock = await headNumber(this.fork, 'assetHub');
    const dispatched = dispatchedResult(
      ahEvents.find((event) => event.section === 'Scheduler' && event.method === 'Dispatched'),
    );
    const interrupted = ahEvents.find((event) => event.section === 'Utility' && event.method === 'BatchInterrupted');
    this.recordDispatch({
      chain: 'assetHub',
      block: ahBlock,
      success: dispatched.success && !interrupted,
      detail: interrupted ? `Batch interrupted: ${summarize(interrupted)}` : dispatched.detail,
    });

    this.progress('Delivering the Superuser Transact to Collectives');
    const collectivesEvents: ChainEvent[] = [];
    for (let attempt = 0; attempt < MAX_DELIVERY_BLOCKS; attempt++) {
      collectivesEvents.push(...(await this.buildAndScan('collectives')));
      const processed = collectivesEvents.find((event) =>
        isProcessedFrom(event, PARACHAIN_IDS.polkadot.ASSET_HUB),
      );
      if (processed) {
        const success = (processed.payload as { success: boolean }).success;
        this.recordDispatch({
          chain: 'collectives',
          block: processed.block,
          success,
          detail: success ? 'Processed' : 'Processing failed (a Transact did not succeed)',
        });
        return collectivesEvents;
      }
    }
    this.recordDispatch({
      chain: 'collectives',
      block: await headNumber(this.fork, 'collectives'),
      success: false,
      detail: `No message from Asset Hub processed within ${MAX_DELIVERY_BLOCKS} blocks`,
    });
    return collectivesEvents;
  }

  // -------------------------------------------------------------------------
  // tick
  // -------------------------------------------------------------------------

  private requireSchedule(): ScheduleState {
    const schedule = this.state.schedule;
    if (!schedule || schedule.nextTickBlock === null) {
      throw new SimulationError('The schedule has no runs left.');
    }
    return schedule;
  }

  private async currentTask(): Promise<SwapTickTask> {
    const schedule = this.requireSchedule();
    const task = await swapTickTaskAt(this.chains(), schedule.nextTickBlock!);
    if (!task) throw new SimulationError(`The swap-tick task is missing from #${schedule.nextTickBlock}.`);
    return task;
  }

  /**
   * Move the task into the first empty agenda block after the head (normally the
   * next block). Only a task that is alone in its block is moved, so no other
   * scheduled call is disturbed.
   */
  private async relocate(task: SwapTickTask, maybePeriodic: [number, number] | null): Promise<number> {
    if (task.tasksInBlock !== 1) {
      throw new SimulationError(
        `The swap-tick task shares agenda block #${task.block} with ${task.tasksInBlock - 1} other task(s); refusing to move it.`,
      );
    }
    const head = await headNumber(this.fork, 'collectives');
    let target = head + 1;
    while (target !== task.block) {
      const agenda = await this.fork.collectivesApi.query.Scheduler.Agenda.getValue(target);
      if (agenda.every((entry) => entry === undefined)) break;
      if (target - head >= MAX_RELOCATION_SEARCH) {
        throw new SimulationError(`No empty agenda block within ${MAX_RELOCATION_SEARCH} blocks of the head.`);
      }
      target++;
    }
    if (target !== task.block) {
      await setStorage(this.fork, 'collectives', [[agendaKey(task.block), null]]);
    }
    await setStorage(this.fork, 'collectives', {
      scheduler: { agenda: [[[target], [taskJson(task.task, maybePeriodic)]]] },
    });
    await setStorage(this.fork, 'collectives', [[incompleteSinceKey(), encodeU32(target)]]);
    return target;
  }

  async tick(options: { final?: boolean } = {}): Promise<TickRecord> {
    const schedule = this.requireSchedule();
    const task = await this.currentTask();
    const legs = this.facts.legs;

    this.progress(`Tick ${schedule.executed + 1}: preflight and quotes`);
    const before = await snapshotBalances(this.chains());
    const preflight = await dryRunSwapTick(this.chains(), task.message);
    this.poolAccount ??= preflight.poolAccount;
    const quotes = await Promise.all(legs.map((leg) => quoteDotUsd(this.chains(), BigInt(leg.dotIn))));

    const periodic = task.task.maybe_periodic ? ([...task.task.maybe_periodic] as [number, number]) : null;
    const target = await this.relocate(task, options.final ? null : periodic);
    const runsBefore = options.final ? 1 : runsLeft(task);

    this.progress(`Tick ${schedule.executed + 1}: dispatching on Collectives #${target}`);
    const collectivesEvents: ChainEvent[] = [];
    while ((await headNumber(this.fork, 'collectives')) < target) {
      collectivesEvents.push(...(await this.buildAndScan('collectives')));
    }
    const dispatched = dispatchedResult(
      collectivesEvents.find(
        (event) =>
          event.section === 'Scheduler' &&
          event.method === 'Dispatched' &&
          (event.payload as { task: [number, number] }).task[0] === target,
      ),
    );

    this.progress(`Tick ${schedule.executed + 1}: delivering the XCM to Asset Hub`);
    const ahEvents: ChainEvent[] = [];
    let processed: ChainEvent | undefined;
    if (dispatched.success) {
      for (let attempt = 0; attempt < MAX_DELIVERY_BLOCKS && !processed; attempt++) {
        ahEvents.push(...(await this.buildAndScan('assetHub')));
        processed = ahEvents.find((event) => isProcessedFrom(event, PARACHAIN_IDS.polkadot.COLLECTIVES));
      }
    }

    const swaps = ahEvents
      .filter((event) => event.section === 'AssetConversion' && event.method === 'SwapExecuted')
      .map((event) => event.payload as { who: string; send_to: string; amount_in: bigint; amount_out: bigint })
      .filter((swap) => swap.who === ACCOUNTS.FELLOWSHIP_TREASURY);
    const legResults: TickLegResult[] = legs.map((leg, index) => {
      const swapIndex = swaps.findIndex(
        (swap) => swap.send_to === leg.sendTo && swap.amount_in.toString() === leg.dotIn,
      );
      const swap = swapIndex >= 0 ? swaps.splice(swapIndex, 1)[0] : undefined;
      return { ...leg, quotedOut: quotes[index]?.toString() ?? null, out: swap ? swap.amount_out.toString() : null };
    });

    const processedOk = processed !== undefined && (processed.payload as { success: boolean }).success;
    const quoteBelowFloor = legs.some(
      (leg, index) => quotes[index] !== null && quotes[index]! < BigInt(leg.minOut),
    );
    let outcome: TickRecord['outcome'];
    let detail: string;
    if (processedOk && legResults.every((leg) => leg.out !== null)) {
      outcome = 'swapped';
      detail = 'All legs swapped';
    } else if (!dispatched.success) {
      outcome = 'xcm-failed';
      detail = `Collectives dispatch failed: ${dispatched.detail}`;
    } else if (!processed) {
      outcome = 'xcm-failed';
      detail = `Asset Hub did not process the message within ${MAX_DELIVERY_BLOCKS} blocks`;
    } else if (quoteBelowFloor) {
      outcome = 'floor-failed';
      detail = 'A leg quoted below its minimum output; the batch reverted';
    } else {
      outcome = 'xcm-failed';
      detail = `Message processed with success=${String(processedOk)}; preflight: ${preflight.detail}`;
    }

    // Where the scheduler put the task next, if anywhere.
    const next =
      runsBefore > 1 && periodic ? await swapTickTaskAt(this.chains(), target + periodic[0]) : null;
    const leftAgenda = (await swapTickTaskAt(this.chains(), target)) === null;
    const after = await snapshotBalances(this.chains());

    const record: TickRecord = {
      index: schedule.executed + 1,
      collectivesBlock: target,
      assetHubBlock: processed?.block ?? null,
      preflight: { ok: preflight.ok, detail: preflight.detail },
      outcome,
      detail,
      legs: legResults,
      priceBefore: poolPrice(before),
      priceAfter: poolPrice(after),
      remainingAfter: next ? runsLeft(next) : 0,
      poolShockPercent: this.state.poolShockPercent,
    };

    this.state.ticks.push(record);
    this.state.schedule = {
      ...schedule,
      executed: schedule.executed + 1,
      skipped: schedule.skipped + (options.final ? runsLeft(task) - 1 : 0),
      remaining: record.remainingAfter,
      nextTickBlock: next?.block ?? null,
    };
    this.state.scheduleTerminated = next === null && leftAgenda;
    this.state.latest = after;
    return record;
  }

  /** Make the next run the last one and run it. */
  async lastTick(): Promise<TickRecord> {
    return this.tick({ final: true });
  }

  // -------------------------------------------------------------------------
  // shockPool / reset
  // -------------------------------------------------------------------------

  /** Move the pool's DOT price by `percent` (e.g. -60) by scaling its dotUSD reserve. */
  async shockPool(percent: number): Promise<void> {
    if (!Number.isInteger(percent) || percent <= -100 || percent > 100 || percent === 0) {
      throw new SimulationError('Shock must be a non-zero whole percent between -99 and 100.');
    }
    if (!this.poolAccount) throw new SimulationError('The pool account is unknown (the preflight did not swap).');
    const account = await this.fork.ahApi.query.Assets.Account.getValue(DOTUSD_ID, this.poolAccount);
    if (!account) throw new SimulationError('The pool holds no dotUSD.');
    const balance = (account.balance * BigInt(100 + percent)) / 100n;
    const reason = account.reason as { type: string; value?: unknown };
    if (reason.value !== undefined) {
      throw new SimulationError(`Unsupported pool account reason ${reason.type}; cannot rewrite it.`);
    }
    await setStorage(this.fork, 'assetHub', {
      assets: {
        account: [
          [
            [DOTUSD_ID, this.poolAccount],
            {
              balance: balance.toString(),
              status: account.status.type,
              reason: reason.type,
              extra: null,
            },
          ],
        ],
      },
    });
    const factor = (1 + this.state.poolShockPercent / 100) * (1 + percent / 100);
    this.state.poolShockPercent = Math.round((factor - 1) * 10_000) / 100;
    this.state.latest = await snapshotBalances(this.chains());
  }

  async reset(): Promise<void> {
    if (!this.resetPoint) throw new SimulationError('Nothing to reset to yet.');
    await rewindFork(this.fork, this.resetPoint.hashes);
    this.state = structuredClone(this.resetPoint.state);
    await this.sealHeads();
    this.state.latest = await snapshotBalances(this.chains());
  }
}
