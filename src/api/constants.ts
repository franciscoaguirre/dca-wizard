/**
 * Core constants for DCA Wizard
 * Includes network configurations, account addresses, asset IDs, and timing constants
 */

// Network Type
export type NetworkType = 'polkadot' | 'paseo';

// Proposal Mode: which subset of calls the wizard emits.
// - setup:  single combined V5 XCM (transfer DOT + start DCA in one Hydration entry)  (1 call)
// - return: scheduled periodic-return XCM only                                         (1 call)
// - both:   setup + scheduled periodic returns wrapped in Utility.batch_all            (2 calls)
export type ProposalMode = 'setup' | 'return' | 'both';

// Proposal Origin: which treasury funds the DCA and therefore which referendum
// track authorizes it.
// - treasury:   main Polkadot Treasury → OpenGov Root referendum on Asset Hub
// - fellowship: Fellowship sub-treasury → Collectives Architects referendum
export type ProposalOrigin = 'treasury' | 'fellowship';

// Target stablecoin the DCA buys, and the venue where the trades execute.
// - HOLLAR: Hydration DCA pallet (DOT shipped to Hydration, periodic return XCM
//           brings HOLLAR back to Asset Hub)
// - dotUSD: Asset Hub AssetConversion pool, swapped by a periodic XCM scheduled
//           on Collectives; proceeds land directly in the beneficiary accounts
export type TargetAsset = 'HOLLAR' | 'dotUSD';
export type Venue = 'hydration' | 'assetHub';

export interface TargetAssetInfo {
  symbol: string;
  decimals: number;
  venue: Venue;
  hydrationAssetId?: number; // venue === 'hydration'
  assetHubAssetId?: number; // venue === 'assetHub' (pallet-assets id)
}

export const TARGET_ASSETS: Record<NetworkType, Record<TargetAsset, TargetAssetInfo>> = {
  polkadot: {
    HOLLAR: { symbol: 'HOLLAR', decimals: 18, venue: 'hydration', hydrationAssetId: 222 },
    dotUSD: { symbol: 'dotUSD', decimals: 6, venue: 'assetHub', assetHubAssetId: 7873 },
  },
  paseo: {
    HOLLAR: { symbol: 'HOLLAR', decimals: 18, venue: 'hydration', hydrationAssetId: 0 }, // TODO
    dotUSD: { symbol: 'dotUSD', decimals: 6, venue: 'assetHub', assetHubAssetId: 0 }, // TODO
  },
};

export const TARGET_ASSET_LIST: TargetAsset[] = ['HOLLAR', 'dotUSD'];

export function getTargetAsset(network: NetworkType, asset: TargetAsset): TargetAssetInfo {
  return TARGET_ASSETS[network][asset];
}

// pallet-assets instance index on Asset Hub; local assets are addressed by XCM as
// (0, X2(PalletInstance(50), GeneralIndex(id))).
export const ASSETS_PALLET_INSTANCE = 50;

// Account Addresses
export const ACCOUNTS = {
  FELLOWSHIP_TREASURY: '16VcQSRcMFy6ZHVjBvosKmo7FKqTb8ZATChDYo8ibutzLnos',
  FELLOWSHIP_SALARY: '13w7NdvSR1Af8xsQTArDtZmVvjE8XhWNdL4yed3iFHrUNCnS',
  // Polkadot Treasury pallet account ("py/trsry"). Same account bytes on Asset
  // Hub post-AHM. Verify against chain before mainnet submission.
  MAIN_TREASURY: '13UVJyLnbVp9RBZYFwFGyDvVd1y27Tt8tkntv6Q7JVPhFsTB',
} as const;

// Fellowship pallet indices on Collectives chain
export const FELLOWSHIP_TREASURY_PALLET_INDEX = 65;
export const FELLOWSHIP_SALARY_PALLET_INDEX = 64;

// Parachain IDs
export const PARACHAIN_IDS = {
  polkadot: {
    ASSET_HUB: 1000,
    HYDRATION: 2034,
    COLLECTIVES: 1001, // Fellowship parachain
  },
  paseo: {
    ASSET_HUB: 1000,
    HYDRATION: 0, // TODO: Look up actual Paseo Hydration parachain ID
    COLLECTIVES: 0, // TODO: Look up actual Paseo Collectives parachain ID
  },
} as const;

// Asset IDs on Asset Hub.
// HOLLAR is a foreign asset referenced by its multilocation
// (parents=1, X2(Parachain(2034), GeneralIndex(222))), not by a local numeric id.
// USDT (1984) and USDC (1337) are the canonical Asset Hub stablecoin asset ids.
// dotUSD (7873) is the protocol-owned stablecoin launched via OpenGov ref 1944.
export const ASSET_HUB_ASSETS = {
  polkadot: {
    DOT: 'native', // Native asset
    USDT: 1984,
    USDC: 1337,
    DOTUSD: 7873,
  },
  paseo: {
    DOT: 'native',
    USDT: 0, // TODO: Look up actual Paseo USDT asset id
    USDC: 0, // TODO: Look up actual Paseo USDC asset id
    DOTUSD: 0, // TODO: Look up actual Paseo dotUSD asset id
  },
} as const;

// Asset IDs on Hydration
export const HYDRATION_ASSETS = {
  polkadot: {
    DOT: 5,
    HOLLAR: 222,
  },
  paseo: {
    DOT: 0, // TODO: Look up actual testnet asset ID
    HOLLAR: 0, // TODO: Confirm Paseo Hydration HOLLAR asset id
  },
} as const;

// Asset Decimals
export const DECIMALS = {
  DOT: 10,
  HOLLAR: 18,
  USDT: 6,
  USDC: 6,
  DOTUSD: 6,
} as const;

// Block time of each chain whose block numbers the proposal schedules against.
// Every scheduler counts its own chain's blocks, so the same period in blocks is a
// different wall-clock time on each chain: always convert with the chain that runs it.
//   - COLLECTIVES: its scheduler runs the dotUSD swap ticks and the HOLLAR periodic
//     returns. Measured 12.1 s average over 50,000 blocks (2026-12-17).
//   - HYDRATION: the DCA pallet's `period`. Kept at the original 6 s assumption.
//     Hydration currently produces ~2.2 s blocks, but whether pallet-dca periods
//     count those blocks has not been verified, so this value is unchanged.
export const BLOCK_TIME_SECONDS = {
  HYDRATION: 6,
  COLLECTIVES: 12,
} as const;

export type SchedulingChain = keyof typeof BLOCK_TIME_SECONDS;

const SECONDS_PER_DAY = 24 * 60 * 60;

export function blocksPerDay(chain: SchedulingChain): number {
  return SECONDS_PER_DAY / BLOCK_TIME_SECONDS[chain];
}

// Default Values
export const DEFAULTS = {
  DCA_FREQUENCY_BLOCKS: 100, // ~10 minutes
  DCA_DURATION_DAYS: 30,
  SLIPPAGE_PERCENT: 1,
  TREASURY_SPLIT_PERCENT: 70,
  FEE_BUFFER_PERCENT: 10,
  RETURN_FREQUENCY_DAYS: 7,
  NUMBER_OF_RETURNS: 4,
  // Margin shaved off each rate-based return amount to absorb DCA price drift,
  // execution slippage, and timing skew between trade settlement and return.
  RETURN_BUFFER_PERCENT: 5,
} as const;

// Conservative per-hop XCM fee budget on Asset Hub / Hydration (10 decimals → 0.05 DOT).
// Embedded in PayFees / WithdrawAsset on each hop and used for proposal-level estimates.
export const PER_HOP_FEE_PLANCK = BigInt(5e8);

// Rough XCM delivery fee charged on Collectives per `PolkadotXcm.send` to Asset Hub
// (10 decimals → 0.01 DOT). Used only for the proposal-level estimate of the
// Asset Hub swap schedule, which sends one message per tick.
export const COLLECTIVES_DELIVERY_FEE_PLANCK = BigInt(1e8);

// DCA Parameters
export const DCA_CONFIG = {
  MAX_RETRIES: 10,
  STABILITY_THRESHOLD_PERCENT: 2,
  MIN_SLIPPAGE_PERCENT: 0.1,
  MAX_SLIPPAGE_PERCENT: 10,
  // Headroom on `min_amount_out` to tolerate DOT price decline over the schedule's
  // lifetime. Per-trade execution slippage is still enforced via the `slippage`
  // field; this buffer is the absolute floor against the proposal-time price.
  PRICE_DECLINE_BUFFER_PERCENT: 50,
  // Asset Hub swap schedule limits. Every tick is one Collectives scheduler run
  // plus one HRMP message, so the cadence is coarser than Hydration's DCA pallet.
  ASSET_HUB: {
    // Collectives blocks (see BLOCK_TIME_SECONDS): the ticks run on its scheduler.
    MIN_TICK_BLOCKS: 50, // ~10 min
    DEFAULT_TICK_BLOCKS: 300, // ~1 h
    MAX_TICKS: 2000,
    // Per-tick size relative to the pool's DOT reserve, in basis points. Above
    // WARN the UI warns; above MAX the proposal is rejected. Sandwiching a
    // constant-product pool only pays off once a trade exceeds roughly the pool
    // fee share (0.3%) of the reserve, independent of the min-out floor.
    WARN_TICK_BPS_OF_POOL: 10,
    MAX_TICK_BPS_OF_POOL: 30,
  },
} as const;

// Validation Limits
export const VALIDATION = {
  MIN_DOT_AMOUNT: BigInt(100) * BigInt(10 ** DECIMALS.DOT), // 100 DOT minimum
  MIN_DCA_FREQUENCY_BLOCKS: 10,
  MIN_RETURNS: 1,
  MAX_RETURNS: 52,
} as const;

// Chain Endpoints (WebSocket)
export const CHAIN_ENDPOINTS = {
  polkadot: {
    RELAY: 'wss://polkadot-rpc.dwellir.com',
    ASSET_HUB: 'wss://polkadot-asset-hub-rpc.polkadot.io',
    HYDRATION: 'wss://hydration-rpc.n.dwellir.com',
    COLLECTIVES: 'wss://polkadot-collectives-rpc.polkadot.io',
  },
  paseo: {
    RELAY: 'wss://paseo.rpc.amforc.com',
    ASSET_HUB: 'wss://paseo-asset-hub-rpc.polkadot.io',
    HYDRATION: 'wss://paseo.rpc.hydration.cloud', // TODO: Verify actual endpoint
    COLLECTIVES: 'wss://paseo-collectives-rpc.polkadot.io', // TODO: Verify actual endpoint
  },
} as const;

// Helper function to get asset ID by network and chain
export function getAssetHubAssetId(
  network: NetworkType,
  asset: 'DOT'
): number | 'native' {
  return ASSET_HUB_ASSETS[network][asset];
}

export function getHydrationAssetId(
  network: NetworkType,
  asset: 'DOT' | 'HOLLAR'
): number {
  return HYDRATION_ASSETS[network][asset];
}

export function getParachainId(
  network: NetworkType,
  parachain: 'ASSET_HUB' | 'HYDRATION' | 'COLLECTIVES'
): number {
  return PARACHAIN_IDS[network][parachain];
}

export function getChainEndpoint(
  network: NetworkType,
  chain: 'RELAY' | 'ASSET_HUB' | 'HYDRATION' | 'COLLECTIVES'
): string {
  return CHAIN_ENDPOINTS[network][chain];
}

// Convert days to blocks of `chain`
export function daysToBlocks(days: number, chain: SchedulingChain): number {
  return Math.floor(days * blocksPerDay(chain));
}

// Convert blocks of `chain` to days
export function blocksToDays(blocks: number, chain: SchedulingChain): number {
  return blocks / blocksPerDay(chain);
}

// Convert blocks of `chain` to whole minutes
export function blocksToMinutes(blocks: number, chain: SchedulingChain): number {
  return Math.round((blocks * BLOCK_TIME_SECONDS[chain]) / 60);
}

// Format DOT amount with proper decimals
export function formatDotAmount(amount: bigint): string {
  const divisor = BigInt(10 ** DECIMALS.DOT);
  const whole = amount / divisor;
  const fraction = amount % divisor;
  return `${whole}.${fraction.toString().padStart(DECIMALS.DOT, '0')} DOT`;
}

// Parse DOT amount from string
export function parseDotAmount(amount: string): bigint {
  const [whole = '0', fraction = '0'] = amount.split('.');
  const paddedFraction = fraction.padEnd(DECIMALS.DOT, '0').slice(0, DECIMALS.DOT);
  return BigInt(whole) * BigInt(10 ** DECIMALS.DOT) + BigInt(paddedFraction);
}

// Parse a decimal string into base units for an asset with `decimals` places.
// Pure bigint path so 18-decimal amounts keep full precision.
export function parseUnits(amount: string, decimals: number): bigint {
  const [whole = '0', fraction = '0'] = amount.split('.');
  const paddedFraction = fraction.padEnd(decimals, '0').slice(0, decimals);
  return BigInt(whole) * 10n ** BigInt(decimals) + BigInt(paddedFraction);
}

// Full-precision decimal string, optionally suffixed with the symbol.
export function formatUnits(amount: bigint, decimals: number, symbol?: string): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = amount / divisor;
  const fraction = amount % divisor;
  const text = `${whole}.${fraction.toString().padStart(decimals, '0')}`;
  return symbol ? `${text} ${symbol}` : text;
}

// Display string with thousands separators and two fractional digits.
export function formatShort(amount: bigint, decimals: number): string {
  const divisor = 10n ** BigInt(decimals);
  const whole = amount / divisor;
  const cents = ((amount % divisor) * 100n) / divisor;
  return `${whole.toLocaleString()}.${cents.toString().padStart(2, '0')}`;
}
