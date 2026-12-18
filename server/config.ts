/**
 * Dry-run server configuration, from the environment so the same build runs
 * locally and when deployed.
 *
 *   PORT              HTTP/WS port (default 8210)
 *   ALLOWED_ORIGINS   comma-separated browser origins allowed to open /dry-run;
 *                     empty allows any origin (local development only)
 *   MAX_SESSIONS      concurrent forks; each is a chopsticks child (~0.5 GB)
 *   SESSION_IDLE_MS   end a session after this long without a command
 *   SESSION_MAX_MS    hard cap on a session's lifetime
 *   CHOPSTICKS_DB_DIR directory for chopsticks' sqlite storage cache; unset runs
 *                     without a cache (slower first reads, no native sqlite3 needed)
 *   ASSET_HUB_ENDPOINTS / COLLECTIVES_ENDPOINTS  comma-separated upstream RPCs
 */

import { DRY_RUN_DEFAULT_PORT } from '../src/dry-run/protocol';

function integer(name: string, fallback: number): number {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  const value = Number(raw);
  if (!Number.isInteger(value) || value <= 0) {
    throw new Error(`${name} must be a positive integer, got "${raw}"`);
  }
  return value;
}

function list(name: string, fallback: string[]): string[] {
  const raw = process.env[name];
  if (!raw) return fallback;
  return raw.split(',').map((item) => item.trim()).filter(Boolean);
}

export const config = {
  port: integer('PORT', DRY_RUN_DEFAULT_PORT),
  allowedOrigins: list('ALLOWED_ORIGINS', []),
  maxSessions: integer('MAX_SESSIONS', 2),
  sessionIdleMs: integer('SESSION_IDLE_MS', 10 * 60_000),
  sessionMaxMs: integer('SESSION_MAX_MS', 30 * 60_000),
  chopsticksDbDirectory: process.env.CHOPSTICKS_DB_DIR || null,
  endpoints: {
    assetHub: list('ASSET_HUB_ENDPOINTS', [
      'wss://polkadot-asset-hub-rpc.polkadot.io',
      'wss://statemint-rpc.dwellir.com',
    ]),
    collectives: list('COLLECTIVES_ENDPOINTS', [
      'wss://polkadot-collectives-rpc.polkadot.io',
      'wss://collectives-polkadot-rpc.n.dwellir.com',
      'wss://sys.ibp.network/collectives-polkadot',
    ]),
  },
} as const;
