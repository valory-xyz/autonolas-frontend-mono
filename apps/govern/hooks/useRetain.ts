import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'react-redux';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getPublicClient, writeContract } from '@wagmi/core';
import { type Hex, type ReplacementReason, type TransactionReceipt } from 'viem';
import { useAccount } from 'wagmi';

import { type RetainExpectation, recordTransactionIdentity, setPendingRetain } from 'store/govern';
import { type RootState, useAppDispatch, useAppSelector } from 'store/index';
import { getErrorMessage } from 'libs/util-functions/src';
import { MAINNET_CHAIN_ID } from 'common-util/constants/chains';
import { wagmiConfig } from 'common-util/config/wagmi';
import {
  type RetainAvailability,
  type RetainTransaction,
  getRetainAvailability,
  getRetainedAmount,
  prepareRetain,
  previewRetain,
  readRetainState,
} from 'common-util/functions/retain';
import { getUnclaimedReason, toClaimError } from 'common-util/functions/staking-incentives-claim';
import {
  readTransactionIdentity,
  readTransactionResolution,
} from 'common-util/functions/pending-transaction';

import {
  clearUnansweredWalletRequest,
  UNSEEN_WALLET_WAIT_MS,
  recordSharedWalletTransaction,
  sendGuardedWalletRequest,
  settleSharedWalletRequest,
} from 'common-util/functions/shared-wallet-request';

import { useSharedWalletRequest } from './useSharedWalletRequest';

export const RETAIN_QUERY_KEY = ['govern', 'retain-state'] as const;
/** Switches a long-running transaction to background receipt checks. */
export const RETAIN_RECEIPT_TIMEOUT_MS = UNSEEN_WALLET_WAIT_MS;
export const RETAIN_RECEIPT_POLL_MS = 15 * 1000;
/** How often an open retain view re-reads the state, so a concurrent retain is shown. */
export const RETAIN_STATE_POLL_MS = 30 * 1000;

/** Compares the receipt and refreshed cursor with the confirmed retain preview. */
export type RetainReconciliation = {
  hash: Hex;
  returned: bigint | null;
  expected: bigint;
  expectedToEpoch: number;
  cursorAfter: number | null;
  matches: boolean;
};

export type RetainNotice =
  | { kind: 'unavailable'; reason: string }
  | { kind: 'preview-changed'; before: RetainTransaction | null; after: RetainTransaction | null }
  | { kind: 'already-in-flight'; hash?: Hex }
  | { kind: 'wallet-rejected' }
  | { kind: 'settled-elsewhere' }
  | { kind: 'nonce-consumed'; hash: Hex }
  | { kind: 'tracking-not-saved'; hash: Hex }
  | { kind: 'still-pending'; hash: Hex }
  | { kind: 'reverted'; hash: Hex }
  | ({ kind: 'confirmed' } & RetainReconciliation)
  | {
      kind: 'confirmed-without-preview';
      hash: Hex;
      returned: bigint | null;
      cursorAfter: number | null;
    }
  | { kind: 'refresh-failed'; message: string }
  | { kind: 'other'; message: string };

const sameTransaction = (x: RetainTransaction | null, y: RetainTransaction | null) =>
  !!x &&
  !!y &&
  x.fromEpoch === y.fromEpoch &&
  x.toEpoch === y.toEpoch &&
  x.expectedReturn === y.expectedReturn;

const liveWalletRequests = new Set<string>();

const toExpectation = (tx: RetainTransaction): RetainExpectation => ({
  fromEpoch: tx.fromEpoch,
  toEpoch: tx.toEpoch,
  expectedReturn: tx.expectedReturn.toString(),
});

/** Manages retain availability, preview, simulation and receipt tracking. */
export const useRetain = ({
  onNotice,
  poll = false,
}: {
  onNotice: (notice: RetainNotice) => void;
  poll?: boolean;
}) => {
  const { address: account } = useAccount();
  const queryClient = useQueryClient();
  const dispatch = useAppDispatch();
  const store = useStore<RootState>();
  const [phase, setPhase] = useState<'idle' | 'preparing' | 'sending'>('idle');
  const mountedRef = useRef(true);
  const preparationCancelled = useRef(false);
  const activeAccount = useRef(account);
  activeAccount.current = account;

  const cancelPreparation = () => {
    preparationCancelled.current = true;
  };
  const latestNotice = useRef(onNotice);
  latestNotice.current = onNotice;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const queryKey = [...RETAIN_QUERY_KEY, account ?? null] as const;
  const { data, error, isLoading, refetch } = useQuery({
    queryKey,
    queryFn: () => {
      if (!account) throw new Error('Connect a wallet to read the retainer.');
      return readRetainState(account);
    },
    enabled: !!account,
    refetchInterval: poll ? RETAIN_STATE_POLL_MS : false,
    retry: false,
  });

  const availability: RetainAvailability | { status: 'checking' } =
    isLoading && !error ? { status: 'checking' } : getRetainAvailability(data, error);
  const preview = data ? previewRetain(data) : null;

  const pending = useAppSelector((state) =>
    account ? state.govern.pendingRetains[account] : undefined,
  );
  const { request: sharedRequest, unreadableSnapshot } = useSharedWalletRequest(account);
  const pendingHash = pending && 'hash' in pending ? pending.hash : sharedRequest?.hash;
  /** The preview the user saw, and the one a recheck found instead, until they retain again. */
  const [revision, setRevision] = useState<{
    before: RetainTransaction | null;
    after: RetainTransaction | null;
  } | null>(null);

  /** Compares the receipt and the re-read cursor with what was confirmed. */
  const reconcile = useCallback(
    async (hash: Hex, receipt: TransactionReceipt, expected: RetainExpectation | null) => {
      const returned = getRetainedAmount(receipt);
      let cursorAfter: number | null = null;
      try {
        const { data: after } = await refetch({ throwOnError: true });
        cursorAfter = after?.cursor ?? null;
      } catch (refreshError) {
        console.error('Failed to refresh the retainer state', refreshError);
        latestNotice.current({ kind: 'refresh-failed', message: getErrorMessage(refreshError) });
      }
      if (!expected) {
        latestNotice.current({ kind: 'confirmed-without-preview', hash, returned, cursorAfter });
        return;
      }
      const expectedReturn = BigInt(expected.expectedReturn);
      latestNotice.current({
        kind: 'confirmed',
        hash,
        returned,
        expected: expectedReturn,
        expectedToEpoch: expected.toEpoch,
        cursorAfter,
        matches:
          returned === expectedReturn && cursorAfter !== null && cursorAfter >= expected.toEpoch,
      });
    },
    [refetch],
  );

  const refreshReportingFailure = useCallback(async () => {
    try {
      await refetch({ throwOnError: true });
    } catch (refreshError) {
      console.error('Failed to refresh the retainer state', refreshError);
      latestNotice.current({ kind: 'refresh-failed', message: getErrorMessage(refreshError) });
    }
  }, [refetch]);

  // Once the receipt wait has given up, keep looking: the retain may still mine or revert.
  useEffect(() => {
    if (!account || pending?.status !== 'unconfirmed') return;
    const publicClient = getPublicClient(wagmiConfig, { chainId: MAINNET_CHAIN_ID });
    if (!publicClient) return;
    const { hash } = pending;
    let isActive = true;
    const check = async () => {
      let resolution;
      try {
        resolution = await readTransactionResolution(publicClient, hash, pending.transaction);
      } catch (lookupError) {
        console.error(`Could not check retain transaction ${hash}`, lookupError);
        return;
      }
      if (!isActive) return;
      if (resolution.kind === 'pending') {
        if (!pending.transaction && resolution.transaction) {
          dispatch(
            recordTransactionIdentity({ account, hash, transaction: resolution.transaction }),
          );
        }
        return;
      }
      isActive = false;
      await settleSharedWalletRequest(account, { hash });
      dispatch(setPendingRetain({ account, pending: null }));
      if (resolution.kind === 'nonce-consumed') {
        latestNotice.current({ kind: 'nonce-consumed', hash });
        await refreshReportingFailure();
        return;
      }
      const { receipt } = resolution;
      if (getUnclaimedReason(receipt) === null) {
        await reconcile(hash, receipt, pending.expected);
      } else {
        latestNotice.current({ kind: 'reverted', hash });
        await refreshReportingFailure();
      }
    };
    check();
    const timer = setInterval(check, RETAIN_RECEIPT_POLL_MS);
    return () => {
      isActive = false;
      clearInterval(timer);
    };
  }, [account, pending, dispatch, refreshReportingFailure, reconcile]);

  const retain = async () => {
    if (!account) {
      onNotice({ kind: 'other', message: 'Connect a wallet to retain' });
      return;
    }
    // Read from the store, not the render, so a second click before the re-render is refused.
    const inFlight = store.getState().govern.pendingRetains[account];
    if (inFlight) {
      onNotice({ kind: 'already-in-flight', hash: 'hash' in inFlight ? inFlight.hash : undefined });
      return;
    }
    const write = (next: Parameters<typeof setPendingRetain>[0]['pending']) =>
      dispatch(setPendingRetain({ account, pending: next }));
    preparationCancelled.current = false;
    const cancelled = () =>
      preparationCancelled.current || !mountedRef.current || activeAccount.current !== account;
    write({ status: 'preparing' });
    const shown = preview?.transactions[0] ?? null;
    setRevision(null);
    let hash: Hex | undefined;
    try {
      if (mountedRef.current) setPhase('preparing');
      const request = await prepareRetain(account);
      if (cancelled()) {
        write(null);
        return;
      }

      const publicClient = getPublicClient(wagmiConfig, { chainId: MAINNET_CHAIN_ID });
      if (!publicClient) throw new Error('No Ethereum mainnet client is configured');

      const validate = async () => {
        // Read independently of the modal poll so an older in-flight read cannot supply the cursor.
        let fresh;
        let freshError: unknown = null;
        try {
          fresh = await readRetainState(account);
        } catch (readError) {
          freshError = readError;
        }
        if (cancelled()) return null;
        if (fresh) queryClient.setQueryData(queryKey, fresh);

        const availability = getRetainAvailability(fresh, freshError);
        if (availability.status !== 'available' || !fresh) {
          onNotice({
            kind: 'unavailable',
            reason: 'reason' in availability ? availability.reason : 'Unavailable',
          });
          return null;
        }
        const next = previewRetain(fresh).transactions[0];
        if (!next || !sameTransaction(shown, next)) {
          if (mountedRef.current) setRevision({ before: shown, after: next ?? null });
          onNotice({ kind: 'preview-changed', before: shown, after: next ?? null });
          return null;
        }

        return toExpectation(next);
      };
      const sent = await sendGuardedWalletRequest({
        account,
        client: publicClient,
        validate,
        canSend: () => !cancelled(),
        wasRejected: (error) => toClaimError(error).kind === 'wallet-rejected',
        send: async (expected, requestId) => {
          if (mountedRef.current) setPhase('sending');
          liveWalletRequests.add(account);
          write({ status: 'sending', expected, requestId });
          try {
            return await writeContract(wagmiConfig, request);
          } finally {
            liveWalletRequests.delete(account);
          }
        },
      });
      if (sent.kind !== 'sent') {
        write(null);
        if (sent.kind === 'settled-elsewhere') {
          onNotice({ kind: 'settled-elsewhere' });
          await refreshReportingFailure();
        } else if (sent.kind === 'busy') {
          onNotice({ kind: 'already-in-flight', hash: sent.hash });
        }
        return;
      }
      hash = sent.hash;
      const expected = sent.validated;
      write({ status: 'waiting', hash, expected, requestId: sent.id });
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
          console.error(`Could not read retain transaction ${sentHash}`, error),
        );

      let replacedReason: ReplacementReason | undefined;
      let receipt: TransactionReceipt;
      try {
        receipt = await publicClient.waitForTransactionReceipt({
          hash,
          timeout: RETAIN_RECEIPT_TIMEOUT_MS,
          onReplaced: ({ reason }) => {
            replacedReason = reason;
          },
        });
      } catch (waitError) {
        write({ status: 'unconfirmed', hash, expected, requestId: sent.id });
        console.error(`Could not confirm retain transaction ${hash}`, waitError);
        onNotice({ kind: 'still-pending', hash });
        return;
      }
      await settleSharedWalletRequest(account, { hash, id: sent.id });
      write(null);
      const notRetained = getUnclaimedReason(receipt, replacedReason);
      if (notRetained) {
        onNotice(
          notRetained.kind === 'wallet-rejected'
            ? { kind: 'wallet-rejected' }
            : { kind: 'reverted', hash },
        );
        await refreshReportingFailure();
      } else {
        await reconcile(hash, receipt, expected);
      }
    } catch (retainError) {
      if (!hash) {
        write(null);
        if (cancelled()) return;
      }
      console.error(`Failed to retain${hash ? ` (tx ${hash})` : ''}`, retainError);
      const claimError = toClaimError(retainError);
      onNotice(
        claimError.kind === 'wallet-rejected'
          ? { kind: 'wallet-rejected' }
          : { kind: 'other', message: 'message' in claimError ? claimError.message : '' },
      );
    } finally {
      if (mountedRef.current) setPhase('idle');
    }
  };

  // Only a hashless wallet request can be cleared manually. The shared lock also checks that
  // a wallet prompt is not still active in another tab.
  const canDismissPendingRetain =
    !!account &&
    !sharedRequest?.hash &&
    !liveWalletRequests.has(account) &&
    (pending?.status === 'sending' || (!!sharedRequest && !pending));

  const dismissPendingRetain = async () => {
    if (!account || !canDismissPendingRetain) return;
    if (sharedRequest) {
      try {
        if (!(await clearUnansweredWalletRequest(account, sharedRequest.id))) {
          onNotice({ kind: 'already-in-flight' });
          return;
        }
      } catch (error) {
        onNotice({ kind: 'other', message: getErrorMessage(error) });
        return;
      }
    }
    dispatch(setPendingRetain({ account, pending: null }));
  };

  const isPending = phase !== 'idle' || !!pending || !!sharedRequest || unreadableSnapshot !== null;

  return {
    availability,
    preview,
    state: data ?? null,
    retain,
    cancelPreparation,
    refresh: refreshReportingFailure,
    pendingHash,
    unreadableSnapshot,
    canDismissPendingRetain,
    revision,
    dismissPendingRetain,
    buttonState: phase === 'preparing' ? 'preparing' : isPending ? 'pending' : 'idle',
  } as const;
};
