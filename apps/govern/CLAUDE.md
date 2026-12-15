# Govern app – CLAUDE.md

Guidance for working on the **Govern** app in this repo.

## Purpose

Olas governance: **voting**, **veOLAS**, **proposals**, **donations**, and **vote delegation**. Users connect a wallet to view proposals, vote, delegate voting power, and manage veOLAS (approve, lock, etc.).

## Port

**3004**

## Stack

- **Wallet**: RainbowKit (over Wagmi). See `context/Web3ModalProvider.tsx` (filename kept pending a cross-app rename), `components/Login/`, `components/Contracts/`, `components/Donate/`, `components/Proposals/`, `components/VeOlas/`.
- **State**: Redux (`store/`).
- **Key libs**: `util-constants`, `util-functions`, `util-contracts`, `ui-theme`, `ui-components`, `util-prohibited-data`, `common-contract-functions`, `common-middleware`, `util-ssr`.

## Env / backends

- **Governor subgraph**: `NEXT_PUBLIC_GOVERNOR_SUBGRAPH_URL`
- RPCs and Wallet Project ID for RainbowKit (WalletConnect Cloud projectId — required by `getDefaultConfig`).
- **Tenderly virtual testnet** (for testing lock/vote without real ETH): set `NEXT_PUBLIC_IS_CONNECTED_TO_TEST_NET=true` and `NEXT_PUBLIC_MAINNET_TEST_RPC=<tenderly-rpc-url>` (Preview scope only). `libs/util-constants/src/lib/rpcUrls.ts` routes mainnet RPC traffic through the fork when these are set.

## Structure

- `pages/` – Next.js routes.
- `components/` – Contracts (MyVotingWeight, EditVotes, RevokePower), Donate, Proposals, Epoch, VeOlas, Login, Layout (Balance).
- `hooks/` – e.g. `useFetchBalances`, `useFetchUserVotes`, `useClaimStakingIncentivesBatch`.
- `store/`, `context/`, `common-util/` (e.g. `resetState`).

## Commands

- Serve: `yarn nx run govern:serve`
- Build: `yarn nx run govern:build`
- Test: `yarn nx test govern`
- Lint: `yarn nx lint govern`

## Staking Incentives Claiming

Staking incentives are claimed via the `Dispenser.claimStakingIncentivesBatch` contract on mainnet. The flow is:

1. Discovery and plan (historical, cursor-ordered):
   - `common-util/config/dispenser.ts` supplies the mainnet Dispenser address, ABI and chain ID for reads and transactions.
   - `common-util/functions/historical-claim-reads.ts` — `readClaimPlanInputs`: live `epochCounter`, `maxNumClaimingEpochs` and `maxNumStakingTargets`; every current **and removed** VoteWeighting nominee (minus the retainer), with its cursor (`mapLastClaimedStakingEpochs`) and removal epoch (`mapRemovedNomineeEpochs`); each chain's withheld OLAS. A removed nominee is claimable for `[cursor, min(removalEpoch, epochCounter))`.
   - Each target's **whole** range is quoted with the Dispenser's own `calculateStakingIncentives`, in chunks of `QUOTE_CHUNK_EPOCHS`. Each chunk is one simulated Multicall3 call: read the cursor, checkpoint, then `calculateStakingIncentives(n)` for n = 1..chunk. Consecutive differences give each epoch's effect (`effectsFromPrefixes`). A chunk after the first overrides the cursor's storage slot (`cursorSlotOf`: mapping slot 5 of the DispenserProxy, verified against source and live) with an `eth_call` state override; the cursor read in the same call proves the override applied. An RPC that ignores overrides, a revert, or a failed read leaves the target with an `incompleteReason`.
   - `common-util/functions/historical-claim-plan.ts` — `buildClaimPlan`.
     - A target is planned up to its last epoch with a payment or a return, with the earlier zero-effect epochs it must pass. Trailing and wholly zero-effect ranges are left out.
     - A target's final window is shortened to end at that last epoch. Targets needing different windows go in different transactions.
     - **Unverified targets are never planned**: they are listed with their reason, so no step in the send path rests on an incomplete quote.
     - Withheld OLAS covers each chain's incentives first and is returned to inflation (`withheldReturns`), consumed in step order.
     - A shared zero-weight refund is counted once, for the first window that processes it.
   - Cursors, bounds and own-claim confirmations are keyed by `nomineeKey(chainId, address)` (`common-util/functions/nominee-key.ts`), never by address alone.
   - `hooks/useClaimableNomineeBatches.ts` — react-query wrapper.
     - Applies recorded own claims (`ownClaimedThrough`) to a lagging read.
     - `refetchClaimableBatches()` re-reads everything and reports a `CursorChange`.
     - A failed read throws or shows an error; it never reads as "nothing to claim".
2. `common-util/functions/staking-incentives-claim.ts` — `quoteChainClaims` / `prepareClaim(batch, account, numClaimedEpochs)`.
   - Per target, the quote reads the cursor and returns the epoch range, incentive and return. A zero-weight refund shared within the batch is counted once (`dedupeZeroWeightReturns`, as the contract marks it refunded between targets).
   - Per chain it returns the withheld credit used.
   - `prepareClaim` quotes, simulates the exact claim, and estimates gas at one mainnet block. It returns `fees`: ETH value, gas, and the gas-fee bound from `estimateFeesPerGas`.
   - The quote is checkpoint-aware. Value: only an Orbit chain that sends a message attaches value (rule on `quoteChainClaims`).
   - A reverting quote sub-call is `QuoteCallRevertedError`.
3. `hooks/useClaimStakingIncentivesBatch.ts` — two clicks, and nothing reaches the wallet unseen.
   - `prepareClaimForStep(step)` simulates and exposes `prepared`: a `PreparedSummary` (`summarizePrepared`) plus its `differences` from the reviewed plan step (`diffClaim`: targets, epochs, incentives, returns, withheld credit). Nothing is sent.
   - `confirmPreparedClaim()` re-simulates right before the wallet. Any difference from the confirmed summary, or a higher ETH value, sends nothing: the new summary is shown for a renewed confirmation (`confirmation-required`). A lower value is accepted. A final live cursor check withholds the wallet request if any target advanced during preparation.
   - `common-util/functions/dispenser-availability.ts` reads staking-claim availability from the Dispenser and its Treasury at the same block.
   - `hooks/useStakingClaimAvailability.ts` polls those flags and keeps the newest result in the shared query cache. Preparation checks availability before simulating. The final read compares the pause flags and cursors at one latest block under the wallet lock. A newer pause or failed read withholds the wallet request.
   - A simulation revert refreshes the plan. A `concurrent` change **stops for review** (`claims-changed`, or `nothing-to-claim`): nothing is rebuilt and sent automatically.
   - `discardPreparedClaim()`, closing the modal, or unmounting drops a preparation in flight.
   - A confirmed claim records `claimedThroughOfPrepared(summary)` (each window's end), then the plan is refreshed.
   - Claims in flight are kept per account in `pendingClaims`. A sent claim carries its expected cursor advances for receipt handling. A receipt or proof that the transaction's sender nonce is consumed at the safe block clears the guard. If the receipt wait expires, the hash still blocks further sends and the receipt lookup continues when the modal is open. An on-chain cursor can be advanced by other callers.
   - `common-util/functions/shared-wallet-request.ts` guards claims and retains with the same browser lock per account.
   - `common-util/functions/transaction-record.ts` validates stored hashes, sender addresses and nonces.
   - `hooks/useSharedWalletRequest.ts` keeps the controls in sync with the current account’s wallet request across tabs.
   - **Across tabs**: claims and `retain()` take the same browser lock per account before opening the wallet. A local storage entry is written before dispatch and stays until the receipt or the sender's safe nonce proves the request has settled. A second tab can check that entry. A hashless or unreadable request can only be cleared after checking the wallet and acquiring its lock. An identifiable transaction hash stays protected even if its metadata is damaged.
   - **Reloads**: `store/persist.ts` applies per-request and per-nominee changes to the latest shared storage inside a browser lock. A stale tab cannot replace another tab's pending transaction with its own snapshot. `preparing` is omitted, `waiting` becomes `unconfirmed`, and `sending` stays guarded. Valid hashes with damaged metadata stay unconfirmed. When the entire snapshot is unreadable, signing is blocked. The recovery control backs up that snapshot before resetting it after the user checks their wallets.
   - The plan refresh reuses complete historical quotes for up to one minute when the nominee bounds and chain processor are unchanged. Zero-weight quotes are always refreshed, and the selected transaction is re-quoted and simulated at confirmation. A read-only probe against the deployed production mainnet transport confirmed the cursor stateDiff at block 26550327.
   - **Recovery**: for a pending hash, the wallet's original signed transaction can verify `{from, nonce}` locally by matching its hash. The browser stores only the verified identity. A receipt or a consumed nonce at Ethereum's safe block can clear the guard. For a Safe, the user can provide the Ethereum execution hash and the app checks for a matching execution event emitted by that Safe. After five minutes, a user can explicitly stop tracking a hash that a new RPC lookup still cannot find. This does not cancel the wallet request or send another transaction.
4. `components/Donate/ClaimStakingIncentivesModal.tsx` + `ClaimPlanPreview.tsx`.
   - `ClaimAvailabilityAlert.tsx` shows why a claim is paused or why availability could not be verified.
   - The modal previews incentives, returns (including withheld credit) and transactions, and explains each contract's cursor advances (`describeTargetPlan`).
   - Unverified contracts are listed outside the executable plan. An empty plan with unverified quotes shows that no verified claim is ready.
   - "Simulate the next transaction" prepares the first step. `PreparedClaimPanel` shows each target's epochs and effects, withheld credit, ETH attached, gas and the fee bound, and lists every difference (`describeDifference`) before "Confirm and open wallet".

### retain()

`common-util/functions/retain.ts` + `hooks/useRetain.ts` + `components/Donate/RetainStakingIncentives.tsx` (Epoch page, enabled only with `NEXT_PUBLIC_ENABLE_GOVERN_RETAIN=true`).

- `retain()` returns the retainer's share of `[cursor, min(cursor + maxNumClaimingEpochs, epochCounter))` to staking inflation. `computeRetainReturn` skips refunded epochs, uses the full staking incentive when total weight is zero, and divides the weighted sum by 1e18 once per call.
- Every unprocessed epoch is read, so the eligible range and its total are complete.
- It has **no pause check** (verified source). `getRetainAvailability` is its own: unverified on a failed read; unavailable without a cursor, with nothing left, or (for a non-zero return) before activation (`Tokenomics.dispenser()`).
- `useRetain` simulates `retain()`, then re-reads the cursor and expected return **right before dispatch**. If either changed, nothing is sent, `revision` holds the shown and revised next transaction, and the UI shows both.
- A send records `expected` (window and return) in `pendingRetains`, persisted across reloads. The receipt, immediate or late, is **reconciled**: the `Retained` amount and the re-read cursor are compared with `expected` (`matches`).
- Closing the modal cancels an in-progress preparation. Once a wallet request goes out, receipt handling continues. Pending hashes block further sends even if the cursor advances.

### Pause handling (Dispenser)

The Dispenser (`DISPENSER.addresses[1]`) applies the following pause rules. Govern checks staking claim availability in `common-util/functions/dispenser-availability.ts`.

- Staking claims (`claimStakingIncentivesBatch`, and the single-target `claimStakingIncentives`) revert while `Dispenser.paused()` is `StakingIncentivesPaused` (2) or `AllPaused` (3).
- Developer reward claims (`claimOwnerIncentives`) revert while it is `DevIncentivesPaused` (1) or `AllPaused` (3). Govern does not expose them; Build and Marketplace do.
- Every claim also reverts while the Treasury the Dispenser points to (`Dispenser.treasury()`, read on chain, not the `TREASURY` constant) has `paused() == 2` (1 is unpaused).
- `retain()` has no pause check.

`checkStakingClaimAvailability` never throws: a failed read, or a value outside the known ranges, is `unverified`, shown as "Unable to verify availability". It is never treated as available.

`readPauseReadings` reads `Dispenser.paused()`, `Dispenser.treasury()` and that Treasury's `paused()` at one block (`getBlock` first, then every read with `blockNumber`), so the Treasury flag always belongs to the Treasury bound at that block. Each result carries `observed` (`seq`, assigned when the check starts, plus the block read). `isNewerObservation` orders results by block when both have one, else by start order.

- `hooks/useStakingClaimAvailability.ts` — react-query wrapper (one shared query key). The open button reads it once (and on window focus); the modal polls every `AVAILABILITY_POLL_MS` so a pause that lands while it is open disables the claim. The query's cache write and `recordAvailability` (used for the pre-wallet result) both keep the newest observation, so a slow, older poll never overwrites a newer paused or unverified result.
- `components/Donate/ClaimAvailabilityAlert.tsx` — explains why the claim is disabled (paused, with the cause; or unverified).
- `useClaimStakingIncentivesBatch` checks availability before simulating, and again in the final validation under the wallet lock (at the same latest block as the cursor check). A paused or unverified result, or a newer non-available result in the shared query, reports an `unavailable` notice ("Claim held") instead of opening the wallet. Closing the modal drops any preparation in flight.
- Tests: `common-util/functions/dispenser-availability.spec.ts`, `hooks/useStakingClaimAvailability.spec.tsx`, `hooks/useClaimStakingIncentivesBatch.spec.tsx`, `components/Donate/ClaimStakingIncentivesModal.spec.tsx`, `components/Donate/ClaimStakingIncentives.spec.tsx`.

### Arbitrum Bridge Payload (Orbit chains)

Unlike other L2 chains (which use `0x` bridge payload and zero value), chains served by `ArbitrumDepositProcessorL1` — Arbitrum One (42161) and Robinhood Chain (4663, an Arbitrum Orbit rollup) — require a proper bridge payload and ETH value for L1→L2 message passing via retryable tickets. `ORBIT_CHAIN_IDS` / `isOrbitChainId` in `common-util/functions/arbitrum-bridge.ts` is the list; `quoteChainClaims` estimates one payload per Orbit chain that sends a message.

- `common-util/functions/arbitrum-bridge.ts` — `getArbitrumBridgePayload` computes the bridge payload and the message and token costs separately using `@arbitrum/sdk` (v4, uses ethers v5 internally via `ethers-v5` alias). Robinhood Chain is not shipped by the SDK, so its core bridge contracts (bridge/inbox/outbox/rollup/sequencerInbox on mainnet) are registered lazily via `registerCustomArbitrumNetwork` before the first estimate.
- `quoteChainClaims` reads `Dispenser.mapChainIdDepositProcessors(chainId)` once per chain and passes it to the helper. A zero processor (governance has not wired the chain yet) fails the quote with an error naming the chain, which the claim modal shows.
- Govern claims against the new Dispenser (`0x78Bd94F48CAe623CC74828eCbFEBE3bDF428D83D`) and VoteWeighting (`0xe8748e2CE2a4621425499bd26Aa8EF95Cf0C0730`), the shared `DISPENSER` / `VOTE_WEIGHTING` constants in `libs/util-contracts` that Launch and Bond also read. Its Orbit routes are Arbitrum One `0xFBB25d10a2Cd2c28403F6edb1D25C27F7Da60656` -> `0x820ca542d5876FDEf240584F6f3924852D527FED` and Robinhood `0xCd4dDd34C7a5C3dA5E9361ceDC8b6fa04b40f22E` -> `0x90b8E448cA219C01e1516D11Aa49442674855c94` (DepositProcessorL1 -> TargetDispenserL2). The code still reads each processor from `mapChainIdDepositProcessors` and never hard-codes one; the specs mock these addresses. Until the activation proposal executes, staking claims on this Dispenser are paused.
- The bridge payload encodes parameters for `ArbitrumDepositProcessorL1._sendMessage`. Gas parameters are estimated via `@arbitrum/sdk` with 30% safety buffers.
- Contract references: [`ArbitrumDepositProcessorL1.sol`](https://github.com/valory-xyz/autonolas-tokenomics/blob/main/contracts/staking/ArbitrumDepositProcessorL1.sol), [`DefaultDepositProcessorL1.sol`](https://github.com/valory-xyz/autonolas-tokenomics/blob/main/contracts/staking/DefaultDepositProcessorL1.sol).
- Tests: `common-util/functions/arbitrum-bridge.spec.ts`, `store/govern.spec.ts`, `store/persist.spec.ts`, `common-util/functions/claim-batches.spec.ts`, `common-util/functions/historical-claim-plan.spec.ts`, `common-util/functions/historical-claim-reads.spec.ts`, `common-util/functions/retain.spec.ts`, `hooks/useRetain.spec.tsx`, `components/Donate/RetainStakingIncentives.spec.tsx`, `common-util/functions/staking-incentives-claim.spec.ts`, `hooks/useClaimStakingIncentivesBatch.spec.tsx`, `hooks/useClaimableNomineeBatches.spec.tsx`, `components/Donate/ClaimStakingIncentivesModal.spec.tsx`, `common-util/functions/dispenser-availability.spec.ts`, `hooks/useStakingClaimAvailability.spec.tsx`, and `common-util/functions/shared-wallet-request.spec.ts`. The wallet recovery controls are `PendingWalletRecovery.tsx` and `UnreadableWalletRecovery.tsx`.

## Proposal deep-linking

Individual on-chain proposals are shareable via `/proposals?proposalId=<proposalId>`:

- `components/Proposals/ProposalsList.tsx` reads `query.proposalId`, expands that row, and scrolls it into view (each row is anchored with `id="proposal-<proposalId>"` via `onRow`). Note the subgraph sets entity `id === proposalId`, so the table's `rowKey="id"` matches the `expandedRowKeys` (which use `proposalId`).
- `components/Proposals/ProposalDetails.tsx` exposes a **Copy link** button that writes the absolute URL to the clipboard.
- SEO: `/proposals?proposalId=...` is a deep-link variant of `/proposals`, not a distinct page. `components/Meta.tsx` emits `<link rel="canonical">` from `pageUrl` (query-string-free), so query-param variants consolidate onto the canonical `/proposals` URL instead of being flagged as duplicate titles.

## Proposal execution ETA

A queued proposal sits in the timelock until it can be executed:

- `hooks/useProposalEta.ts` reads `GovernorOLAS.proposalEta(proposalId)` (mainnet), which returns the executable timestamp (0 when not queued). It's only enabled while a proposal is queued (`isQueued && !isExecuted && !isCancelled`).
- `components/Proposals/ProposalDetails.tsx` shows an **Executable** field for queued proposals: the full date plus the time remaining (`in 1d 2h 3m`, or `ready to execute` once the ETA has passed), formatted via `formatDuration` in `common-util/functions/time.ts`.

## Footer contracts (per tab)

`components/Layout/Footer/index.tsx` shows different contract links depending on the route: the **/proposals** page links **GovernorOLAS** + veOLAS, while the other (voting) tabs link **VoteWeighting** + veOLAS.

## Contracts page rendering (`/contracts`)

`getStaticProps` pre-renders the staking-contract table via `fetchGovernContracts()` and
revalidates every 5 minutes (ISR), so the rows ship as HTML rather than `No data`.

- **ISR, not `getServerSideProps`.** PR #350 moved this page to client-only because per-request
  SSR hung serverless workers on slow RPCs. `/epoch` already uses this pattern.
- The snapshot is passed down as a prop (`ContractsPage` -> `ContractsList`), *not* dispatched
  into Redux from a `useEffect`. An earlier attempt did the latter, which runs only after mount
  and so left the server HTML empty — the exact problem this is meant to fix.
- `ContractsList` renders `stakingContracts` from the store once populated, falling back to
  `initialContracts` before then, and suppresses the loading spinner while the snapshot is showing.
- **Never let this page render `No data`.** The table's `locale.emptyText` describes what the
  table lists instead.
- **Failure semantics matter.** `createSnapshotGetStaticProps` (in `libs/util-ssr`) rethrows when
  a *revalidation* fails, so Next keeps serving the last good page. Returning empty props instead
  looks safe but is a successful render to Next: it caches the empty result and overwrites the
  working table. Failures during the *build* are swallowed, because a throw there fails the whole
  build and there is no previous page to fall back to.
- **Published figures carry scope and an as-of time**, per the Phase 1 standard. Pre-rendered HTML
  is read long after it was generated, so a hidden (`.sr-only`) line states what the table counts
  and when the snapshot was taken. Hidden, not visible — the visible design is unchanged.
- **The ISR fetch needs a raised `maxDuration`.** `pages/contracts.tsx` exports
  `config = { maxDuration: 120 }` and the in-code timeout is 90 s. 45 s was not enough: the fan-out measured ~36 s on one run and then
  exceeded 45 s on the next, which in production means intermittently shipping the fallback
  instead of the table. Vercel's default function duration is well below this, so the platform
  would cut the fetch short without that file.
- The blob cache's storage logic lives in `libs/util-functions/src/lib/contractCacheStore.ts`,
  shared with the other app. Only the prefix, token and payload shape differ. The *data* is not
  shared: operate and govern cache different shapes (govern reads 13 contract fields, operate 6,
  and they disagree on whether `maxNumServices` is a string or a number), so sharing one store
  would need both fetchers and schemas unified first.
- **Guarded by tests, not just by review.** `*.prerender.spec.tsx` asserts the table renders rows
  from `initialContracts` and never renders a bare `No data`; both run in CI. `yarn
  check:served-text <app>` makes the same assertions against real built HTML after `nx build`.
- Keeping the fetch inside the ISR budget needed two things: the mainnet client uses
  `batch: { multicall: true }` plus `http(url, { batch: true })` (one
  `nomineeRelativeWeightWrite` eth_call per nominee, twice over, is ~100 round trips), and
  `fetchMetadataForNominees` reads the Vercel Blob cache first and writes through on a miss, the
  same two-phase path as `/api/contracts/batch`. Resolving metadata straight from chain + IPFS
  took ~70 s on its own.

## Notes

- Voting and delegation logic depends on governor contracts and subgraph; ensure correct chain and subgraph URL.
- Balance and vote displays are wallet/contract-driven.
- Quorum column: for settled/started proposals the displayed quorum equals on-chain `GovernorOLAS.quorum(startBlock)` (3% of veOLAS `getPastTotalSupply` at the snapshot block = creation + `votingDelay`, ~1.8 days). For not-yet-started proposals `hooks/useProposals.ts` shows an **approximate** value computed at the current block (prefixed `~`), identical across all pending proposals. `useBlock({ chainId: mainnet.id })` there is pinned to mainnet, so the `block.number` vs `startBlock`/`endBlock` comparisons (and the approximation) are correct regardless of the wallet's connected chain. When the on-chain quorum is unavailable (subgraph `null` and the backfill `quorum()` read returns nothing — e.g. a never-finalized legacy proposal or a transient RPC failure), `quorum` stays `null`; the column renders `0` and `isQuorumReached` treats it as not reached.
