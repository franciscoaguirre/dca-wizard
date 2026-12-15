/**
 * XCM Message Builders (V5)
 *
 * Three XCMs are produced — all sent from Collectives via PolkadotXcm.send to AH:
 *
 *   1. buildSetupXcm    — DOT deposit + DCA.schedule Transact in a single inbound XCM
 *      on Hydration, via V5 InitiateTransfer { preserve_origin: true }. (HOLLAR)
 *
 *   2. buildPeriodicReturnXcm — Collectives → AH → Hydration → AH return:
 *      AH withdraws a small DOT fee from FellowshipTreasury, hops to Hydration with
 *      preserve_origin to land as the FT-pallet sovereign, withdraws HOLLAR + DOT
 *      from that sovereign, then InitiateTransfer back to AH with HOLLAR as
 *      ReserveDeposit (Hydration is HOLLAR's reserve) and DOT as ReserveWithdraw. (HOLLAR)
 *
 *   3. buildSwapTickXcm — one Asset Hub swap tick: alias to the FT pallet and
 *      Transact an AssetConversion swap (DOT → dotUSD) as the FT account, with the
 *      proceeds sent straight to the beneficiaries. Scheduled periodically on
 *      Collectives, like (2). (dotUSD)
 *
 * The Collectives sends are dispatched with the Architects origin — directly by a
 * Collectives referendum, or by the treasury path's buildSuperuserTransactXcm hop
 * (AH Root → Transact(Superuser) → dispatch_as(Architects)).
 *
 * Custody invariant: the DCA owner / DOT+HOLLAR custody account on Hydration is the
 * SS58 derivation of (1,[Parachain(collectives),PalletInstance(65)]) via Hydration's
 * LocationToAccountId. Hydration accepts the AliasOrigin to this target via
 * `AliasOriginRootUsingFilter<AssetHubLocation, RestrictedAssetHubAliases>` (post
 * d026a6748: descendants of any system parachain with id<2000).
 */

import {
  XcmVersionedXcm,
  XcmV5Instruction,
  XcmV5Junction,
  XcmV5Junctions,
  XcmV5AssetFilter,
  XcmV5WildAsset,
  XcmV3MultiassetFungibility,
  XcmV3WeightLimit,
  XcmV2MultiassetWildFungibility,
  XcmV2OriginKind,
  XcmV3MaybeErrorCode,
} from '@polkadot-api/descriptors';
import { Binary, Enum, getSs58AddressInfo } from 'polkadot-api';
import type { NetworkType } from '../api/constants';
import {
  getParachainId,
  getHydrationAssetId,
  ACCOUNTS,
  ASSETS_PALLET_INSTANCE,
  FELLOWSHIP_TREASURY_PALLET_INDEX,
} from '../api/constants';

function ss58ToPublicKey(address: string): Uint8Array {
  const info = getSs58AddressInfo(address);
  if (!info.isValid) {
    throw new Error(`Failed to decode SS58 address: ${address}`);
  }
  return info.publicKey;
}

const FELLOWSHIP_TREASURY_ID = ss58ToPublicKey(ACCOUNTS.FELLOWSHIP_TREASURY);
const FELLOWSHIP_SALARY_ID = ss58ToPublicKey(ACCOUNTS.FELLOWSHIP_SALARY);

export type { XcmVersionedXcm };

// ---------------------------------------------------------------------------
// Location helpers (V5)
// ---------------------------------------------------------------------------

export function parachainLocationV5(parachainId: number) {
  return {
    parents: 1,
    interior: XcmV5Junctions.X1(XcmV5Junction.Parachain(parachainId)),
  };
}

export function accountOnAssetHubV5(accountIdBytes: Uint8Array) {
  return {
    parents: 0,
    interior: XcmV5Junctions.X1(
      XcmV5Junction.AccountId32({
        network: undefined,
        id: Binary.fromBytes(accountIdBytes),
      }),
    ),
  };
}

/**
 * Fellowship Treasury pallet sovereign location. Same shape from any consensus
 * sibling's POV (parents=1 → relay; Parachain(collectives) → into Collectives;
 * PalletInstance(65) → the Fellowship Treasury pallet).
 */
export function fellowshipTreasuryPalletLocationV5(network: NetworkType) {
  const collectivesParaId = getParachainId(network, 'COLLECTIVES');
  return {
    parents: 1,
    interior: XcmV5Junctions.X2([
      XcmV5Junction.Parachain(collectivesParaId),
      XcmV5Junction.PalletInstance(FELLOWSHIP_TREASURY_PALLET_INDEX),
    ] as const),
  };
}

// DOT, from any sibling's POV, is the relay-chain native asset: (1, Here).
export const DOT_ASSET_ID_V5 = {
  parents: 1,
  interior: XcmV5Junctions.Here(),
};

/**
 * Wrap pre-encoded Collectives calls for delivery from an Asset Hub Root referendum:
 * [UnpaidExecution, Transact(Superuser, call) × N].
 *
 * Collectives grants Superuser to Asset Hub's chain location (LocationAsSuperuser),
 * so each Transact dispatches as Root there, and its Barrier allows UnpaidExecution
 * from Asset Hub.
 *
 * One Transact per call — NOT a single batch_all — because Transact decodes its call
 * with MAX_XCM_DECODE_DEPTH = 8 and the return leg (dispatch_as → schedule_after →
 * send → nested return XCM) already sits at exactly that depth; a batch_all wrapper
 * adds a Vec level and fails to decode. Note that a Transact whose call *dispatches*
 * with an error does not halt the XCM: the result lands in the transact-status
 * register and execution continues. Only decode / origin / weight failures stop it.
 */
export function buildSuperuserTransactXcm(encodedCalls: Binary[]): XcmVersionedXcm {
  return XcmVersionedXcm.V5([
    XcmV5Instruction.UnpaidExecution({
      weight_limit: XcmV3WeightLimit.Unlimited(),
      check_origin: undefined,
    }),
    ...encodedCalls.map((call) =>
      XcmV5Instruction.Transact({
        origin_kind: XcmV2OriginKind.Superuser(),
        fallback_max_weight: undefined,
        call,
      }),
    ),
  ]);
}

/**
 * HOLLAR's canonical multilocation: (1, X2(Parachain(2034), GeneralIndex(222))).
 * Same shape as a reserve asset on Hydration AND as the foreign-asset id on AH.
 */
export function hollarAssetIdV5(network: NetworkType) {
  const hydrationParaId = getParachainId(network, 'HYDRATION');
  const hollarId = getHydrationAssetId(network, 'HOLLAR');
  return {
    parents: 1,
    interior: XcmV5Junctions.X2([
      XcmV5Junction.Parachain(hydrationParaId),
      XcmV5Junction.GeneralIndex(BigInt(hollarId)),
    ] as const),
  };
}

/**
 * Location of a pallet-assets asset from Asset Hub's own point of view:
 * (0, X2(PalletInstance(50), GeneralIndex(id))). This is the form used in
 * AssetConversion pool keys and swap paths on Asset Hub.
 */
export function assetHubLocalAssetLocationV5(assetId: number) {
  return {
    parents: 0,
    interior: XcmV5Junctions.X2([
      XcmV5Junction.PalletInstance(ASSETS_PALLET_INSTANCE),
      XcmV5Junction.GeneralIndex(BigInt(assetId)),
    ] as const),
  };
}

// ---------------------------------------------------------------------------
// Swap-tick XCM — one Asset Hub AssetConversion swap, executed as the FT account
// ---------------------------------------------------------------------------

/**
 * Build the AH-side XCM for one Asset Hub swap tick.
 *
 * On AH (sent by Collectives.PolkadotXcm.send with Architects origin, scheduled
 * periodically on the Collectives scheduler):
 *   - AliasOrigin → Fellowship Treasury pallet location (same prefix as the setup
 *     and return XCMs, accepted by AH's FellowshipArchitectsAliases)
 *   - UnpaidExecution (Fellowship entities are in AH's unpaid-execution allow-list)
 *   - Transact(SovereignAccount, call): AH's `SovereignSignedViaLocation` converts
 *     the aliased FT-pallet location to Signed(FT account on AH), so the call
 *     (a `Utility.batch_all` of `AssetConversion.swap_exact_tokens_for_tokens`)
 *     withdraws DOT from the FT account and pays dotUSD to the beneficiaries.
 *   - ExpectTransactStatus(Success): a swap that dispatches with an error (e.g. the
 *     pool pays less than `amount_out_min`) would otherwise be swallowed into the
 *     transact-status register and the message reported as processed successfully.
 *     This turns it into a visible `MessageQueue.Processed { success: false }`.
 *
 * The Transact payload is opaque bytes to the XCM decoder, so the treasury-origin
 * nesting (AH Root → send → Transact(Superuser) → dispatch_as → schedule_after →
 * send → this XCM) stays well under MAX_XCM_DECODE_DEPTH, unlike the return leg.
 */
export function buildSwapTickXcm(
  network: NetworkType,
  swapCallEncoded: Binary,
): XcmVersionedXcm {
  const ftLocation = fellowshipTreasuryPalletLocationV5(network);

  return XcmVersionedXcm.V5([
    XcmV5Instruction.AliasOrigin(ftLocation),

    XcmV5Instruction.UnpaidExecution({
      weight_limit: XcmV3WeightLimit.Unlimited(),
      check_origin: undefined,
    }),

    XcmV5Instruction.Transact({
      origin_kind: XcmV2OriginKind.SovereignAccount(),
      call: swapCallEncoded,
      fallback_max_weight: undefined,
    }),

    XcmV5Instruction.ExpectTransactStatus(XcmV3MaybeErrorCode.Success()),
  ]);
}

// ---------------------------------------------------------------------------
// Setup XCM — single combined transfer + DCA.schedule Transact
// ---------------------------------------------------------------------------

/**
 * Build the AH-side outer XCM for setup mode.
 *
 * On AH (sent by Collectives.PolkadotXcm.send with Architects origin; the pallet
 * prepends DescendOrigin([Plurality(Tech,Voice),GeneralIndex(4)])):
 *   - AliasOrigin → Fellowship Treasury pallet (allowed by AH's
 *     FellowshipArchitectsAliases for rank ≥ 4)
 *   - UnpaidExecution (Fellowship entities are in AH's unpaid-execution allow-list)
 *   - WithdrawAsset(DOT total + Hydration fee) from FT pallet account on AH
 *   - InitiateTransfer { preserve_origin: true }:
 *       remote_fees: ReserveDeposit(DOT fee) → PayFees on Hydration
 *       assets:    [ReserveDeposit(DOT total)]
 *       remote_xcm: [DepositAsset → FT sovereign on Hydration, Transact(DCA.schedule)]
 *
 * The auto-generated XCM that arrives on Hydration:
 *   [ReserveAssetDeposited(fee), PayFees(fee),
 *    ReserveAssetDeposited(rest),
 *    AliasOrigin((1,[Parachain(1001),PalletInstance(65)])),
 *    DepositAsset(rest → FT sovereign), Transact(DCA.schedule)]
 */
export function buildSetupXcm(
  network: NetworkType,
  dotTotalPlanck: bigint,
  hydrationFeePlanck: bigint,
  dcaCallEncoded: Binary,
): XcmVersionedXcm {
  if (hydrationFeePlanck <= 0n) {
    throw new Error('hydrationFeePlanck must be > 0 (PayFees needs a non-zero asset)');
  }

  const ftLocation = fellowshipTreasuryPalletLocationV5(network);
  const hydrationParaId = getParachainId(network, 'HYDRATION');

  return XcmVersionedXcm.V5([
    XcmV5Instruction.AliasOrigin(ftLocation),

    XcmV5Instruction.UnpaidExecution({
      weight_limit: XcmV3WeightLimit.Unlimited(),
      check_origin: undefined,
    }),

    XcmV5Instruction.WithdrawAsset([
      {
        id: DOT_ASSET_ID_V5,
        fun: XcmV3MultiassetFungibility.Fungible(dotTotalPlanck + hydrationFeePlanck),
      },
    ]),

    XcmV5Instruction.InitiateTransfer({
      destination: parachainLocationV5(hydrationParaId),
      remote_fees: Enum(
        'ReserveDeposit',
        XcmV5AssetFilter.Definite([
          {
            id: DOT_ASSET_ID_V5,
            fun: XcmV3MultiassetFungibility.Fungible(hydrationFeePlanck),
          },
        ]),
      ),
      preserve_origin: true,
      assets: [
        Enum(
          'ReserveDeposit',
          XcmV5AssetFilter.Definite([
            {
              id: DOT_ASSET_ID_V5,
              fun: XcmV3MultiassetFungibility.Fungible(dotTotalPlanck),
            },
          ]),
        ),
      ],
      remote_xcm: [
        XcmV5Instruction.DepositAsset({
          assets: XcmV5AssetFilter.Wild(XcmV5WildAsset.AllCounted(1)),
          beneficiary: ftLocation,
        }),
        XcmV5Instruction.Transact({
          origin_kind: XcmV2OriginKind.SovereignAccount(),
          call: dcaCallEncoded,
          fallback_max_weight: undefined,
        }),
      ],
    }),
  ]);
}

// ---------------------------------------------------------------------------
// Periodic-return XCM — Collectives → AH → Hydration → AH
// ---------------------------------------------------------------------------

/**
 * Build the AH-side outer XCM for one periodic-return cycle.
 *
 * Each cycle:
 *   - AH alias to FT pallet, withdraw a small DOT amount for Hydration fees
 *   - InitiateTransfer { preserve_origin: true } to Hydration with that DOT as
 *     remote_fees (paid as PayFees on Hydration)
 *   - On Hydration (auto-aliased to FT sovereign): withdraw HOLLAR + DOT-for-AH-fees
 *     from the FT sovereign, then InitiateTransfer back to AH:
 *       remote_fees: ReserveWithdraw(DOT) (DOT's reserve is AH/relay)
 *       assets:    [ReserveDeposit(HOLLAR)] (Hydration is HOLLAR's reserve)
 *       remote_xcm: split deposits to FellowshipTreasury and FellowshipSalary on AH
 *
 * Per-return amount split: treasurySplitPercent% of HOLLAR to Treasury, remainder
 * to Salary. The remainder DepositAsset is constrained to HOLLAR only (Wild
 * AllOf): any leftover DOT after AH-fee execution traps. We avoid bundling DOT
 * with the HOLLAR-to-Salary deposit because Salary is kept alive by USDT (a
 * sufficient asset) with `providers=0` — `pallet-balances` rejects a DOT
 * credit to such an account, which would also fail the HOLLAR transfer in the
 * same instruction.
 *
 * A 0% or 100% split collapses to a single sweeping deposit (Wild AllOf HOLLAR)
 * to the sole beneficiary: we never emit a Definite Fungible(0) leg.
 */
export function buildPeriodicReturnXcm(
  network: NetworkType,
  hollarAmountPerReturn: bigint,
  hydrationFee: bigint,
  ahReturnFee: bigint,
  treasurySplitPercent: number,
): XcmVersionedXcm {
  if (hollarAmountPerReturn <= 0n) {
    throw new Error('Cannot build return XCM: HOLLAR amount must be > 0');
  }
  if (hydrationFee <= 0n || ahReturnFee <= 0n) {
    throw new Error('Both hydrationFee and ahReturnFee must be > 0');
  }

  const ftLocation = fellowshipTreasuryPalletLocationV5(network);
  const assetHubParaId = getParachainId(network, 'ASSET_HUB');
  const hydrationParaId = getParachainId(network, 'HYDRATION');
  const hollarAssetId = hollarAssetIdV5(network);

  const hollarTreasury = (hollarAmountPerReturn * BigInt(treasurySplitPercent)) / 100n;
  const hollarSalary = hollarAmountPerReturn - hollarTreasury;

  // HOLLAR-only Wild filter: sweeps the entire HOLLAR balance to the beneficiary.
  // Any leftover DOT after AH-fee execution traps (see header comment).
  const sweepHollarTo = (beneficiaryId: Uint8Array) =>
    XcmV5Instruction.DepositAsset({
      assets: XcmV5AssetFilter.Wild(
        XcmV5WildAsset.AllOf({
          id: hollarAssetId,
          fun: XcmV2MultiassetWildFungibility.Fungible(),
        }),
      ),
      beneficiary: accountOnAssetHubV5(beneficiaryId),
    });

  // Build the AH-side deposit legs, omitting any beneficiary whose share is zero so
  // we never emit a Definite Fungible(0). A 0%/100% split collapses to a single
  // sweeping deposit; otherwise the Treasury takes a Definite amount and the Salary
  // sweeps the remainder.
  const deposits =
    hollarTreasury > 0n && hollarSalary > 0n
      ? [
          XcmV5Instruction.DepositAsset({
            assets: XcmV5AssetFilter.Definite([
              {
                id: hollarAssetId,
                fun: XcmV3MultiassetFungibility.Fungible(hollarTreasury),
              },
            ]),
            beneficiary: accountOnAssetHubV5(FELLOWSHIP_TREASURY_ID),
          }),
          sweepHollarTo(FELLOWSHIP_SALARY_ID),
        ]
      : hollarSalary === 0n
        ? [sweepHollarTo(FELLOWSHIP_TREASURY_ID)]
        : [sweepHollarTo(FELLOWSHIP_SALARY_ID)];

  return XcmVersionedXcm.V5([
    XcmV5Instruction.AliasOrigin(ftLocation),

    XcmV5Instruction.UnpaidExecution({
      weight_limit: XcmV3WeightLimit.Unlimited(),
      check_origin: undefined,
    }),

    XcmV5Instruction.WithdrawAsset([
      {
        id: DOT_ASSET_ID_V5,
        fun: XcmV3MultiassetFungibility.Fungible(hydrationFee),
      },
    ]),

    XcmV5Instruction.InitiateTransfer({
      destination: parachainLocationV5(hydrationParaId),
      remote_fees: Enum(
        'ReserveDeposit',
        XcmV5AssetFilter.Definite([
          {
            id: DOT_ASSET_ID_V5,
            fun: XcmV3MultiassetFungibility.Fungible(hydrationFee),
          },
        ]),
      ),
      preserve_origin: true,
      assets: [],
      remote_xcm: [
        // Origin here is FT sovereign on Hydration (auto-AliasOrigin).
        // Asset list sorted by location: DOT (Here) before HOLLAR (X2(...)).
        XcmV5Instruction.WithdrawAsset([
          {
            id: DOT_ASSET_ID_V5,
            fun: XcmV3MultiassetFungibility.Fungible(ahReturnFee),
          },
          {
            id: hollarAssetId,
            fun: XcmV3MultiassetFungibility.Fungible(hollarAmountPerReturn),
          },
        ]),
        XcmV5Instruction.InitiateTransfer({
          destination: parachainLocationV5(assetHubParaId),
          remote_fees: Enum(
            'ReserveWithdraw',
            XcmV5AssetFilter.Definite([
              {
                id: DOT_ASSET_ID_V5,
                fun: XcmV3MultiassetFungibility.Fungible(ahReturnFee),
              },
            ]),
          ),
          preserve_origin: false,
          assets: [
            Enum(
              'ReserveDeposit',
              XcmV5AssetFilter.Definite([
                {
                  id: hollarAssetId,
                  fun: XcmV3MultiassetFungibility.Fungible(hollarAmountPerReturn),
                },
              ]),
            ),
          ],
          remote_xcm: deposits,
        }),
      ],
    }),
  ]);
}
