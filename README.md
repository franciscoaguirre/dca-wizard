# DCA Wizard

A React application for creating governance proposals for Dollar Cost Averaging (DCA) treasury operations on Polkadot.

## Overview

The DCA Wizard generates a referendum proposal that converts DOT into a stablecoin
over time for the Polkadot Fellowship, from either the main Treasury or the
Fellowship sub-treasury. Two targets are supported:

- **HOLLAR (Hydration)** — sends DOT to the Fellowship Treasury's sovereign on
  Hydration, schedules a `DCA.schedule` there, and periodically returns the HOLLAR
  to Asset Hub with a configurable split to the Fellowship Treasury and Salary accounts.
- **dotUSD (Asset Hub)** — dotUSD (pallet-assets id 7873) is not listed on
  Hydration, so the DCA runs as periodic swaps on Asset Hub's DOT/dotUSD
  AssetConversion pool. A task on the Collectives scheduler sends one XCM per tick
  that swaps as the Fellowship Treasury account and pays the dotUSD straight to the
  Treasury and Salary accounts; there is no return leg. Each swap's minimum output
  is fixed at proposal time (50% below the pool price), and the per-tick size is
  capped relative to the pool's DOT reserve.

## Features

- **Multi-step Wizard**: Intuitive form → preview → submit flow
- **Network Support**: Both Polkadot mainnet and Paseo testnet
- **Configurable Parameters**:
  - DOT amount allocation
  - Target stablecoin (HOLLAR on Hydration, dotUSD on Asset Hub)
  - DCA frequency and duration
  - Slippage tolerance (Hydration) / pool-depth gating (Asset Hub)
  - Return schedule (HOLLAR) and beneficiary split ratios
- **Real-time Validation**: Form validation with instant feedback
- **Proposal Preview**: Detailed review of the complete strategy before submission
- **Automatic Calculations**: Estimates trades, output, and fees

## Tech Stack

- **React 19** + **Vite** + **TypeScript**
- **polkadot-api** for blockchain interactions
- **Tailwind CSS** for styling
- **@scure/base** and **@noble/hashes** for address encoding

## Project Structure

```
src/
├── api/
│   ├── constants.ts         # Chain IDs, accounts, assets, timing
│   ├── chains.ts            # Chain configurations
│   └── clients/             # Chain client setup
│       ├── dotAh.ts         # Asset Hub client
│       └── hydration.ts     # Hydration client
├── governance/
│   ├── builder.ts           # Main proposal builder
│   ├── xcm-messages.ts      # XCM V4 construction
│   ├── dca-setup.ts         # DCA scheduling logic
│   └── periodic-return.ts   # Return with split logic
├── DcaWizard/
│   ├── DcaWizard.tsx        # Container component
│   ├── DcaWizardForm.tsx    # Configuration form
│   ├── ProposalPreview.tsx  # Review component
│   ├── SubmitProposal.tsx   # Submission flow
│   └── use-wizard-state.ts  # State management hook
├── components/ui/           # Reusable UI components
└── lib/                     # Utilities
```

## Getting Started

### Installation

```bash
npm install
```

### Development

```bash
npm run dev
```

Open [http://localhost:5173](http://localhost:5173) in your browser.

### Build

```bash
npm run build
```

### Dry run on a fork (dotUSD)

The preview step can dry-run a dotUSD proposal on a chopsticks fork of
Collectives + Asset Hub. A small server (`server/`) forks both chains per session,
enacts the call with its real origin (Architects on Collectives, or Root on Asset
Hub for the treasury origin), and the wizard drives it:

- **Next tick / Run 5 ticks** run the scheduled swaps. Each tick is moved to the
  next fork block, so no 300-block waits.
- **Jump to last tick** runs the final run and confirms the task leaves the agenda.
- **Pool price −10% / −60%** moves the DOT/dotUSD price to show what a tick does
  below its floor.
- **Reset** rewinds both chains to just after enactment.

The panel checks the fork's results against the form: period, tick count, split,
floors, funding, and termination. It also shows balances, the pool, every tick, and
the chain events.

```bash
npm run dry-run-server   # http://localhost:8210, forks on demand (~0.5 GB each)
npm run dev              # the Vite dev server proxies /dry-run and /healthz to it
npm run test:dry-run     # headless end-to-end check (add --origin treasury)
```

The panel picks its server at run time: **This computer** (`http://localhost:8210`,
what `npm run dry-run-server` listens on) or **Another server** with any URL. The
choice is saved in the browser, so the same build (including the GitHub Pages one)
works against a local or a deployed server. `VITE_DRY_RUN_URL`, if set at build
time, only pre-fills the other-server URL.

A deployed server must list the wizard's origin in `ALLOWED_ORIGINS` and be served
over https/wss when the wizard is on https. A local server allows any origin by
default; Chrome may ask once for permission to let the site reach your local network.
Server settings are environment variables (`PORT`, `ALLOWED_ORIGINS`, `MAX_SESSIONS`,
`SESSION_IDLE_MS`, `SESSION_MAX_MS`, `CHOPSTICKS_DB_DIR`); see `server/config.ts`.

## Configuration

### Network Constants

All network-specific constants are defined in `src/api/constants.ts`:

- **Parachain IDs**: Asset Hub (1000), Hydration (2034), Collectives (1001)
- **Asset IDs**: DOT, USDT, USDC and dotUSD (7873) on Asset Hub; DOT and HOLLAR (222) on Hydration; `TARGET_ASSETS` maps each target to its venue and decimals
- **Account Addresses**: Treasury, Fellowship Treasury, Fellowship Salary
- **Timing**: Block time (6s), blocks per day (14,400)

### Default Values

Default DCA parameters in `src/api/constants.ts`:

- DCA Frequency: 100 blocks (~10 minutes)
- DCA Duration: 30 days
- Slippage: 1%
- Return Frequency: 1 day
- Number of Returns: 30
- Treasury Split: 70% / 30%

## Implementation Status

### ✅ Completed

- Core constants and network configuration
- Chain client setup for Asset Hub and Hydration
- XCM V4 message builders for all operations
- DCA setup transaction logic
- Periodic return with automatic split logic
- Complete proposal builder
- Form state management with useReducer
- All UI components (Form, Preview, Submit)
- Real-time validation and calculations
- Responsive design with Tailwind CSS

### 🚧 To Be Implemented

1. **Chain Descriptors**: Generate with `papi` CLI
   ```bash
   papi add dot -n polkadot
   papi add dot-asset-hub -n asset-hub
   papi add hydration -n hydration
   ```

2. **Wallet Integration**: ReactiveDot or polkadot-api wallet connection
   - Connect to Talisman/Subwallet/PolkadotJS
   - Account selection
   - Transaction signing

3. **Actual Call Encoding**:
   - `encodeDcaScheduleCall` needs Hydration chain API
   - `encodeBatchCall` needs Asset Hub chain API
   - Preimage creation for large calls

4. **Submission Logic**:
   - Build and sign Referenda.submit transaction
   - Monitor for finalization
   - Extract referendum ID from events

5. **Price Feed Integration**:
   - Fetch real-time DOT price from Hydration oracle or API
   - Update estimates dynamically

6. **Testing**:
   - Unit tests for calculation functions
   - Integration tests with Chopsticks
   - Testnet deployment (Paseo)

## Transaction Flow

### High-Level Flow

```
HOLLAR (Hydration)
Governance Proposal (Referendum)
└─> Utility.batch_all [
      1. Treasury Spend: DOT → Fellowship Treasury account on Asset Hub (treasury origin only)
      2. Setup: DOT → Hydration + DCA.schedule (DOT → HOLLAR) in one XCM
      3. Schedule Periodic Returns: HOLLAR → Asset Hub (split 70/30)
    ]

dotUSD (Asset Hub)
Governance Proposal (Referendum)
└─> [Treasury Spend (treasury origin only)] +
    Scheduler.schedule_after(periodic) → PolkadotXcm.send(Asset Hub,
      [AliasOrigin(FT pallet), UnpaidExecution,
       Transact(batch_all[swap DOT → dotUSD to Treasury, swap DOT → dotUSD to Salary]),
       ExpectTransactStatus(Success)])
```

### Detailed Operations

1. **Treasury Spend** (`Utility.dispatch_as` with treasury origin)
   - XCM: `WithdrawAsset` + `PayFees` + `DepositReserveAsset`
   - Sends DOT to Collectives sovereign account on Hydration

2. **DCA Setup** (`Scheduler.schedule_after` - one-time, after 100 blocks)
   - XCM: `WithdrawAsset` + `BuyExecution` + `AliasOrigin` + `Transact`
   - Executes `DCA.schedule` on Hydration

3. **Periodic Returns** (`Scheduler.schedule_after` with `maybe_periodic`)
   - XCM: `WithdrawAsset` + `AliasOrigin` + `InitiateReserveWithdraw`
   - Two `DepositAsset` instructions for 70/30 split

## Key Features

### Automatic Split

The periodic return XCM uses two `DepositAsset` instructions:
1. First deposits 70% to Fellowship Treasury
2. Second deposits remaining 30% to Fellowship Salary

This ensures automatic splitting without manual intervention.

### Sovereign Account Derivation

The Collectives parachain's sovereign account on Hydration is calculated as:
```
blake2_256("para" + encode(1001))
```

This account is used as the owner for DCA operations.

### Fee Management

- Initial transfer: ~0.1 DOT
- DCA setup: ~0.05 DOT per schedule
- Periodic returns: ~0.1 DOT per return
- 10% buffer added for safety

## Development Notes

### XCM Compatibility

- Asset Hub supports XCM V5
- Hydration may only support XCM V4
- Solution: Use V4 messages, wrap in V5 where needed

### Address Encoding

Uses the same approach as polkadot-api:
- `@scure/base` for base58 encoding/decoding
- `@noble/hashes/blake2` for checksums
- Full SS58 address validation

### State Management

The wizard uses `useReducer` for complex form state:
- Input values and validation
- Touched fields tracking
- Real-time proposal building (debounced 500ms)
- Multi-step navigation

## Contributing

1. Fork the repository
2. Create a feature branch
3. Make your changes
4. Test thoroughly (especially XCM logic!)
5. Submit a pull request

## Resources

- [Polkadot API Docs](https://papi.how)
- [XCM Format](https://wiki.polkadot.network/docs/learn-xcm)
- [Hydration DCA Pallet](https://docs.hydration.net/)
- [OpenGov on Polkadot](https://wiki.polkadot.network/docs/learn-polkadot-opengov)

## License

MIT

## Disclaimer

This is a prototype implementation. Always test on testnet (Paseo) before submitting mainnet proposals involving real funds.
