/**
 * Chopsticks child-process lifecycle for one dry-run session.
 *
 * Each session forks Collectives + Asset Hub in xcm mode (HRMP between the two
 * parachains works without a relay fork) on its own free loopback ports, from
 * configs written to a per-session temporary directory. The configs deliberately
 * import no storage: the dry-run must see the real balances of the Treasury and
 * Fellowship accounts, not the test fixtures in test/chopsticks/*.yml.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { config } from './config';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CHOPSTICKS_BIN = path.join(REPO_ROOT, 'node_modules/.bin/chopsticks');

const READY_PATTERN = /Connected parachains \[/;
const READINESS_TIMEOUT_MS = 180_000;
const STDERR_RING_SIZE = 40;
// Chopsticks can log enormous lines (storage diffs); never hold more than this.
const MAX_LOG_LINE_CHARS = 300;

const truncate = (line: string) =>
  line.length > MAX_LOG_LINE_CHARS ? `${line.slice(0, MAX_LOG_LINE_CHARS)}…` : line;

export interface ChopsticksPorts {
  assetHub: number;
  collectives: number;
}

export interface ChopsticksHandle {
  ports: ChopsticksPorts;
  pid: number | undefined;
  stderrTail: () => string[];
  /** Called once if the child exits without kill() having been requested. */
  onUnexpectedExit: (listener: (code: number | null) => void) => void;
  kill: () => Promise<void>;
}

/** Ask the OS for a free loopback port. */
function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const address = server.address();
      const port = typeof address === 'object' && address ? address.port : 0;
      server.close(() => resolve(port));
    });
  });
}

async function writeChainConfig(
  directory: string,
  name: string,
  endpoints: readonly string[],
  port: number,
): Promise<string> {
  // YAML is a superset of JSON, so chopsticks reads this as-is.
  const chainConfig: Record<string, unknown> = {
    endpoint: endpoints,
    port,
    host: '127.0.0.1',
    'mock-signature-host': true,
    // Blocks are built only when the dry-run asks for them.
    'build-block-mode': 'Manual',
  };
  if (config.chopsticksDbDirectory) {
    chainConfig.db = path.join(config.chopsticksDbDirectory, `${name}.sqlite`);
  }
  const file = path.join(directory, `${name}.yml`);
  await writeFile(file, JSON.stringify(chainConfig, null, 2));
  return file;
}

/**
 * Spawn the two-chain fork and resolve once both parachains are connected.
 * stdout lines go to `onLog`; the last stderr lines are kept for error reports.
 */
export async function spawnChopsticks(onLog: (line: string) => void): Promise<ChopsticksHandle> {
  const directory = await mkdtemp(path.join(tmpdir(), 'dca-dry-run-'));
  const ports: ChopsticksPorts = { assetHub: await freePort(), collectives: await freePort() };
  const [collectivesFile, assetHubFile] = await Promise.all([
    writeChainConfig(directory, 'collectives', config.endpoints.collectives, ports.collectives),
    writeChainConfig(directory, 'asset-hub', config.endpoints.assetHub, ports.assetHub),
  ]);

  const child: ChildProcess = spawn(
    CHOPSTICKS_BIN,
    ['xcm', '-p', collectivesFile, '-p', assetHubFile],
    {
      cwd: directory,
      stdio: ['ignore', 'pipe', 'pipe'],
      env: {
        ...process.env,
        NODE_OPTIONS: [process.env.NODE_OPTIONS, '--max-old-space-size=4096'].filter(Boolean).join(' '),
      },
    },
  );

  const stderrRing: string[] = [];
  let killRequested = false;
  const exitListeners: Array<(code: number | null) => void> = [];

  child.stderr?.on('data', (chunk: Buffer) => {
    for (const line of chunk.toString().split('\n')) {
      if (!line.trim()) continue;
      stderrRing.push(truncate(line));
      if (stderrRing.length > STDERR_RING_SIZE) stderrRing.shift();
    }
  });

  child.on('exit', (code) => {
    if (!killRequested) for (const listener of exitListeners) listener(code);
  });

  const handle: ChopsticksHandle = {
    ports,
    pid: child.pid,
    stderrTail: () => [...stderrRing],
    onUnexpectedExit: (listener) => exitListeners.push(listener),
    kill: async () => {
      killRequested = true;
      if (child.exitCode === null && child.signalCode === null) {
        await new Promise<void>((resolve) => {
          const forceTimer = setTimeout(() => child.kill('SIGKILL'), 5_000);
          child.once('exit', () => {
            clearTimeout(forceTimer);
            resolve();
          });
          child.kill('SIGTERM');
        });
      }
      await rm(directory, { recursive: true, force: true });
    },
  };

  await new Promise<void>((resolve, reject) => {
    let settled = false;
    const settle = (error?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      if (error) reject(error);
      else resolve();
    };
    const lastStderr = () => stderrRing.slice(-5).join(' | ') || '(none)';

    const timeout = setTimeout(
      () => settle(new Error(`Chopsticks was not ready within ${READINESS_TIMEOUT_MS / 1000}s. Last stderr: ${lastStderr()}`)),
      READINESS_TIMEOUT_MS,
    );

    child.stdout?.on('data', (chunk: Buffer) => {
      for (const line of chunk.toString().split('\n')) {
        if (!line.trim()) continue;
        onLog(truncate(line));
        if (READY_PATTERN.test(line)) settle();
      }
    });
    child.on('error', (error) => settle(new Error(`Failed to spawn chopsticks: ${error.message}`)));
    child.on('exit', (code) =>
      settle(new Error(`Chopsticks exited during startup (code ${code}). Last stderr: ${lastStderr()}`)),
    );
  }).catch(async (error: Error) => {
    await handle.kill();
    throw error;
  });

  return handle;
}
