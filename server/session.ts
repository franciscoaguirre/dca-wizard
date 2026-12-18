/**
 * One dry-run session: a chopsticks fork owned by one WebSocket client.
 *
 *   spawning → injecting → ready ⇄ busy → ended
 *                    any step can → error (then ended)
 *
 * Commands run one at a time. The session ends on `stop`, socket close, idle
 * timeout, max lifetime, or chopsticks dying; ending always kills the child.
 */

import type { ProposalOrigin } from '../src/api/constants';
import {
  DRY_RUN_MAX_TICKS_PER_COMMAND,
  type DryRunCommand,
  type DryRunState,
  type ProposalFacts,
  type ServerMessage,
  type SessionStatus,
} from '../src/dry-run/protocol';
import { CallRejected, decodeProposal } from './call-decoder';
import { spawnChopsticks, type ChopsticksHandle } from './chopsticks';
import { config } from './config';
import { DotUsdSimulation, SimulationError } from './dotusd';
import { connectFork, headNumber, type Fork } from './fork';

const CONNECT_TIMEOUT_MS = 60_000;

type Emit = (message: ServerMessage) => void;

function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`${what} timed out after ${ms / 1000}s`)), ms);
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

export class Session {
  private status: SessionStatus = 'spawning';
  private readonly startedAt = Date.now();
  private readonly expiresAt = this.startedAt + config.sessionMaxMs;
  private facts: ProposalFacts | null = null;
  private handle: ChopsticksHandle | null = null;
  private fork: Fork | null = null;
  private simulation: DotUsdSimulation | null = null;
  private forkBlocks: DryRunState['session']['forkBlocks'] = null;
  private headBlocks: DryRunState['session']['headBlocks'] = null;
  private error: string | null = null;
  private ended = false;
  private idleTimer: NodeJS.Timeout | null = null;
  private readonly maxTimer: NodeJS.Timeout;
  private readonly emit: Emit;
  private readonly onEnded: () => void;

  constructor(emit: Emit, onEnded: () => void) {
    this.emit = emit;
    this.onEnded = onEnded;
    this.maxTimer = setTimeout(
      () => void this.end(`Session reached its ${config.sessionMaxMs / 60_000}-minute limit.`),
      config.sessionMaxMs,
    );
    this.touch();
  }

  get isEnded(): boolean {
    return this.ended;
  }

  private touch() {
    if (this.idleTimer) clearTimeout(this.idleTimer);
    this.idleTimer = setTimeout(
      () => void this.end(`Session idle for ${config.sessionIdleMs / 60_000} minutes.`),
      config.sessionIdleMs,
    );
  }

  private state(): DryRunState {
    const simulation = this.simulation?.snapshot();
    return {
      session: {
        status: this.status,
        startedAt: this.startedAt,
        expiresAt: this.expiresAt,
        forkBlocks: this.forkBlocks,
        headBlocks: this.headBlocks,
        error: this.error,
        stderrTail: this.handle?.stderrTail().slice(-10) ?? [],
      },
      proposal: this.facts,
      dispatch: simulation?.dispatch ?? [],
      schedule: simulation?.schedule ?? null,
      scheduleTerminated: simulation?.scheduleTerminated ?? false,
      balances: simulation?.balances ?? null,
      ticks: simulation?.ticks ?? [],
      poolShockPercent: simulation?.poolShockPercent ?? 0,
      log: simulation?.log ?? [],
    };
  }

  private async refreshHeads() {
    if (!this.fork) return;
    this.headBlocks = {
      assetHub: await headNumber(this.fork, 'assetHub'),
      collectives: await headNumber(this.fork, 'collectives'),
    };
  }

  private publish() {
    this.emit({ type: 'state', state: this.state() });
  }

  private progress = (text: string) => this.emit({ type: 'progress', text });

  async start(callHex: string, origin: ProposalOrigin): Promise<void> {
    try {
      this.facts = decodeProposal(callHex, origin);
      this.publish();

      this.progress('Forking Collectives and Asset Hub');
      this.handle = await spawnChopsticks(() => {});
      if (this.ended) return void (await this.handle.kill());
      this.handle.onUnexpectedExit((code) => {
        // Tear the clients down first: a dead endpoint makes PAPI reconnect in a tight loop.
        this.fork?.destroy();
        this.fork = null;
        void this.fail(`Chopsticks exited unexpectedly (code ${code}).`);
      });

      this.fork = connectFork(this.handle.ports);
      await withTimeout(this.refreshHeads(), CONNECT_TIMEOUT_MS, 'Connecting to the fork');
      this.forkBlocks = this.headBlocks;

      this.status = 'injecting';
      this.publish();
      this.simulation = new DotUsdSimulation(this.fork, this.facts, callHex, this.progress);
      await this.simulation.inject();
      await this.refreshHeads();

      this.status = 'ready';
      this.publish();
    } catch (error) {
      const message =
        error instanceof CallRejected || error instanceof SimulationError
          ? error.message
          : `Dry run failed to start: ${(error as Error).message}`;
      await this.fail(message);
    }
  }

  async command(command: DryRunCommand): Promise<void> {
    if (this.status !== 'ready' || !this.simulation) {
      this.emit({ type: 'error', message: `Cannot run a command while the session is ${this.status}.` });
      return;
    }
    this.touch();
    this.status = 'busy';
    this.error = null;
    this.publish();
    try {
      switch (command.kind) {
        case 'tick':
          await this.simulation.tick();
          break;
        case 'ticks': {
          const count = Math.min(Math.max(1, Math.floor(command.count)), DRY_RUN_MAX_TICKS_PER_COMMAND);
          for (let i = 0; i < count && !this.ended; i++) {
            await this.simulation.tick();
            await this.refreshHeads();
            this.status = 'busy';
            this.publish();
            if (this.state().schedule?.nextTickBlock === null) break;
          }
          break;
        }
        case 'lastTick':
          await this.simulation.lastTick();
          break;
        case 'shockPool':
          await this.simulation.shockPool(command.percent);
          break;
        case 'reset':
          await this.simulation.reset();
          break;
        default:
          throw new SimulationError(`Unknown command ${JSON.stringify(command)}`);
      }
      await this.refreshHeads();
    } catch (error) {
      if (this.ended) return;
      // A failed command leaves the fork usable; report it and stay ready.
      this.error = (error as Error).message;
      this.emit({ type: 'error', message: this.error });
    }
    if (this.ended) return;
    this.status = 'ready';
    this.touch();
    this.publish();
  }

  private async fail(message: string) {
    if (this.ended) return;
    this.error = message;
    this.status = 'error';
    this.emit({ type: 'error', message });
    this.publish();
    await this.end(null);
  }

  /** End the session and kill the fork. Safe to call more than once. */
  async end(reason: string | null): Promise<void> {
    if (this.ended) return;
    this.ended = true;
    clearTimeout(this.maxTimer);
    if (this.idleTimer) clearTimeout(this.idleTimer);
    if (reason) this.error = reason;
    if (this.status !== 'error') this.status = 'ended';
    this.fork?.destroy();
    this.fork = null;
    try {
      await this.handle?.kill();
    } finally {
      this.publish();
      this.onEnded();
    }
  }
}
