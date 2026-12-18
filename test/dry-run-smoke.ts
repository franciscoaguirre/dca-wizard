#!/usr/bin/env npx tsx
/**
 * Headless end-to-end check of the dry-run server (server/).
 *
 * Starts its own server (MAX_SESSIONS=1, random port), then over the WebSocket
 * protocol: refuses a garbage call, starts a session, refuses a second one while
 * busy, runs a tick, shocks the pool below the floor and runs a failing tick,
 * resets, runs the final tick, and checks that closing the socket kills the fork.
 *
 * Usage:
 *   npx tsx test/dry-run-smoke.ts                          # fellowship fixture
 *   npx tsx test/dry-run-smoke.ts --origin treasury        # treasury fixture
 *   npx tsx test/dry-run-smoke.ts --origin fellowship --call 0x...
 */

import { spawn, execSync } from 'node:child_process';
import { createServer } from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';
import type {
  ClientMessage,
  DryRunCommand,
  DryRunState,
  ServerMessage,
} from '../src/dry-run/protocol';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

/**
 * Wizard dotUSD proposals (465,000 DOT over 720 ticks, 25% Treasury / 75% Salary).
 * fellowship: 600-block ticks, as generated before the Collectives block-time fix.
 * treasury:   300-block ticks, generated after it.
 */
const FIXTURES = {
  fellowship:
    '0x2c04580200000158020000d0020000801f0005010100a10f05102e010200a50f04412f0000060100750228020837030801000002043205057bd581aaec770100000000000000000000cf3ac902000000000000000000000000f2ff382d72029597035b13d87942b7161b381e971e191ed6f2cb46b14c3a25b00137030801000002043205057b8085ffc567040000000000000000000092f1580800000000000000000000000081bd2c1d40052682633fb3e67eff151b535284d1d1a9633613af14006656f42b012000',
  treasury:
    '0x280208280300016d6f646c70792f747273727900000000000000000000000000000000000000000a0300f2ff382d72029597035b13d87942b7161b381e971e191ed6f2cb46b14c3a25b00f006acfb92685101f0005010100a50f05082f0000060200350328033e032c042c010000012c010000d0020000801f0005010100a10f05102e010200a50f04412f0000060100750228020837030801000002043205057bd581aaec770100000000000000000000cf3ac902000000000000000000000000f2ff382d72029597035b13d87942b7161b381e971e191ed6f2cb46b14c3a25b00137030801000002043205057b8085ffc567040000000000000000000092f1580800000000000000000000000081bd2c1d40052682633fb3e67eff151b535284d1d1a9633613af14006656f42b012000',
} as const;

type Origin = keyof typeof FIXTURES;

function parseArgs(): { origin: Origin; callHex: string } {
  const args = process.argv.slice(2);
  let origin: Origin = 'fellowship';
  let callHex: string | null = null;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === '--origin') origin = args[++i] as Origin;
    else if (args[i] === '--call') callHex = args[++i];
  }
  if (!(origin in FIXTURES)) throw new Error(`Unknown origin ${origin}`);
  return { origin, callHex: callHex ?? FIXTURES[origin] };
}

let failures = 0;
function check(condition: boolean, label: string, detail = '') {
  console.log(`  ${condition ? '✓' : '✗'} ${label}${detail ? ` — ${detail}` : ''}`);
  if (!condition) failures++;
}

function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = createServer();
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      server.close(() => resolve(typeof address === 'object' && address ? address.port : 0));
    });
  });
}

/** A protocol client that keeps the latest state and lets the test await conditions. */
class Client {
  readonly socket: WebSocket;
  state: DryRunState | null = null;
  errors: string[] = [];
  private waiters: Array<() => void> = [];

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.socket.on('message', (raw) => {
      const message = JSON.parse(raw.toString()) as ServerMessage;
      if (message.type === 'state') this.state = message.state;
      else if (message.type === 'error') this.errors.push(message.message);
      else if (message.type === 'progress') console.log(`    · ${message.text}`);
      for (const waiter of this.waiters) waiter();
    });
  }

  opened(): Promise<void> {
    return new Promise((resolve, reject) => {
      this.socket.once('open', () => resolve());
      this.socket.once('error', reject);
    });
  }

  send(message: ClientMessage) {
    this.socket.send(JSON.stringify(message));
  }

  /** Resolve once `predicate` holds, re-checked on every message. */
  until(predicate: () => boolean, timeoutMs: number, what: string): Promise<void> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timed out waiting for ${what}`)), timeoutMs);
      const test = () => {
        if (!predicate()) return;
        clearTimeout(timer);
        this.waiters = this.waiters.filter((waiter) => waiter !== test);
        resolve();
      };
      this.waiters.push(test);
      test();
    });
  }

  /** Send a command and wait until the session is ready again. */
  async command(command: DryRunCommand, timeoutMs = 300_000): Promise<string[]> {
    const errorsBefore = this.errors.length;
    let sawBusy = false;
    this.send({ type: 'command', command });
    await this.until(
      () => {
        if (this.state?.session.status === 'busy') sawBusy = true;
        return (sawBusy && this.state?.session.status === 'ready') || this.state?.session.status === 'error';
      },
      timeoutMs,
      `command ${command.kind}`,
    );
    const errors = this.errors.slice(errorsBefore);
    for (const error of errors) console.log(`    ! server: ${error}`);
    return errors;
  }
}

function chopsticksChildren(): string[] {
  try {
    return execSync('pgrep -f "[d]ca-dry-run-"', { encoding: 'utf8' }).trim().split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

async function main() {
  const { origin, callHex } = parseArgs();
  const port = await freePort();
  const url = `ws://127.0.0.1:${port}/dry-run`;
  console.log(`Starting dry-run server on :${port} (origin ${origin})`);
  const server = spawn(path.join(REPO_ROOT, 'node_modules/.bin/tsx'), ['server/index.ts'], {
    cwd: REPO_ROOT,
    env: { ...process.env, PORT: String(port), MAX_SESSIONS: '1' },
    stdio: ['ignore', 'inherit', 'inherit'],
  });
  const stopServer = () => server.kill('SIGTERM');
  process.on('exit', stopServer);
  await new Promise((resolve) => setTimeout(resolve, 4_000));

  try {
    console.log('\n[1] Garbage call is refused before forking');
    const garbage = new Client(url);
    await garbage.opened();
    garbage.send({ type: 'start', callHex: '0x1234', origin });
    await garbage.until(() => garbage.errors.length > 0, 30_000, 'garbage rejection');
    check(/does not decode/.test(garbage.errors[0]), 'rejected', garbage.errors[0]);
    garbage.socket.close();
    await new Promise((resolve) => setTimeout(resolve, 500));

    console.log('\n[2] Session start: fork, inject, dispatch');
    const client = new Client(url);
    await client.opened();
    client.send({ type: 'start', callHex, origin });
    await client.until(() => client.state?.proposal != null, 30_000, 'decoded proposal');
    const facts = client.state!.proposal!;
    console.log(`    proposal: after ${facts.afterBlocks}, every ${facts.periodBlocks} × ${facts.repetitions}, ${facts.legs.length} legs`);

    const busy = new Client(url);
    await busy.opened();
    busy.send({ type: 'start', callHex, origin });
    await busy.until(() => busy.errors.length > 0, 30_000, 'busy rejection');
    check(/busy/.test(busy.errors[0]), 'second session refused while busy', busy.errors[0]);
    busy.socket.close();

    await client.until(
      () => client.state?.session.status === 'ready' || client.state?.session.status === 'error',
      600_000,
      'session ready',
    );
    const ready = client.state!;
    check(ready.session.status === 'ready', 'session ready', ready.session.error ?? '');
    if (ready.session.status !== 'ready') throw new Error(ready.session.error ?? 'session failed');
    check(ready.dispatch.every((dispatch) => dispatch.success), 'proposal dispatched', JSON.stringify(ready.dispatch));
    check(ready.schedule?.periodBlocks === facts.periodBlocks, 'task period matches the call', String(ready.schedule?.periodBlocks));
    check(ready.schedule?.remaining === facts.repetitions, 'runs left = repetitions', String(ready.schedule?.remaining));
    if (origin === 'treasury') {
      const transferred = BigInt(ready.balances!.latest.ftDot) - BigInt(ready.balances!.initial.ftDot);
      check(transferred === BigInt(facts.treasuryTransfer!.amount), 'treasury transfer reached the FT account', transferred.toString());
    }
    const postInject = ready.balances!.latest;

    console.log('\n[3] One tick');
    await client.command({ kind: 'tick' });
    const tick = client.state!.ticks.at(-1)!;
    check(tick.outcome === 'swapped', 'tick swapped', tick.detail);
    for (const leg of tick.legs) {
      const out = leg.out === null ? -1n : BigInt(leg.out);
      check(out >= BigInt(leg.minOut), `leg to ${leg.sendTo.slice(0, 6)}… ≥ floor`, `out ${leg.out} vs min ${leg.minOut}`);
    }
    check(client.state!.schedule?.remaining === facts.repetitions - 1, 'runs left decremented', String(client.state!.schedule?.remaining));
    check(client.state!.schedule?.nextTickBlock === tick.collectivesBlock + facts.periodBlocks, 'rescheduled one period later');
    const spent = BigInt(postInject.ftDot) - BigInt(client.state!.balances!.latest.ftDot);
    const dotIn = facts.legs.reduce((sum, leg) => sum + BigInt(leg.dotIn), 0n);
    check(spent === dotIn, 'FT spent exactly the tick DOT', `${spent} vs ${dotIn}`);

    console.log('\n[4] Pool shock −60% then tick: below the floor');
    await client.command({ kind: 'shockPool', percent: -60 });
    check(client.state!.poolShockPercent === -60, 'pool shocked', String(client.state!.poolShockPercent));
    await client.command({ kind: 'tick' });
    const failed = client.state!.ticks.at(-1)!;
    check(failed.outcome === 'floor-failed', 'tick failed its floor', `${failed.outcome}: ${failed.detail}`);
    check(failed.legs.every((leg) => leg.out === null), 'no leg swapped');
    check(client.state!.schedule?.remaining === facts.repetitions - 2, 'failed tick still consumed a run', String(client.state!.schedule?.remaining));

    console.log('\n[5] Reset to just after injection');
    await client.command({ kind: 'reset' });
    check(client.state!.ticks.length === 0, 'tick history cleared');
    check(client.state!.schedule?.remaining === facts.repetitions, 'runs restored');
    check(client.state!.balances!.latest.ftDot === postInject.ftDot, 'FT DOT restored');
    check(client.state!.balances!.latest.poolDotUsd === postInject.poolDotUsd, 'pool restored');

    console.log('\n[6] Last tick terminates the schedule');
    await client.command({ kind: 'lastTick' });
    const last = client.state!.ticks.at(-1)!;
    check(last.outcome === 'swapped', 'final tick swapped', last.detail);
    check(client.state!.scheduleTerminated, 'task left the agenda');
    const finalSchedule = client.state!.schedule!;
    check(
      finalSchedule.totalRuns === facts.repetitions &&
        finalSchedule.executed + finalSchedule.skipped === facts.repetitions,
      'jump accounts for every run',
      `total ${finalSchedule.totalRuns}, executed ${finalSchedule.executed}, skipped ${finalSchedule.skipped}`,
    );
    const afterEnd = await client.command({ kind: 'tick' });
    check(afterEnd.some((error) => /no runs left/.test(error)), 'further ticks refused', afterEnd.join('; '));

    console.log('\n[7] Closing the socket kills the fork');
    check(chopsticksChildren().length > 0, 'fork running before close');
    client.socket.close();
    await new Promise((resolve) => setTimeout(resolve, 8_000));
    check(chopsticksChildren().length === 0, 'fork killed after close', chopsticksChildren().join(','));
  } catch (error) {
    failures++;
    console.error('\nSmoke test aborted:', error);
  } finally {
    stopServer();
  }

  console.log(failures === 0 ? '\nAll checks passed.' : `\n${failures} check(s) failed.`);
  process.exit(failures === 0 ? 0 : 1);
}

void main();
