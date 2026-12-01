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

import { setPendingRetain } from 'store/govern';
import { type RootState, useAppDispatch, useAppSelector } from 'store/index';
import { getErrorMessage } from 'libs/util-functions/src';
import { MAINNET_CHAIN_ID } from 'common-util/constants/chains';
import { wagmiConfig } from 'common-util/config/wagmi';
import {
  type RetainAvailability,
  type RetainPreview,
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

export type RetainNotice =
  | { kind: 'unavailable'; reason: string }
  | { kind: 'preview-changed' }
  | { kind: 'already-in-flight'; hash?: Hex }
  | { kind: 'wallet-rejected' }
  | { kind: 'still-pending'; hash: Hex }
  | { kind: 'reverted'; hash: Hex }
  | { kind: 'confirmed'; hash: Hex; returned: bigint | null }
  | { kind: 'refresh-failed'; message: string }
  | { kind: 'other'; message: string };

const sameNextTransaction = (a: RetainPreview | null, b: RetainPreview) => {
  const x = a?.transactions[0];
  const y = b.transactions[0];
  return (
    !!x &&
    !!y &&
    x.fromEpoch === y.fromEpoch &&
    x.toEpoch === y.toEpoch &&
    x.expectedReturn === y.expectedReturn
  );
};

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
      latestNotice.current(
        getUnclaimedReason(receipt) === null
          ? { kind: 'confirmed', hash, returned: getRetainedAmount(receipt) }
          : { kind: 'reverted', hash },
      );
      await refreshReportingFailure();
    };
    check();
    const timer = setInterval(check, RETAIN_RECEIPT_POLL_MS);
    return () => {
      isActive = false;
      clearInterval(timer);
    };
  }, [account, pending, dispatch, refreshReportingFailure]);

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
    const shownPreview = preview;
    let hash: Hex | undefined;
    try {
      if (mountedRef.current) setPhase('preparing');
      // Re-read right before the wallet: another retain, or an epoch change, may have moved it.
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
      if (!sameNextTransaction(shownPreview, previewRetain(fresh))) {
        write(null);
        onNotice({ kind: 'preview-changed' });
        return;
      }

      const request = await prepareRetain(account);
      const publicClient = getPublicClient(wagmiConfig, { chainId: MAINNET_CHAIN_ID });
      if (!publicClient) throw new Error('No Ethereum mainnet client is configured');

      if (mountedRef.current) setPhase('sending');
      write({ status: 'sending' });
      hash = await writeContract(wagmiConfig, request);
      write({ status: 'waiting', hash });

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
        write({ status: 'unconfirmed', hash });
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
      } else {
        onNotice({ kind: 'confirmed', hash, returned: getRetainedAmount(receipt) });
      }
      await refreshReportingFailure();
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
      if (mountedRef.current) setPhase('idle');
    }
  };

  /** For a hash the wallet replaced or dropped. */
  const dismissPendingRetain = () => {
    if (account && pending?.status === 'unconfirmed') {
      dispatch(setPendingRetain({ account, pending: null }));
    }
  };

  return {
    availability,
    preview,
    state: data ?? null,
    retain,
    pendingHash,
    canDismissPendingRetain: pending?.status === 'unconfirmed',
    dismissPendingRetain,
    buttonState:
      phase === 'preparing' ? 'preparing' : phase !== 'idle' || pending ? 'pending' : 'idle',
  } as const;
};
