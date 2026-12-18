/**
 * Clients and low-level dev-RPC helpers for a Collectives + Asset Hub fork.
 *
 * Events are always read from historical blocks (`chain_getBlockHash` +
 * `System.Events` at that hash), never with PAPI's live `.pull()`: live pulls
 * miss events when blocks are slow or a WS heartbeat reconnect lands mid-run.
 */

import { Binary, createClient, type PolkadotClient, type TypedApi } from 'polkadot-api';
import { withPolkadotSdkCompat } from 'polkadot-api/polkadot-sdk-compat';
import { getWsProvider } from 'polkadot-api/ws-provider';
import { Blake2256, Twox128, Twox64Concat, compact } from '@polkadot-api/substrate-bindings';
import { collectives, dotAh } from '@polkadot-api/descriptors';
import WebSocket from 'ws';
import type { ChainId } from '../src/dry-run/protocol';
import type { ChopsticksPorts } from './chopsticks';

export interface Fork {
  ports: ChopsticksPorts;
  clients: Record<ChainId, PolkadotClient>;
  ahApi: TypedApi<typeof dotAh>;
  collectivesApi: TypedApi<typeof collectives>;
  destroy: () => void;
}

const endpoint = (port: number) => `ws://127.0.0.1:${port}`;

/** Connect PAPI clients to the fork. The returned object is updated in place by `rewindFork`. */
export function connectFork(ports: ChopsticksPorts): Fork {
  const assetHub = createClient(withPolkadotSdkCompat(getWsProvider(endpoint(ports.assetHub))));
  const collectivesClient = createClient(withPolkadotSdkCompat(getWsProvider(endpoint(ports.collectives))));
  return {
    ports,
    clients: { assetHub, collectives: collectivesClient },
    ahApi: assetHub.getTypedApi(dotAh),
    collectivesApi: collectivesClient.getTypedApi(collectives),
    destroy: () => {
      assetHub.destroy();
      collectivesClient.destroy();
    },
  };
}

/** One JSON-RPC call over a short-lived socket, independent of the PAPI clients. */
function rawRpc(port: number, method: string, params: unknown[]): Promise<unknown> {
  return new Promise((resolve, reject) => {
    const socket = new WebSocket(endpoint(port));
    const timer = setTimeout(() => {
      socket.terminate();
      reject(new Error(`${method} timed out`));
    }, 60_000);
    socket.once('open', () => socket.send(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })));
    socket.once('message', (raw) => {
      clearTimeout(timer);
      socket.close();
      const reply = JSON.parse(raw.toString()) as { result?: unknown; error?: { message: string } };
      if (reply.error) reject(new Error(`${method}: ${reply.error.message}`));
      else resolve(reply.result);
    });
    socket.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
  });
}

/**
 * Rewind both chains to the given block hashes. PAPI's chainHead tracking does
 * not survive the head moving backwards, so the clients are dropped first, the
 * rewind goes over plain JSON-RPC, and fresh clients replace the old ones in `fork`.
 */
export async function rewindFork(fork: Fork, hashes: Record<ChainId, string>): Promise<void> {
  fork.destroy();
  await rawRpc(fork.ports.assetHub, 'dev_setHead', [hashes.assetHub]);
  await rawRpc(fork.ports.collectives, 'dev_setHead', [hashes.collectives]);
  Object.assign(fork, connectFork(fork.ports));
}

// ---------------------------------------------------------------------------
// Raw storage keys
// ---------------------------------------------------------------------------

const textBytes = (text: string) => new TextEncoder().encode(text);
export const toHex = (bytes: Uint8Array) => Binary.fromBytes(bytes).asHex();

function u32le(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

function storagePrefix(pallet: string, item: string): Uint8Array {
  return concat(Twox128(textBytes(pallet)), Twox128(textBytes(item)));
}

/** `Scheduler.Agenda` key for a block (Twox64Concat over u32). */
export function agendaKey(block: number): string {
  return toHex(concat(storagePrefix('Scheduler', 'Agenda'), Twox64Concat(u32le(block))));
}

export const incompleteSinceKey = () => toHex(storagePrefix('Scheduler', 'IncompleteSince'));

export function encodeU32(value: number): string {
  return toHex(u32le(value));
}

/**
 * Raw `Preimage.PreimageFor` entry for a call: key is Identity over
 * (hash, u32 len), value is the length-prefixed bytes. Chopsticks' JSON form of
 * this tuple key does not round-trip (the scheduler then reports
 * CallUnavailable), so the entry is written as raw storage.
 */
export function preimageEntry(callBytes: Uint8Array): { hash: string; len: number; key: string; value: string } {
  const hash = Blake2256(callBytes);
  return {
    hash: toHex(hash),
    len: callBytes.length,
    key: toHex(concat(storagePrefix('Preimage', 'PreimageFor'), hash, u32le(callBytes.length))),
    value: toHex(concat(compact.enc(callBytes.length), callBytes)),
  };
}

// ---------------------------------------------------------------------------
// Blocks and events
// ---------------------------------------------------------------------------

export async function setStorage(fork: Fork, chain: ChainId, changes: unknown): Promise<void> {
  await fork.clients[chain]._request('dev_setStorage', [changes]);
}

export async function headNumber(fork: Fork, chain: ChainId): Promise<number> {
  const header = (await fork.clients[chain]._request('chain_getHeader', [])) as { number: string };
  return parseInt(header.number, 16);
}

export async function blockHash(fork: Fork, chain: ChainId, block?: number): Promise<string> {
  return (await fork.clients[chain]._request('chain_getBlockHash', block === undefined ? [] : [block])) as string;
}

/** Build one block. One retry: a WS reconnect can drop the reply even though the block was built. */
export async function newBlock(fork: Fork, chain: ChainId): Promise<void> {
  const before = await headNumber(fork, chain);
  try {
    await fork.clients[chain]._request('dev_newBlock', [{ count: 1 }]);
  } catch {
    if ((await headNumber(fork, chain)) > before) return;
    await fork.clients[chain]._request('dev_newBlock', [{ count: 1 }]);
  }
}

export interface ChainEvent {
  chain: ChainId;
  block: number;
  section: string;
  method: string;
  payload: unknown;
}

interface RawEventRecord {
  event: { type: string; value: { type: string; value: unknown } };
}

export async function eventsAt(fork: Fork, chain: ChainId, block: number): Promise<ChainEvent[]> {
  const hash = await blockHash(fork, chain, block);
  const api = fork.clients[chain].getUnsafeApi();
  const records = (await api.query.System.Events.getValue({ at: hash })) as RawEventRecord[];
  return records.map(({ event }) => ({
    chain,
    block,
    section: event.type,
    method: event.value.type,
    payload: event.value.value,
  }));
}

/** Tracks the last scanned block per chain so every event is read exactly once. */
export class EventScanner {
  private lastScanned: Record<ChainId, number> = { assetHub: 0, collectives: 0 };
  private readonly fork: Fork;

  constructor(fork: Fork) {
    this.fork = fork;
  }

  async markHeads(): Promise<void> {
    this.lastScanned = {
      assetHub: await headNumber(this.fork, 'assetHub'),
      collectives: await headNumber(this.fork, 'collectives'),
    };
  }

  async scan(chain: ChainId): Promise<ChainEvent[]> {
    const head = await headNumber(this.fork, chain);
    const events: ChainEvent[] = [];
    for (let block = this.lastScanned[chain] + 1; block <= head; block++) {
      events.push(...(await eventsAt(this.fork, chain, block)));
    }
    this.lastScanned[chain] = head;
    return events;
  }

  /** Build a block on `chain` and return the events of every block since the last scan. */
  async buildAndScan(chain: ChainId): Promise<ChainEvent[]> {
    await newBlock(this.fork, chain);
    return this.scan(chain);
  }
}

/** JSON-safe rendering of event payloads (bigint, Binary). */
export function jsonSafe(value: unknown): string {
  return JSON.stringify(value, (_, item) => {
    if (typeof item === 'bigint') return item.toString();
    if (item && typeof item === 'object' && 'asHex' in item && typeof item.asHex === 'function') {
      return item.asHex();
    }
    return item;
  }) ?? '';
}
