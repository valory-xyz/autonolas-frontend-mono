import { useCallback, useEffect, useRef, useState } from 'react';
import { useStore } from 'react-redux';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { getPublicClient, writeContract } from '@wagmi/core';
import {
  type Hex,
  type ReplacementReason,
  type TransactionReceipt,
  TransactionReceiptNotFoundError,
} from 'viem';
import { useAccount } from 'wagmi';

import { type RetainExpectation, setPendingRetain } from 'store/govern';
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

export const RETAIN_QUERY_KEY = ['govern', 'retain-state'] as const;
/** Long enough for a congested mainnet; past it the tx is reported as still pending, not resent. */
export const RETAIN_RECEIPT_TIMEOUT_MS = 20 * 60 * 1000;
export const RETAIN_RECEIPT_POLL_MS = 15 * 1000;
/** How often an open retain view re-reads the state, so a concurrent retain is shown. */
export const RETAIN_STATE_POLL_MS = 30 * 1000;

/**
 * A sent retain reconciled against what was confirmed: the `Retained` amount the receipt logged
 * and the cursor re-read afterwards. `matches` is false when either differs.
 */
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
  | { kind: 'still-pending'; hash: Hex }
  | { kind: 'reverted'; hash: Hex }
  | ({ kind: 'confirmed' } & RetainReconciliation)
  | { kind: 'reconciled-by-cursor'; toEpoch: number }
  | { kind: 'refresh-failed'; message: string }
  | { kind: 'other'; message: string };

const sameTransaction = (x: RetainTransaction | null, y: RetainTransaction | null) =>
  !!x &&
  !!y &&
  x.fromEpoch === y.fromEpoch &&
  x.toEpoch === y.toEpoch &&
  x.expectedReturn === y.expectedReturn;

const toExpectation = (tx: RetainTransaction): RetainExpectation => ({
  fromEpoch: tx.fromEpoch,
  toEpoch: tx.toEpoch,
  expectedReturn: tx.expectedReturn.toString(),
});

/**
 * The `retain()` flow: its own availability (no pause check; see `retain.ts`), a preview, a
 * re-read right before the wallet, a simulation, and receipt tracking that survives the modal.
 */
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
  const latestNotice = useRef(onNotice);
  latestNotice.current = onNotice;

  useEffect(
    () => () => {
      mountedRef.current = false;
    },
    [],
  );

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
  const pendingHash = pending && 'hash' in pending ? pending.hash : undefined;
  // A 'sending' entry this mount did not create was left by a reload: it can be dismissed.
  const ownSend = useRef(false);
  /** The preview the user saw, and the one a recheck found instead, until they retain again. */
  const [revision, setRevision] = useState<{
    before: RetainTransaction | null;
    after: RetainTransaction | null;
  } | null>(null);

  /** Compares the receipt and the re-read cursor with what was confirmed. */
  const reconcile = useCallback(
    async (hash: Hex, receipt: TransactionReceipt, expected: RetainExpectation) => {
      const returned = getRetainedAmount(receipt);
      let cursorAfter: number | null = null;
      try {
        const { data: after } = await refetch({ throwOnError: true });
        cursorAfter = after?.cursor ?? null;
      } catch (refreshError) {
        console.error('Failed to refresh the retainer state', refreshError);
        latestNotice.current({ kind: 'refresh-failed', message: getErrorMessage(refreshError) });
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
      let receipt: TransactionReceipt;
      try {
        receipt = await publicClient.getTransactionReceipt({ hash });
      } catch (lookupError) {
        if (!(lookupError instanceof TransactionReceiptNotFoundError)) {
          console.error(`Could not check retain transaction ${hash}`, lookupError);
        }
        return;
      }
      if (!isActive) return;
      isActive = false;
      dispatch(setPendingRetain({ account, pending: null }));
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

  // An entry with no usable receipt (left by a reload while 'sending', or a dropped hash) is
  // settled once the cursor shows its window processed: retrying before that could duplicate it.
  useEffect(() => {
    if (!account || !data || !pending || !('expected' in pending)) return;
    if (pending.status === 'sending' && ownSend.current) return;
    if (data.cursor >= pending.expected.toEpoch) {
      dispatch(setPendingRetain({ account, pending: null }));
      latestNotice.current({ kind: 'reconciled-by-cursor', toEpoch: pending.expected.toEpoch });
    }
  }, [account, data, pending, dispatch]);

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
    write({ status: 'preparing' });
    const shown = preview?.transactions[0] ?? null;
    setRevision(null);
    let hash: Hex | undefined;
    try {
      if (mountedRef.current) setPhase('preparing');
      const request = await prepareRetain(account);

      // Re-read the cursor and the expected return after the simulation, right before dispatch:
      // another retain, or an epoch change, may have moved them since the preview was shown.
      let fresh;
      let freshError: unknown = null;
      try {
        fresh = await queryClient.fetchQuery({
          queryKey,
          queryFn: () => readRetainState(account),
          staleTime: 0,
        });
      } catch (readError) {
        freshError = readError;
      }
      const freshAvailability = getRetainAvailability(fresh, freshError);
      if (freshAvailability.status !== 'available' || !fresh) {
        write(null);
        onNotice({
          kind: 'unavailable',
          reason: 'reason' in freshAvailability ? freshAvailability.reason : 'Unavailable',
        });
        return;
      }
      const next = previewRetain(fresh).transactions[0] ?? null;
      if (!sameTransaction(shown, next)) {
        write(null);
        if (mountedRef.current) setRevision({ before: shown, after: next });
        onNotice({ kind: 'preview-changed', before: shown, after: next });
        return;
      }
      // `next` equals `shown`, which is non-null here.
      const expected = toExpectation(next as RetainTransaction);

      const publicClient = getPublicClient(wagmiConfig, { chainId: MAINNET_CHAIN_ID });
      if (!publicClient) throw new Error('No Ethereum mainnet client is configured');

      if (mountedRef.current) setPhase('sending');
      ownSend.current = true;
      write({ status: 'sending', expected });
      hash = await writeContract(wagmiConfig, request);
      write({ status: 'waiting', hash, expected });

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
        write({ status: 'unconfirmed', hash, expected });
        console.error(`Could not confirm retain transaction ${hash}`, waitError);
        onNotice({ kind: 'still-pending', hash });
        return;
      }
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
      if (!hash) write(null);
      console.error(`Failed to retain${hash ? ` (tx ${hash})` : ''}`, retainError);
      const claimError = toClaimError(retainError);
      onNotice(
        claimError.kind === 'wallet-rejected'
          ? { kind: 'wallet-rejected' }
          : { kind: 'other', message: claimError.kind === 'other' ? claimError.message : '' },
      );
    } finally {
      ownSend.current = false;
      if (mountedRef.current) setPhase('idle');
    }
  };

  // An unconfirmed hash, or a 'sending' entry left by a reload, after the user checked the wallet.
  const canDismissPendingRetain =
    pending?.status === 'unconfirmed' || (pending?.status === 'sending' && !ownSend.current);

  /** For a hash the wallet replaced or dropped, or a request a reload left unanswered. */
  const dismissPendingRetain = () => {
    if (account && canDismissPendingRetain) {
      dispatch(setPendingRetain({ account, pending: null }));
    }
  };

  return {
    availability,
    preview,
    state: data ?? null,
    retain,
    pendingHash,
    canDismissPendingRetain,
    revision,
    dismissPendingRetain,
    buttonState:
      phase === 'preparing' ? 'preparing' : phase !== 'idle' || pending ? 'pending' : 'idle',
  } as const;
};
