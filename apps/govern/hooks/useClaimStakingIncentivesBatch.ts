import { useEffect, useRef, useState } from 'react';
import { useStore } from 'react-redux';
import { getPublicClient, writeContract } from '@wagmi/core';
import {
  type Address,
  type Hex,
  type ReplacementReason,
  type TransactionReceipt,
  WaitForTransactionReceiptTimeoutError,
} from 'viem';
import { useAccount } from 'wagmi';

import {
  type PendingClaim,
  type PendingClaimStatus,
  recordOwnClaims,
  recordTransactionIdentity,
  setPendingClaim,
} from 'store/govern';
import { type RootState, useAppDispatch, useAppSelector } from 'store/index';
import { MAINNET_CHAIN_ID } from 'common-util/constants/chains';
import { wagmiConfig } from 'common-util/config/wagmi';
import {
  type ClaimError,
  areClaimCursorsCurrent,
  getUnclaimedReason,
  isContractRevert,
  prepareClaim,
  toClaimError,
} from 'common-util/functions/staking-incentives-claim';
import {
  type ClaimDifference,
  type ClaimableBatchesRefresh,
  type ClaimStep,
  type Cursors,
  type PreparedSummary,
  claimedThroughOfPrepared,
  diffClaim,
  summarizePrepared,
} from 'common-util/functions/claim-batches';
import {
  readTransactionIdentity,
  readTransactionResolution,
} from 'common-util/functions/pending-transaction';

import {
  clearUnansweredWalletRequest,
  recordSharedWalletTransaction,
  sendGuardedWalletRequest,
  settleSharedWalletRequest,
} from 'common-util/functions/shared-wallet-request';

import type { ObservedAvailability } from 'common-util/functions/dispenser-availability';

import { useSharedWalletRequest } from './useSharedWalletRequest';

/** Long enough for a congested mainnet; past it the tx is reported as still pending, not resent. */
export const RECEIPT_TIMEOUT_MS = 20 * 60 * 1000;
/** How often an unconfirmed claim's receipt is looked up again while the modal is open. */
export const PENDING_RECEIPT_POLL_MS = 15 * 1000;

/**
 * Source of each claim's run (see `PendingClaim`). Seeded from the clock, so a run never repeats
 * one persisted before a reload.
 */
let lastClaimRun = 0;
const nextClaimRun = () => {
  lastClaimRun = Math.max(lastClaimRun + 1, Date.now());
  return lastClaimRun;
};

const NO_PENDING_CLAIMS: PendingClaim[] = [];
// An unanswered wallet request remains live even after its modal unmounts.
const liveWalletRequests = new Set<number>();

const isSent = (entry: PendingClaim): entry is Extract<PendingClaim, { hash: Hex }> =>
  'hash' in entry;

export const stillPendingMessage = (hash: Hex) =>
  `Transaction ${hash} is still pending. Check your wallet before claiming again.`;

export type ClaimButtonState = 'idle' | 'preparing' | 'pending';

/** A claim that failed, or that this hook could not finish on its own. */
export type ClaimNotice =
  | ClaimError
  | { kind: 'nonce-consumed'; hash: Hex }
  | { kind: 'tracking-not-saved'; hash: Hex }
  | { kind: 'still-pending'; hash: Hex; timedOut: boolean }
  | { kind: 'already-in-flight'; message: string }
  | { kind: 'refresh-failed'; message: string }
  | { kind: 'unavailable'; reason: string };

type PreparedRequest = Awaited<ReturnType<typeof prepareClaim>>['request'];

/**
 * A simulated claim waiting for the user's confirmation. `differences` lists how it differs from
 * what the user last reviewed: the plan step at first, then the previous preparation if a
 * confirmation found it changed. Nothing is sent until the user confirms this summary.
 */
export type PreparedClaim = {
  step: ClaimStep;
  summary: PreparedSummary;
  differences: ClaimDifference[];
  reviewedAgainst: 'plan' | 'previous-preparation';
};

type ClaimStakingIncentivesBatchProps = {
  onSuccess: () => void;
  checkAvailability: (blockNumber?: bigint) => Promise<ObservedAvailability>;
  readCachedAvailability: () => ObservedAvailability | undefined;
  onNotice: (notice: ClaimNotice) => void;
  /** A claim whose wait ended without a receipt got one later. */
  onLateReceipt: (outcome: { hash: Hex; claimed: boolean }) => void;
  /** Looking up that claim's receipt failed; the claim itself may still mine. */
  onReceiptLookupFailed: (pending: { hash: Hex }) => void;
  /** Re-reads the claim cursors and resolves to the rebuilt batches. */
  refetchClaimableBatches: () => Promise<ClaimableBatchesRefresh>;
  /** The plan was rebuilt, so the caller shows its first step. */
  onBatchesRebuilt: () => void;
};

export const useClaimStakingIncentivesBatch = (props: ClaimStakingIncentivesBatchProps) => {
  const { onSuccess, onNotice } = props;
  const { address: account } = useAccount();
  const dispatch = useAppDispatch();
  const store = useStore<RootState>();
  const [phase, setPhase] = useState<'idle' | 'preparing' | 'sending'>('idle');
  const mountedRef = useRef(true);
  const activeAccount = useRef(account);
  activeAccount.current = account;
  const ownRuns = useRef(new Set<number>());
  const [prepared, setPreparedState] = useState<PreparedClaim | null>(null);
  const preparedRef = useRef<{ claim: PreparedClaim; request: PreparedRequest } | null>(null);
  // Bumped to drop a preparation in flight (closing, discarding, or starting another).
  const prepareToken = useRef(0);
  const setPrepared = (next: { claim: PreparedClaim; request: PreparedRequest } | null) => {
    preparedRef.current = next;
    if (mountedRef.current) setPreparedState(next?.claim ?? null);
  };
  // The poll below outlives a render, so it reports through the latest callbacks.
  const latestProps = useRef(props);
  latestProps.current = props;

  const pendingClaims =
    useAppSelector((state) => (account ? state.govern.pendingClaims[account] : undefined)) ??
    NO_PENDING_CLAIMS;
  const { request: sharedRequest, unreadableSnapshot } = useSharedWalletRequest(account);
  const pendingHash = pendingClaims.find(isSent)?.hash ?? sharedRequest?.hash;
  const unconfirmed = pendingClaims.filter(isSent).filter(({ status }) => status === 'unconfirmed');
  const unconfirmedKey = unconfirmed
    .map(({ run, hash, transaction }) => `${run}:${hash}:${transaction?.nonce ?? ''}`)
    .join(',');

  const setPending = (forAccount: Address, run: number, next: PendingClaimStatus | null) =>
    dispatch(setPendingClaim({ account: forAccount, run, pending: next }));

  // Recorded before the entry clears, so no refresh, in this mount or another, reads the cursors
  // the claim moved as someone else's.
  const settleClaimed = (forAccount: Address, run: number, claimedThrough: Cursors) => {
    dispatch(recordOwnClaims(claimedThrough));
    setPending(forAccount, run, null);
  };

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      prepareToken.current += 1;
      preparedRef.current = null;
    };
  }, []);

  const refreshBatches = async () => {
    const refresh = await latestProps.current.refetchClaimableBatches();
    if (refresh.change !== 'none') latestProps.current.onBatchesRebuilt();
    return refresh;
  };

  const refreshReportingFailure = async () => {
    try {
      await refreshBatches();
    } catch (refreshError) {
      console.error('Failed to refresh the claimable batches', refreshError);
      const claimError = toClaimError(refreshError);
      latestProps.current.onNotice(
        claimError.kind === 'other'
          ? { kind: 'refresh-failed', message: claimError.message }
          : claimError,
      );
    }
  };

  // Once the receipt wait has given up, keep looking: the claim may still mine or revert.
  useEffect(() => {
    if (!account || unconfirmed.length === 0) return;
    const publicClient = getPublicClient(wagmiConfig, { chainId: MAINNET_CHAIN_ID });
    if (!publicClient) {
      console.error(`No Ethereum mainnet client to check claim transaction ${unconfirmed[0].hash}`);
      return;
    }
    let isActive = true;
    const settled = new Set<number>();
    const reportedLookupFailure = new Set<number>();
    const checkReceipt = async ({
      run,
      hash,
      claimedThrough,
      transaction,
    }: (typeof unconfirmed)[number]) => {
      let resolution;
      try {
        resolution = await readTransactionResolution(publicClient, hash, transaction);
      } catch (error) {
        console.error(`Could not check claim transaction ${hash}`, error);
        // Once per hash while this poll runs: it keeps trying, but the user should know.
        if (isActive && !reportedLookupFailure.has(run)) {
          reportedLookupFailure.add(run);
          latestProps.current.onReceiptLookupFailed({ hash });
        }
        return;
      }
      if (!isActive || settled.has(run)) return;
      if (resolution.kind === 'pending') {
        if (!transaction && resolution.transaction) {
          dispatch(
            recordTransactionIdentity({ account, hash, transaction: resolution.transaction }),
          );
        }
        return;
      }
      settled.add(run);
      await settleSharedWalletRequest(account, { hash });
      if (resolution.kind === 'nonce-consumed') {
        setPending(account, run, null);
        latestProps.current.onNotice({ kind: 'nonce-consumed', hash });
        await refreshReportingFailure();
        return;
      }
      const { receipt } = resolution;
      const claimed = getUnclaimedReason(receipt) === null;
      if (claimed) {
        settleClaimed(account, run, claimedThrough);
      } else {
        setPending(account, run, null);
        console.error(`Claim transaction ${hash} reverted`);
      }
      latestProps.current.onLateReceipt({ hash, claimed });
      await refreshReportingFailure();
    };
    const checkAll = () => unconfirmed.forEach(checkReceipt);
    checkAll();
    const timer = setInterval(checkAll, PENDING_RECEIPT_POLL_MS);
    return () => {
      isActive = false;
      clearInterval(timer);
    };
    // `unconfirmedKey` stands for `unconfirmed`; refreshReportingFailure reads its callbacks
    // through latestProps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, unconfirmedKey, dispatch]);

  // A claim an earlier mount sent and is still awaiting settles there, whose callbacks belong to
  // the closed modal, so this mount refreshes its own list.
  const previousClaims = useRef({ account, claims: pendingClaims });
  useEffect(() => {
    const previous = previousClaims.current;
    previousClaims.current = { account, claims: pendingClaims };
    if (previous.account !== account) return;
    const settledElsewhere = previous.claims.some(
      (entry) =>
        entry.status === 'waiting' &&
        !ownRuns.current.has(entry.run) &&
        !pendingClaims.some(({ run }) => run === entry.run),
    );
    if (settledElsewhere) refreshReportingFailure();
    // refreshReportingFailure reads its callbacks through latestProps.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [account, pendingClaims]);

  /** Refuses while a claim is in flight; read from the store so a quick second click is refused. */
  const refuseInFlight = (forAccount: Address) => {
    const inFlight = store.getState().govern.pendingClaims[forAccount];
    if (!inFlight?.length) return false;
    const sentHash = inFlight.find(isSent)?.hash;
    const preparing = inFlight.some(({ status }) => status === 'preparing');
    onNotice({
      kind: 'already-in-flight',
      message: sentHash
        ? stillPendingMessage(sentHash)
        : preparing
          ? 'A claim is already being prepared. Finish it in your wallet first.'
          : 'An earlier claim was sent to your wallet with no transaction hash recorded. Check your wallet before clearing the request.',
    });
    return true;
  };

  /**
   * After a simulation revert: refresh the plan. A concurrent change stops here for review (the
   * rebuilt plan is shown; nothing is prepared or sent from it automatically). Returns the notice.
   */
  const noticeAfterRevert = async (error: unknown): Promise<ClaimNotice> => {
    if (!isContractRevert(error)) return toClaimError(error);
    console.error('Claim simulation reverted', error);
    try {
      const { steps, change, isComplete } = await refreshBatches();
      if (change === 'concurrent') {
        return steps.length === 0 && isComplete
          ? { kind: 'nothing-to-claim' }
          : { kind: 'claims-changed' };
      }
    } catch (refreshError) {
      // The revert is reported as is: the refresh error would hide what failed.
      console.error('Failed to refresh the claimable batches after a revert', refreshError);
    }
    return toClaimError(error);
  };

  const checkForRun = async (token: number, forAccount: Address, blockNumber?: bigint) => {
    const availability = await props.checkAvailability(blockNumber);
    if (token !== prepareToken.current || activeAccount.current !== forAccount) return false;
    if (availability.status === 'available') return true;
    onNotice({ kind: 'unavailable', reason: availability.reason });
    return false;
  };

  /**
   * Simulates `step` and shows what it would do (targets, epochs, incentives, returns, withheld
   * credit, ETH value, gas) for confirmation. Never opens the wallet.
   */
  const prepareClaimForStep = async (step: ClaimStep) => {
    if (!account) {
      onNotice({ kind: 'other', message: 'Connect a wallet to claim' });
      return;
    }
    if (refuseInFlight(account)) return;
    prepareToken.current += 1;
    const token = prepareToken.current;
    setPrepared(null);
    if (mountedRef.current) setPhase('preparing');
    try {
      if (!(await checkForRun(token, account))) return;
      const result = await prepareClaim(step.batch, account, BigInt(step.numClaimedEpochs));
      if (token !== prepareToken.current) return;
      const summary = summarizePrepared(result);
      setPrepared({
        claim: { step, summary, differences: diffClaim(step, summary), reviewedAgainst: 'plan' },
        request: result.request,
      });
    } catch (error) {
      if (token !== prepareToken.current) return;
      onNotice(await noticeAfterRevert(error));
    } finally {
      if (token === prepareToken.current && mountedRef.current) setPhase('idle');
    }
  };

  /** Drops the prepared claim (e.g. the user closed or went back), so nothing can send it. */
  const discardPreparedClaim = () => {
    prepareToken.current += 1;
    setPrepared(null);
    if (mountedRef.current) setPhase('idle');
  };

  /**
   * Sends the claim the user confirmed. It is simulated again right before the wallet opens; if
   * that differs from the confirmed summary in any reviewed field (or needs more ETH), nothing is
   * sent and the new summary is shown for a renewed confirmation.
   */
  const confirmPreparedClaim = async () => {
    const confirmed = preparedRef.current;
    if (!account || !confirmed) return;
    if (refuseInFlight(account)) return;
    prepareToken.current += 1;
    const token = prepareToken.current;
    const run = nextClaimRun();
    ownRuns.current.add(run);
    const writeOwnEntry = (next: PendingClaimStatus | null) => setPending(account, run, next);
    writeOwnEntry({ status: 'preparing' });

    let hash: Hex | undefined;
    try {
      if (mountedRef.current) setPhase('preparing');
      if (!(await checkForRun(token, account))) {
        writeOwnEntry(null);
        return;
      }
      const { summary } = confirmed.claim;
      const fresh = await prepareClaim(summary.batch, account, BigInt(summary.numClaimedEpochs));
      if (token !== prepareToken.current) {
        writeOwnEntry(null);
        return;
      }
      const freshSummary = summarizePrepared(fresh);
      const differences = diffClaim(summary, freshSummary);
      if (differences.length > 0) {
        writeOwnEntry(null);
        setPrepared({
          claim: {
            step: confirmed.claim.step,
            summary: freshSummary,
            differences,
            reviewedAgainst: 'previous-preparation',
          },
          request: fresh.request,
        });
        onNotice({ kind: 'confirmation-required' });
        return;
      }

      // viem's receipt action, not wagmi's: wagmi throws on a reverted receipt instead of returning it.
      const publicClient = getPublicClient(wagmiConfig, { chainId: MAINNET_CHAIN_ID });
      if (!publicClient) throw new Error('No Ethereum mainnet client is configured');

      let cursorsChanged = false;
      const claimedThrough = claimedThroughOfPrepared(freshSummary);
      const sent = await sendGuardedWalletRequest({
        account,
        client: publicClient,
        validate: async () => {
          const { number: blockNumber } = await publicClient.getBlock({ blockTag: 'latest' });
          const [current, available] = await Promise.all([
            areClaimCursorsCurrent(fresh.quotes, blockNumber),
            checkForRun(token, account, blockNumber),
          ]);
          cursorsChanged = !current;
          if (!available) return null;
          const latest = props.readCachedAvailability();
          if (latest && latest.status !== 'available') {
            onNotice({ kind: 'unavailable', reason: latest.reason });
            return null;
          }
          return current ? true : null;
        },
        canSend: () => token === prepareToken.current && activeAccount.current === account,
        wasRejected: (error) => toClaimError(error).kind === 'wallet-rejected',
        send: async () => {
          setPrepared(null);
          if (mountedRef.current) setPhase('sending');
          liveWalletRequests.add(run);
          writeOwnEntry({ status: 'sending', claimedThrough });
          try {
            return await writeContract(wagmiConfig, fresh.request);
          } finally {
            liveWalletRequests.delete(run);
          }
        },
      });
      if (sent.kind !== 'sent') {
        writeOwnEntry(null);
        if (
          token === prepareToken.current &&
          (sent.kind === 'settled-elsewhere' || cursorsChanged)
        ) {
          setPrepared(null);
          onNotice({ kind: 'claims-changed' });
          await refreshReportingFailure();
        } else if (sent.kind === 'busy') {
          onNotice({
            kind: 'already-in-flight',
            message: sent.hash
              ? stillPendingMessage(sent.hash)
              : 'A wallet request for this account is already in progress.',
          });
        }
        return;
      }
      hash = sent.hash;
      writeOwnEntry({ status: 'waiting', hash, claimedThrough });
      if (!sent.hashSaved) onNotice({ kind: 'tracking-not-saved', hash });
      const sentHash = hash;
      void readTransactionIdentity(publicClient, sentHash)
        .then((transaction) => {
          if (transaction) {
            dispatch(recordTransactionIdentity({ account, hash: sentHash, transaction }));
            void recordSharedWalletTransaction(
              account,
              { id: sent.id, hash: sentHash },
              transaction,
            );
          }
        })
        .catch((error: unknown) =>
          console.error(`Could not read claim transaction ${sentHash}`, error),
        );

      let replacedReason: ReplacementReason | undefined;
      let receipt: TransactionReceipt;
      try {
        receipt = await publicClient.waitForTransactionReceipt({
          hash,
          timeout: RECEIPT_TIMEOUT_MS,
          onReplaced: ({ reason }) => {
            replacedReason = reason;
          },
        });
      } catch (waitError) {
        // The transaction may still mine, so it stays pending and Claim does not send another.
        writeOwnEntry({ status: 'unconfirmed', hash, claimedThrough });
        console.error(`Could not confirm claim transaction ${hash}`, waitError);
        onNotice({
          kind: 'still-pending',
          hash,
          timedOut: waitError instanceof WaitForTransactionReceiptTimeoutError,
        });
        return;
      }
      await settleSharedWalletRequest(account, { hash, id: sent.id });
      const notClaimed = getUnclaimedReason(receipt, replacedReason);
      if (notClaimed) {
        writeOwnEntry(null);
        console.error(
          `Claim transaction ${hash} did not claim (${replacedReason ?? receipt.status}); receipt ${receipt.transactionHash}`,
        );
        onNotice(notClaimed);
        await refreshReportingFailure();
        return;
      }
      settleClaimed(account, run, claimedThrough);
      onSuccess();
      // Recalculate from fresh cursors, so the next step reflects this claim and any other. A
      // closed modal skips it: a reopened one refreshes when it sees this claim settle.
      if (mountedRef.current) await refreshReportingFailure();
    } catch (error) {
      if (hash) {
        console.error(`Failed to claim staking incentives (tx ${hash})`, error);
        onNotice(toClaimError(error));
        return;
      }
      // No hash was returned. If opening the wallet failed ambiguously, the shared request
      // still holds the guard until the user can check it.
      writeOwnEntry(null);
      setPrepared(null);
      console.error('Failed to claim staking incentives', error);
      onNotice(await noticeAfterRevert(error));
    } finally {
      if (mountedRef.current) setPhase('idle');
    }
  };

  // Dismiss only an unanswered wallet request left by a page reload. A known hash may
  // still mine even if someone else has already processed its quoted epochs.
  const dismissable = pendingClaims.filter(
    (entry) => entry.status === 'sending' && !liveWalletRequests.has(entry.run),
  );
  const canDismissPendingClaim =
    !sharedRequest?.hash &&
    (dismissable.length > 0 || (!!sharedRequest && pendingClaims.length === 0));

  /** Clear a hashless request after the user checks it in their wallet. */
  const dismissPendingClaim = async () => {
    if (!account || !canDismissPendingClaim) return;
    if (sharedRequest) {
      try {
        if (!(await clearUnansweredWalletRequest(account, sharedRequest.id))) {
          onNotice({
            kind: 'already-in-flight',
            message: 'A wallet request for this account is already in progress.',
          });
          return;
        }
      } catch (error) {
        onNotice(toClaimError(error));
        return;
      }
    }
    dismissable.forEach(({ run }) => setPending(account, run, null));
  };

  const isPending =
    phase !== 'idle' || pendingClaims.length > 0 || !!sharedRequest || unreadableSnapshot !== null;
  const claimButtonState: ClaimButtonState =
    phase === 'preparing' ? 'preparing' : isPending ? 'pending' : 'idle';

  return {
    prepareClaimForStep,
    confirmPreparedClaim,
    discardPreparedClaim,
    prepared,
    dismissPendingClaim,
    claimButtonState,
    pendingHash,
    unreadableSnapshot,
    canDismissPendingClaim,
  };
};
