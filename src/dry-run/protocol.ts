/**
 * Dry-run protocol shared by the wizard UI and the dry-run server (server/).
 *
 * Types only: this module must import nothing node- or Vite-specific so both
 * sides can use it. Amounts travel as decimal strings (bigint-safe JSON).
 *
 * The server sends a full `DryRunState` snapshot after every step; the UI renders
 * the latest one. The state holds facts only (what the fork did); comparing them
 * with the wizard's form inputs is the UI's job.
 */

import type { ProposalOrigin } from '../api/constants';

export type ChainId = 'assetHub' | 'collectives';

/** Default dev port of the dry-run server. */
export const DRY_RUN_DEFAULT_PORT = 8210;

/** Largest call the server accepts, in bytes. */
export const DRY_RUN_MAX_CALL_BYTES = 8 * 1024;

/** Most ticks a single `ticks` command may run. */
export const DRY_RUN_MAX_TICKS_PER_COMMAND = 10;

export type DryRunCommand =
  | { kind: 'tick' }
  | { kind: 'ticks'; count: number }
  | { kind: 'lastTick' }
  | { kind: 'shockPool'; percent: number }
  | { kind: 'reset' };

export type ClientMessage =
  | { type: 'start'; callHex: string; origin: ProposalOrigin }
  | { type: 'command'; command: DryRunCommand }
  | { type: 'stop' };

export type SessionStatus = 'spawning' | 'injecting' | 'ready' | 'busy' | 'ended' | 'error';

/** One swap leg of a tick, as encoded in the proposal. */
export interface SwapLegFacts {
  sendTo: string;
  dotIn: string;
  minOut: string;
}

/** What the proposal call contains, decoded by the server before forking. */
export interface ProposalFacts {
  origin: ProposalOrigin;
  callBytes: number;
  /** Scheduler.schedule_after on Collectives. */
  afterBlocks: number;
  periodBlocks: number;
  repetitions: number;
  legs: SwapLegFacts[];
  /** Treasury origin only: DOT moved from the main Treasury to the FT account. */
  treasuryTransfer: { to: string; amount: string } | null;
}

export interface BalancesSnapshot {
  ftDot: string;
  ftDotUsd: string;
  salaryDotUsd: string;
  mainTreasuryDot: string;
  poolDot: string;
  poolDotUsd: string;
}

export interface DispatchResult {
  chain: ChainId;
  block: number;
  success: boolean;
  detail: string;
}

export interface ScheduleState {
  /** Fork block the periodic task was first scheduled for. */
  firstTickBlock: number;
  periodBlocks: number;
  /** Runs the scheduler held right after the proposal was enacted. */
  totalRuns: number;
  /** Runs left, including the next one; 0 once the task is gone. */
  remaining: number;
  executed: number;
  /** Runs bypassed by `lastTick` (never executed on the fork). */
  skipped: number;
  /** Fork block the task currently sits at; null once it is gone. */
  nextTickBlock: number | null;
}

export type TickOutcome = 'swapped' | 'floor-failed' | 'xcm-failed';

export interface TickLegResult extends SwapLegFacts {
  /** Pool quote for this leg alone just before the tick. */
  quotedOut: string | null;
  /** dotUSD actually received; null when the swap did not happen. */
  out: string | null;
}

export interface TickRecord {
  index: number;
  collectivesBlock: number;
  assetHubBlock: number | null;
  preflight: { ok: boolean; detail: string };
  outcome: TickOutcome;
  detail: string;
  legs: TickLegResult[];
  /** dotUSD per DOT, as a decimal string with 6 fractional digits. */
  priceBefore: string;
  priceAfter: string;
  /** Remaining runs after this tick. */
  remainingAfter: number;
  /** Pool shock (percent) in effect when the tick ran; 0 = real pool state. */
  poolShockPercent: number;
}

export interface LogEntry {
  chain: ChainId;
  block: number;
  section: string;
  method: string;
  summary: string;
}

export interface DryRunState {
  session: {
    status: SessionStatus;
    startedAt: number;
    expiresAt: number;
    forkBlocks: Record<ChainId, number> | null;
    headBlocks: Record<ChainId, number> | null;
    error: string | null;
    stderrTail: string[];
  };
  proposal: ProposalFacts | null;
  dispatch: DispatchResult[];
  schedule: ScheduleState | null;
  /** True once the last run happened and the task left the agenda. */
  scheduleTerminated: boolean;
  balances: { initial: BalancesSnapshot; latest: BalancesSnapshot } | null;
  ticks: TickRecord[];
  /** Percent the pool price was moved by `shockPool` since the last reset (0 = untouched). */
  poolShockPercent: number;
  log: LogEntry[];
}

export type ServerMessage =
  | { type: 'hello'; capacity: number; active: number }
  | { type: 'state'; state: DryRunState }
  | { type: 'progress'; text: string }
  | { type: 'error'; message: string };

export interface HealthResponse {
  capacity: number;
  active: number;
}
