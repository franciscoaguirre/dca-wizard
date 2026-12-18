/**
 * Offline decoding and validation of a dotUSD proposal call.
 *
 * Runs before any chopsticks fork is spawned, against the metadata checked into
 * .papi/metadata, so that a call which is not a wizard dotUSD proposal is
 * refused cheaply. Accepted shapes:
 *
 *   fellowship (Collectives call, dispatched as Architects):
 *     Scheduler.schedule_after(PolkadotXcm.send(AH, [... Transact(<tick>) ...]))
 *   treasury (Asset Hub call, dispatched as Root):
 *     Utility.batch_all([
 *       Utility.dispatch_as(Treasury, Balances.transfer_keep_alive(FT, amount)),
 *       PolkadotXcm.send(Collectives, [UnpaidExecution,
 *         Transact(Superuser, Utility.dispatch_as(Architects, <fellowship call>))]),
 *     ])
 *   <tick> = AssetConversion.swap_exact_tokens_for_tokens(DOT → dotUSD)
 *          | Utility.batch_all([swap, ...])
 */

import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import * as bindings from '@polkadot-api/substrate-bindings';
import { getDynamicBuilder, getLookupFn } from '@polkadot-api/metadata-builders';
import type { ProposalOrigin } from '../src/api/constants';
import type { ProposalFacts, SwapLegFacts } from '../src/dry-run/protocol';
import { ASSET_HUB_ASSETS, PARACHAIN_IDS } from '../src/api/constants';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const DOTUSD_ID = BigInt(ASSET_HUB_ASSETS.polkadot.DOTUSD);
const ASSET_HUB_PARA = PARACHAIN_IDS.polkadot.ASSET_HUB;
const COLLECTIVES_PARA = PARACHAIN_IDS.polkadot.COLLECTIVES;

export class CallRejected extends Error {}

interface Enum {
  type: string;
  value: unknown;
}
type Struct = Record<string, unknown>;
interface BinaryLike {
  asBytes: () => Uint8Array;
}

type CallDecoder = (bytes: Uint8Array) => Enum;

function loadCallDecoder(metadataFile: string): CallDecoder {
  const raw = readFileSync(path.join(REPO_ROOT, '.papi/metadata', metadataFile));
  const metadata = bindings.unifyMetadata(bindings.decAnyMetadata(raw));
  const builder = getDynamicBuilder(getLookupFn(metadata));
  if (!('call' in metadata.extrinsic)) {
    throw new Error(`${metadataFile} predates metadata v15 (no RuntimeCall type); regenerate it with papi.`);
  }
  const codec = builder.buildDefinition(metadata.extrinsic.call);
  return (bytes) => {
    const decoded = codec.dec(bytes) as Enum;
    // Trailing bytes mean the call is not what it claims to be.
    if (codec.enc(decoded).length !== bytes.length) {
      throw new CallRejected('Call has trailing bytes after decoding.');
    }
    return decoded;
  };
}

let decoders: { assetHub: CallDecoder; collectives: CallDecoder } | null = null;
function getDecoders() {
  decoders ??= {
    assetHub: loadCallDecoder('dotAh.scale'),
    collectives: loadCallDecoder('collectives.scale'),
  };
  return decoders;
}

function expectCall(call: Enum, pallet: string, method: string): Struct {
  const inner = call.value as Enum;
  if (call.type !== pallet || inner?.type !== method) {
    throw new CallRejected(`Expected ${pallet}.${method}, found ${call.type}.${inner?.type}.`);
  }
  return inner.value as Struct;
}

function siblingParachain(location: unknown): number | null {
  const versioned = location as Enum;
  const value = versioned?.value as { parents?: number; interior?: Enum } | undefined;
  if (versioned?.type !== 'V5' || value?.parents !== 1 || value.interior?.type !== 'X1') return null;
  const junction = value.interior.value as Enum;
  return junction?.type === 'Parachain' ? (junction.value as number) : null;
}

function xcmInstructions(message: unknown): Enum[] {
  const versioned = message as Enum;
  if (versioned?.type !== 'V5') throw new CallRejected('Expected an XCM V5 message.');
  return versioned.value as Enum[];
}

function transactCalls(message: unknown): Array<{ originKind: string; call: Uint8Array }> {
  return xcmInstructions(message)
    .filter((instruction) => instruction.type === 'Transact')
    .map((instruction) => {
      const value = instruction.value as { origin_kind: Enum; call: BinaryLike };
      return { originKind: value.origin_kind.type, call: value.call.asBytes() };
    });
}

function isDot(location: unknown): boolean {
  const value = location as { parents?: number; interior?: Enum };
  return value?.parents === 1 && value.interior?.type === 'Here';
}

function isDotUsd(location: unknown): boolean {
  const value = location as { parents?: number; interior?: Enum };
  if (value?.parents !== 0 || value.interior?.type !== 'X2') return false;
  const [pallet, index] = value.interior.value as Enum[];
  return pallet?.type === 'PalletInstance' && pallet.value === 50 &&
    index?.type === 'GeneralIndex' && index.value === DOTUSD_ID;
}

function decodeSwapLegs(tickCall: Uint8Array): SwapLegFacts[] {
  const call = getDecoders().assetHub(tickCall);
  const swaps =
    call.type === 'Utility' && (call.value as Enum).type === 'batch_all'
      ? (expectCall(call, 'Utility', 'batch_all').calls as Enum[])
      : [call];
  if (swaps.length === 0) throw new CallRejected('The tick batch has no swaps.');
  return swaps.map((swap) => {
    const args = expectCall(swap, 'AssetConversion', 'swap_exact_tokens_for_tokens');
    const swapPath = args.path as unknown[];
    if (swapPath.length !== 2 || !isDot(swapPath[0]) || !isDotUsd(swapPath[1])) {
      throw new CallRejected('Swap path is not DOT → dotUSD.');
    }
    return {
      sendTo: args.send_to as string,
      dotIn: String(args.amount_in),
      minOut: String(args.amount_out_min),
    };
  });
}

/** Facts of the Collectives `Scheduler.schedule_after` that carries the ticks. */
function decodeSchedule(call: Enum) {
  const args = expectCall(call, 'Scheduler', 'schedule_after');
  const periodic = args.maybe_periodic as [number, number] | undefined;
  if (!periodic) throw new CallRejected('The schedule is not periodic.');
  const send = expectCall(args.call as Enum, 'PolkadotXcm', 'send');
  if (siblingParachain(send.dest) !== ASSET_HUB_PARA) {
    throw new CallRejected('The periodic XCM is not sent to Asset Hub.');
  }
  const transacts = transactCalls(send.message);
  if (transacts.length !== 1) throw new CallRejected('Expected exactly one Transact per tick.');
  return {
    afterBlocks: args.after as number,
    periodBlocks: periodic[0],
    repetitions: periodic[1],
    legs: decodeSwapLegs(transacts[0].call),
  };
}

function decodeTreasury(bytes: Uint8Array) {
  const batch = expectCall(getDecoders().assetHub(bytes), 'Utility', 'batch_all');
  const calls = batch.calls as Enum[];
  if (calls.length !== 2) throw new CallRejected('Expected [treasury transfer, send to Collectives].');

  const dispatchAs = expectCall(calls[0], 'Utility', 'dispatch_as');
  const transfer = expectCall(dispatchAs.call as Enum, 'Balances', 'transfer_keep_alive');
  const dest = transfer.dest as Enum;

  const send = expectCall(calls[1], 'PolkadotXcm', 'send');
  if (siblingParachain(send.dest) !== COLLECTIVES_PARA) {
    throw new CallRejected('The XCM is not sent to Collectives.');
  }
  const transacts = transactCalls(send.message);
  if (transacts.length !== 1 || transacts[0].originKind !== 'Superuser') {
    throw new CallRejected('Expected one Superuser Transact to Collectives.');
  }
  const architects = expectCall(getDecoders().collectives(transacts[0].call), 'Utility', 'dispatch_as');
  const asOrigin = architects.as_origin as Enum;
  if (asOrigin.type !== 'FellowshipOrigins' || (asOrigin.value as Enum)?.type !== 'Architects') {
    throw new CallRejected('The Collectives call is not dispatched as Architects.');
  }
  return {
    ...decodeSchedule(architects.call as Enum),
    treasuryTransfer: { to: String(dest.value), amount: String(transfer.value) },
  };
}

/** Decode and validate; throws CallRejected with a user-facing reason. */
export function decodeProposal(callHex: string, origin: ProposalOrigin): ProposalFacts {
  const hex = callHex.startsWith('0x') ? callHex.slice(2) : callHex;
  if (!/^([0-9a-fA-F]{2})+$/.test(hex)) throw new CallRejected('Call is not valid hex.');
  const bytes = Uint8Array.from(Buffer.from(hex, 'hex'));

  try {
    if (origin === 'treasury') {
      return { origin, callBytes: bytes.length, ...decodeTreasury(bytes) };
    }
    return {
      origin,
      callBytes: bytes.length,
      ...decodeSchedule(getDecoders().collectives(bytes)),
      treasuryTransfer: null,
    };
  } catch (error) {
    if (error instanceof CallRejected) throw error;
    // Decoder internals (e.g. scale-ts errors) mean nothing to the user.
    throw new CallRejected(`Call does not decode as a ${origin}-origin dotUSD proposal.`);
  }
}
