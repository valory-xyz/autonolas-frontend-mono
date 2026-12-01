import type { ReactNode } from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { act, renderHook } from '@testing-library/react';
import {
  type Address,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
} from 'viem';

import { governReducer } from 'store/govern';
import type { ClaimStep, CursorChange } from 'common-util/functions/claim-batches';
import { nomineeKey } from 'common-util/functions/nominee-key';

import {
  PENDING_RECEIPT_POLL_MS,
  stillPendingMessage,
  useClaimStakingIncentivesBatch,
} from './useClaimStakingIncentivesBatch';

const ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const OTHER_ACCOUNT: Address = '0x00000000000000000000000000000000000000bb';
const HASH = '0xhash';
const OLD_HASH = '0xold';

const mockAccount: { current: Address | undefined } = { current: ACCOUNT };
jest.mock('wagmi', () => ({
  useAccount: () => ({ address: mockAccount.current }),
}));

const mockWriteContract = jest.fn();
const mockWaitForTransactionReceipt = jest.fn();
const mockGetTransactionReceipt = jest.fn();
jest.mock('@wagmi/core', () => ({
  writeContract: (...args: unknown[]) => mockWriteContract(...args),
  getPublicClient: (...args: unknown[]) => mockGetPublicClient(...args),
}));
const mockGetPublicClient = jest.fn();
const mockPublicClient = {
  waitForTransactionReceipt: (...args: unknown[]) => mockWaitForTransactionReceipt(...args),
  getTransactionReceipt: (...args: unknown[]) => mockGetTransactionReceipt(...args),
};
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));

class RevertError extends Error {}
const mockPrepareClaim = jest.fn();
/**
 * While set, answers the first click (`prepareClaimForStep`) so `mockPrepareClaim` and its queued
 * answers apply to the re-simulation at confirmation, where the send-path guards run.
 */
const mockPrepareOverride: { current: ((...args: unknown[]) => unknown) | null } = {
  current: null,
};
jest.mock('common-util/functions/staking-incentives-claim', () => ({
  getUnclaimedReason: jest.requireActual('common-util/functions/staking-incentives-claim')
    .getUnclaimedReason,
  prepareClaim: (...args: unknown[]) =>
    mockPrepareOverride.current ? mockPrepareOverride.current(...args) : mockPrepareClaim(...args),
  isContractRevert: (error: unknown) => error instanceof RevertError,
  toClaimError: (error: Error) =>
    error.message === 'rejected'
      ? { kind: 'wallet-rejected' }
      : { kind: 'other', message: error.message },
}));

/** A one-target step processing epoch 9, which pays and returns nothing. */
const batch = (target: Address): ClaimStep => ({
  batch: [[100], [[target]]],
  numClaimedEpochs: 1,
  entries: [
    {
      target,
      chainId: 100,
      fromEpoch: 9,
      toEpoch: 10,
      incentive: BigInt(0),
      returnAmount: BigInt(0),
      isUnverified: false,
    },
  ],
  withheldReturns: [],
});
const FIRST = batch('0x0000000000000000000000000000000000000001');
const REBUILT = batch('0x0000000000000000000000000000000000000002');
/** What `prepareClaim` returns for `forStep`, matching it exactly unless `overrides` say not. */
const prepared = (
  forStep: ClaimStep,
  overrides: { incentive?: bigint; returnAmount?: bigint; toEpoch?: number; value?: bigint } = {},
) => ({
  quotes: forStep.batch[0].map((chainId, i) => ({
    chainId,
    targets: forStep.batch[1][i],
    incentives: forStep.batch[1][i].map(() => overrides.incentive ?? BigInt(0)),
    returns: forStep.batch[1][i].map(() => overrides.returnAmount ?? BigInt(0)),
    fromEpochs: forStep.batch[1][i].map(() => 9),
    toEpochs: forStep.batch[1][i].map(() => overrides.toEpoch ?? 10),
    withheldUsed: BigInt(0),
  })),
  batch: forStep.batch,
  numClaimedEpochs: BigInt(forStep.numClaimedEpochs),
  fees: {
    value: overrides.value ?? BigInt(0),
    gas: BigInt(100),
    maxFeePerGas: null,
    maxGasCost: null,
  },
  request: { args: forStep.batch, gas: BigInt(100) },
});

/** The cursors a confirmed claim of `forStep` records: the end of its window, by nominee. */
const claimedThroughOf = (forStep: ClaimStep) => ({
  [nomineeKey(100, forStep.batch[1][0][0])]: 10,
});

type HookResult = { current: ReturnType<typeof useClaimStakingIncentivesBatch> };

/** The first click: simulates `step` and shows it, answered without consuming the mock's queue. */
const prepareOnly = async (hook: HookResult, step: ClaimStep) => {
  mockPrepareOverride.current = () => Promise.resolve(prepared(step));
  try {
    await act(() => hook.current.prepareClaimForStep(step));
  } finally {
    mockPrepareOverride.current = null;
  }
};

/** Both clicks of a claim: prepare (review), then confirm (re-simulate and send). */
const claimThrough = async (hook: HookResult, step: ClaimStep) => {
  await prepareOnly(hook, step);
  await act(() => hook.current.confirmPreparedClaim());
};

// One store per test, shared by every mount in it, as the app shares one across modal reopens.
let store = configureStore({ reducer: { govern: governReducer } });
const wrapper = ({ children }: { children: ReactNode }) => (
  <Provider store={store}>{children}</Provider>
);

const setup = (rebuiltBatches: ClaimStep[] = [REBUILT], change: CursorChange = 'concurrent') => {
  const props = {
    onSuccess: jest.fn(),
    onNotice: jest.fn(),
    onLateReceipt: jest.fn(),
    onReceiptLookupFailed: jest.fn(),
    refetchClaimableBatches: jest.fn().mockResolvedValue({ steps: rebuiltBatches, change }),
    onBatchesRebuilt: jest.fn(),
  };
  const { result, unmount, rerender } = renderHook(() => useClaimStakingIncentivesBatch(props), {
    wrapper,
  });
  const claim = () => claimThrough(result, FIRST);
  return { props, claim, result, unmount, rerender };
};

const ownClaims = () => store.getState().govern.ownClaimedThrough;

const pendingStatuses = () =>
  (store.getState().govern.pendingClaims[ACCOUNT] ?? []).map((entry) =>
    'hash' in entry ? `${entry.status} ${entry.hash}` : entry.status,
  );

/** Holds the next wallet request until the returned function signs it with a hash. */
const signLater = () => {
  let sign: (hash: string) => void = () => undefined;
  mockWriteContract.mockReturnValueOnce(
    new Promise((resolve) => {
      sign = resolve;
    }),
  );
  return (hash: string) => sign(hash);
};

/** Holds the next prepare until the returned function resolves it. */
const prepareLater = () => {
  let finish: (value: unknown) => void = () => undefined;
  mockPrepareClaim.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  return (value: unknown) => finish(value);
};

const settleLater = () => {
  let settle: (value: unknown) => void = () => undefined;
  mockWaitForTransactionReceipt.mockReturnValue(
    new Promise((resolve) => {
      settle = resolve;
    }),
  );
  return (value: unknown) => settle(value);
};

describe('useClaimStakingIncentivesBatch', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    store = configureStore({ reducer: { govern: governReducer } });
    mockAccount.current = ACCOUNT;
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetPublicClient.mockReturnValue(mockPublicClient);
    mockWriteContract.mockResolvedValue(HASH);
    mockWaitForTransactionReceipt.mockResolvedValue({ status: 'success' });
    mockGetTransactionReceipt.mockRejectedValue(
      new TransactionReceiptNotFoundError({ hash: HASH }),
    );
  });

  it('sends the simulated request once, reports success, then recalculates the plan', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    const { props, claim } = setup();

    await claim();

    // The receipt is awaited on mainnet, whichever chain the wallet is on.
    expect(mockGetPublicClient).toHaveBeenCalledWith({}, { chainId: 1 });

    expect(mockPrepareClaim).toHaveBeenCalledWith(FIRST.batch, ACCOUNT, BigInt(1));
    expect(mockWriteContract).toHaveBeenCalledWith({}, { args: FIRST.batch, gas: BigInt(100) });
    expect(props.onSuccess).toHaveBeenCalledTimes(1);
    // Once, after the confirmation: cursors and quotes are re-read before the next step.
    expect(props.refetchClaimableBatches).toHaveBeenCalledTimes(1);
    expect(props.onSuccess.mock.invocationCallOrder[0]).toBeLessThan(
      props.refetchClaimableBatches.mock.invocationCallOrder[0],
    );
  });

  // Regression (review B1): a concurrent rebuild stops for review; it never reaches the wallet.
  it('stops for review after a concurrent claim, instead of sending the rebuilt step', async () => {
    mockPrepareClaim
      .mockRejectedValueOnce(new RevertError('cursor moved'))
      .mockResolvedValueOnce(prepared(REBUILT));
    const { props, claim, result } = setup();

    await claim();

    expect(props.refetchClaimableBatches).toHaveBeenCalledTimes(1);
    expect(props.onBatchesRebuilt).toHaveBeenCalledTimes(1);
    expect(props.onNotice).toHaveBeenCalledWith({ kind: 'claims-changed' });
    expect(mockPrepareClaim).toHaveBeenCalledTimes(1);
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(result.current.prepared).toBeNull();
    expect(pendingStatuses()).toEqual([]);
  });

  it('reports the revert, not a failed refresh after it', async () => {
    mockPrepareClaim.mockRejectedValueOnce(new RevertError('Paused()'));
    const { props, claim } = setup();
    props.refetchClaimableBatches.mockRejectedValueOnce(new Error('rate limited'));

    await claim();

    expect(props.onNotice).toHaveBeenCalledWith({ kind: 'other', message: 'Paused()' });
    expect(console.error).toHaveBeenCalledWith(
      'Failed to refresh the claimable batches after a revert',
      expect.objectContaining({ message: 'rate limited' }),
    );
  });

  it('reports nothing to claim when the rebuild leaves no batch', async () => {
    mockPrepareClaim.mockRejectedValueOnce(new RevertError('cursor moved'));
    const { props, claim } = setup([]);

    await claim();

    expect(props.onNotice).toHaveBeenCalledWith({ kind: 'nothing-to-claim' });
    expect(mockWriteContract).not.toHaveBeenCalled();
  });

  it('does not rebuild on an error that is not a revert', async () => {
    mockPrepareClaim.mockRejectedValue(new Error('rpc down'));
    const { props, claim } = setup();

    await claim();

    expect(props.refetchClaimableBatches).not.toHaveBeenCalled();
    expect(props.onNotice).toHaveBeenCalledWith({ kind: 'other', message: 'rpc down' });
  });

  it('keeps a wallet rejection separate and does not rebuild', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    mockWriteContract.mockRejectedValue(new Error('rejected'));
    const { props, claim } = setup();

    await claim();

    expect(props.onNotice).toHaveBeenCalledWith({ kind: 'wallet-rejected' });
    expect(props.refetchClaimableBatches).not.toHaveBeenCalled();
  });

  it('reports a revert with unchanged cursors as is, without a rebuild or a retry', async () => {
    mockPrepareClaim.mockRejectedValue(new RevertError('Paused()'));
    const { props, claim } = setup([FIRST], 'none');

    await claim();

    expect(mockPrepareClaim).toHaveBeenCalledTimes(1);
    expect(props.refetchClaimableBatches).toHaveBeenCalledTimes(1);
    expect(props.onBatchesRebuilt).not.toHaveBeenCalled();
    expect(props.onNotice).toHaveBeenCalledWith({ kind: 'other', message: 'Paused()' });
    expect(mockWriteContract).not.toHaveBeenCalled();
  });

  it('restarts the modal when only its own claims changed the list, without a retry', async () => {
    mockPrepareClaim.mockRejectedValue(new RevertError('Paused()'));
    const { props, claim } = setup();
    // An earlier own claim moved a cursor: no concurrent claim, but the shown list re-indexes.
    props.refetchClaimableBatches.mockResolvedValue({
      steps: [REBUILT],
      change: 'own-claims',
    });

    await claim();

    expect(props.onBatchesRebuilt).toHaveBeenCalledTimes(1);
    expect(mockPrepareClaim).toHaveBeenCalledTimes(1);
    expect(props.onNotice).toHaveBeenCalledWith({ kind: 'other', message: 'Paused()' });
  });

  it('restarts the modal after an on-chain failure that re-indexed the list', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    mockWaitForTransactionReceipt.mockResolvedValue({ status: 'reverted', transactionHash: HASH });
    const { props, claim } = setup();
    props.refetchClaimableBatches.mockResolvedValue({
      steps: [REBUILT],
      change: 'own-claims',
    });

    await claim();

    expect(props.onNotice).toHaveBeenCalledWith({ kind: 'reverted-after-simulation' });
    expect(props.onBatchesRebuilt).toHaveBeenCalledTimes(1);
  });

  it('logs the original error before reporting it', async () => {
    const error = new Error('rpc down');
    mockPrepareClaim.mockRejectedValue(error);
    const { claim } = setup();

    await claim();

    expect(console.error).toHaveBeenCalledWith('Failed to claim staking incentives', error);
  });

  it('waits for the receipt for a bounded time and records the claimed batch', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    const { claim } = setup();

    await claim();

    expect(mockWaitForTransactionReceipt).toHaveBeenCalledWith(
      expect.objectContaining({
        hash: HASH,
        timeout: 20 * 60 * 1000,
        onReplaced: expect.any(Function),
      }),
    );
    expect(ownClaims()).toEqual(claimedThroughOf(FIRST));
  });

  it('stays pending while the receipt is awaited, and clears once it settles', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    const settle = settleLater();
    const { result } = setup();

    let claiming: Promise<void> = Promise.resolve();
    await prepareOnly(result, FIRST);
    await act(async () => {
      claiming = result.current.confirmPreparedClaim();
    });
    expect(result.current.claimButtonState).toBe('pending');
    expect(result.current.pendingHash).toBe(HASH);

    await act(async () => {
      settle({ status: 'success', transactionHash: HASH });
      await claiming;
    });
    expect(result.current.claimButtonState).toBe('idle');
    expect(result.current.pendingHash).toBeUndefined();
  });

  it('keeps a timed-out claim pending, across a remount, and refuses to send another', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    mockWaitForTransactionReceipt.mockRejectedValue(
      new WaitForTransactionReceiptTimeoutError({ hash: HASH }),
    );
    const first = setup();

    await first.claim();

    expect(first.props.onNotice).toHaveBeenCalledWith({
      kind: 'still-pending',
      hash: HASH,
      timedOut: true,
    });
    first.unmount();

    const reopened = setup();
    expect(reopened.result.current.claimButtonState).toBe('pending');
    await reopened.claim();
    expect(mockWriteContract).toHaveBeenCalledTimes(1);
    expect(reopened.props.onNotice).toHaveBeenCalledWith({
      kind: 'already-in-flight',
      message: expect.stringContaining(HASH),
    });
  });

  it('keeps the hash when the receipt wait fails', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    mockWaitForTransactionReceipt.mockRejectedValue(new Error('rpc down'));
    const { props, claim, result } = setup();

    await claim();

    expect(props.onNotice).toHaveBeenCalledWith({
      kind: 'still-pending',
      hash: HASH,
      timedOut: false,
    });
    expect(result.current.pendingHash).toBe(HASH);
    expect(props.onSuccess).not.toHaveBeenCalled();
  });

  it.each([
    ['cancelled', { kind: 'wallet-rejected' }],
    ['replaced', { kind: 'reverted-after-simulation' }],
  ])(
    'does not report a claim when the transaction was %s in the wallet',
    async (reason, expected) => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      mockWaitForTransactionReceipt.mockImplementation(
        async ({ onReplaced }: { onReplaced: (r: { reason: string }) => void }) => {
          onReplaced({ reason });
          return { status: 'success', transactionHash: '0xother' };
        },
      );
      const { props, claim } = setup();

      await claim();

      expect(props.onSuccess).not.toHaveBeenCalled();
      expect(props.onNotice).toHaveBeenCalledWith(expected);
      expect(mockWriteContract).toHaveBeenCalledTimes(1);
      expect(props.onNotice.mock.invocationCallOrder[0]).toBeLessThan(
        props.refetchClaimableBatches.mock.invocationCallOrder[0],
      );
    },
  );

  it('reports a repriced transaction that succeeded as claimed', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    mockWaitForTransactionReceipt.mockImplementation(
      async ({ onReplaced }: { onReplaced: (r: { reason: string }) => void }) => {
        onReplaced({ reason: 'repriced' });
        return { status: 'success', transactionHash: '0xrepriced' };
      },
    );
    const { props, claim } = setup();

    await claim();

    expect(props.onSuccess).toHaveBeenCalledTimes(1);
    expect(props.onNotice).not.toHaveBeenCalled();
  });

  it('reports a missing mainnet client before the wallet opens, and leaves no pending claim', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    mockGetPublicClient.mockReturnValue(undefined);
    const { props, claim } = setup();

    await claim();

    expect(props.onNotice).toHaveBeenCalledWith({
      kind: 'other',
      message: 'No Ethereum mainnet client is configured',
    });
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(store.getState().govern.pendingClaims[ACCOUNT]).toBeUndefined();
  });

  it('refuses to claim without a connected wallet, before preparing anything', async () => {
    mockAccount.current = undefined;
    const { props, claim } = setup();

    await claim();

    expect(props.onNotice).toHaveBeenCalledWith({
      kind: 'other',
      message: 'Connect a wallet to claim',
    });
    expect(mockPrepareClaim).not.toHaveBeenCalled();
  });

  it('passes a refresh failure that is not `other` through as its own kind', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    mockWaitForTransactionReceipt.mockResolvedValue({ status: 'reverted', transactionHash: HASH });
    const { props, claim } = setup();
    props.refetchClaimableBatches.mockRejectedValue(new Error('rejected'));

    await claim();

    expect(props.onNotice).toHaveBeenNthCalledWith(2, { kind: 'wallet-rejected' });
  });

  it('still reports the on-chain failure when the refresh after it fails', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    mockWaitForTransactionReceipt.mockResolvedValue({ status: 'reverted', transactionHash: HASH });
    const { props, claim } = setup();
    props.refetchClaimableBatches.mockRejectedValue(new Error('rate limited'));

    await claim();

    expect(props.onNotice).toHaveBeenCalledTimes(2);
    expect(props.onNotice).toHaveBeenNthCalledWith(1, { kind: 'reverted-after-simulation' });
    expect(props.onNotice).toHaveBeenNthCalledWith(2, {
      kind: 'refresh-failed',
      message: 'rate limited',
    });
    expect(console.error).toHaveBeenCalledWith(expect.stringContaining(HASH));
  });

  it('refreshes after a revert that follows a successful simulation, without resending', async () => {
    mockPrepareClaim.mockResolvedValue(prepared(FIRST));
    mockWaitForTransactionReceipt.mockResolvedValue({ status: 'reverted' });
    const { props, claim } = setup();

    await claim();

    expect(mockWriteContract).toHaveBeenCalledTimes(1);
    expect(props.refetchClaimableBatches).toHaveBeenCalledTimes(1);
    expect(props.onNotice).toHaveBeenCalledWith({ kind: 'reverted-after-simulation' });
    expect(props.onNotice.mock.invocationCallOrder[0]).toBeLessThan(
      props.refetchClaimableBatches.mock.invocationCallOrder[0],
    );
    expect(props.onSuccess).not.toHaveBeenCalled();
    expect(ownClaims()).toEqual({});
  });

  describe('the pending claim', () => {
    const timeOut = () =>
      mockWaitForTransactionReceipt.mockRejectedValue(
        new WaitForTransactionReceiptTimeoutError({ hash: HASH }),
      );

    it('refuses a claim from a reopened modal while the first is still being prepared, and drops the closed one', async () => {
      const finishPrepare = prepareLater();
      const first = setup();
      let firstClaim: Promise<void> = Promise.resolve();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        firstClaim = first.result.current.confirmPreparedClaim();
      });
      first.unmount();

      const reopened = setup();
      expect(reopened.result.current.claimButtonState).not.toBe('idle');
      // The first run will still reach the wallet, so its entry cannot be dismissed.
      expect(reopened.result.current.canDismissPendingClaim).toBe(false);
      await reopened.claim();
      expect(reopened.props.onNotice).toHaveBeenCalledWith({
        kind: 'already-in-flight',
        message: 'A claim is already being prepared. Finish it in your wallet first.',
      });
      expect(mockPrepareClaim).toHaveBeenCalledTimes(1);

      await act(async () => {
        finishPrepare(prepared(FIRST));
        await firstClaim;
      });
      // Its modal closed before the wallet opened, so the first claim is dropped, not sent.
      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(pendingStatuses()).toEqual([]);
    });

    it('lets a reopened modal dismiss a claim whose wallet never answered', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      // The wallet prompt was closed without an answer: no hash ever comes back.
      mockWriteContract.mockReturnValueOnce(new Promise(() => undefined));
      const first = setup();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        first.result.current.confirmPreparedClaim();
      });
      // While this mount is still sending, the entry is not stale.
      expect(first.result.current.canDismissPendingClaim).toBe(false);
      first.unmount();

      const reopened = setup();
      expect(reopened.result.current.claimButtonState).not.toBe('idle');
      expect(reopened.result.current.canDismissPendingClaim).toBe(true);
      act(() => reopened.result.current.dismissPendingClaim());

      expect(reopened.result.current.claimButtonState).toBe('idle');
      // Dismissing a claim that was never sent leaves the list as it is.
      expect(reopened.props.refetchClaimableBatches).not.toHaveBeenCalled();
      await reopened.claim();
      expect(mockWriteContract).toHaveBeenCalledTimes(2);
    });

    it('keeps a newer claim guarded when a dismissed one fails later', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      let rejectFirstWallet: (error: Error) => void = () => undefined;
      mockWriteContract.mockReturnValueOnce(
        new Promise((_, reject) => {
          rejectFirstWallet = reject;
        }),
      );
      const first = setup();
      let firstClaim: Promise<void> = Promise.resolve();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        firstClaim = first.result.current.confirmPreparedClaim();
      });
      first.unmount();
      const reopened = setup();
      act(() => reopened.result.current.dismissPendingClaim());
      // The newer claim is still being prepared when the dismissed wallet request fails.
      mockPrepareClaim.mockReturnValueOnce(new Promise(() => undefined));
      await prepareOnly(reopened.result, FIRST);
      await act(async () => {
        reopened.result.current.confirmPreparedClaim();
      });

      await act(async () => {
        rejectFirstWallet(new Error('rejected'));
        await firstClaim;
      });

      expect(pendingStatuses()).toEqual(['preparing']);
      expect(reopened.result.current.claimButtonState).not.toBe('idle');
    });

    it('keeps a newer claim guarded when a dismissed one is signed and mined later', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const signFirst = signLater();
      // The dismissed claim mines at once; the newer one is still awaited.
      mockWaitForTransactionReceipt.mockImplementation(({ hash }: { hash: string }) =>
        hash === OLD_HASH ? Promise.resolve({ status: 'success' }) : new Promise(() => undefined),
      );
      const first = setup();
      let firstClaim: Promise<void> = Promise.resolve();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        firstClaim = first.result.current.confirmPreparedClaim();
      });
      first.unmount();
      const reopened = setup();
      act(() => reopened.result.current.dismissPendingClaim());
      await prepareOnly(reopened.result, FIRST);
      await act(async () => {
        reopened.result.current.confirmPreparedClaim();
      });
      expect(pendingStatuses()).toEqual([`waiting ${HASH}`]);

      await act(async () => {
        signFirst(OLD_HASH);
        await firstClaim;
      });

      expect(pendingStatuses()).toEqual([`waiting ${HASH}`]);
      expect(reopened.result.current.claimButtonState).not.toBe('idle');
    });

    it('guards the hash of a dismissed claim that is signed anyway', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const signFirst = signLater();
      mockWaitForTransactionReceipt.mockReturnValue(new Promise(() => undefined));
      const first = setup();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        first.result.current.confirmPreparedClaim();
      });
      first.unmount();
      const reopened = setup();
      act(() => reopened.result.current.dismissPendingClaim());
      expect(reopened.result.current.claimButtonState).toBe('idle');

      await act(async () => {
        signFirst(OLD_HASH);
        await Promise.resolve();
      });

      expect(pendingStatuses()).toEqual([`waiting ${OLD_HASH}`]);
      expect(reopened.result.current.claimButtonState).not.toBe('idle');
    });

    it('guards a dismissed claim signed while a newer one holds the guard, after the newer settles', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const signFirst = signLater();
      let settleNewer: (receipt: unknown) => void = () => undefined;
      mockWaitForTransactionReceipt.mockImplementation(({ hash }: { hash: string }) =>
        hash === OLD_HASH
          ? new Promise(() => undefined)
          : new Promise((resolve) => {
              settleNewer = resolve;
            }),
      );
      const first = setup();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        first.result.current.confirmPreparedClaim();
      });
      first.unmount();
      const reopened = setup();
      act(() => reopened.result.current.dismissPendingClaim());
      let newerClaim: Promise<void> = Promise.resolve();
      await prepareOnly(reopened.result, FIRST);
      await act(async () => {
        newerClaim = reopened.result.current.confirmPreparedClaim();
      });

      await act(async () => {
        signFirst(OLD_HASH);
        await Promise.resolve();
      });
      expect(pendingStatuses()).toEqual([`waiting ${HASH}`, `waiting ${OLD_HASH}`]);

      await act(async () => {
        settleNewer({ status: 'success', transactionHash: HASH });
        await newerClaim;
      });
      expect(pendingStatuses()).toEqual([`waiting ${OLD_HASH}`]);
      expect(reopened.result.current.claimButtonState).not.toBe('idle');
      await reopened.claim();
      expect(reopened.props.onNotice).toHaveBeenCalledWith({
        kind: 'already-in-flight',
        message: stillPendingMessage(OLD_HASH),
      });
      expect(mockWriteContract).toHaveBeenCalledTimes(2);
    });

    it('refreshes a reopened modal when a claim an earlier modal sent confirms', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const settle = settleLater();
      const first = setup();
      let firstClaim: Promise<void> = Promise.resolve();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        firstClaim = first.result.current.confirmPreparedClaim();
      });
      first.unmount();
      const reopened = setup();
      expect(reopened.props.refetchClaimableBatches).not.toHaveBeenCalled();

      await act(async () => {
        settle({ status: 'success', transactionHash: HASH });
        await firstClaim;
      });

      expect(reopened.props.refetchClaimableBatches).toHaveBeenCalledTimes(1);
      expect(reopened.props.onBatchesRebuilt).toHaveBeenCalledTimes(1);
      expect(first.props.refetchClaimableBatches).not.toHaveBeenCalled();
    });

    it('does not refresh for a claim of the account it switched away from', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const settle = settleLater();
      const first = setup();
      let firstClaim: Promise<void> = Promise.resolve();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        firstClaim = first.result.current.confirmPreparedClaim();
      });
      first.unmount();
      const reopened = setup();
      mockAccount.current = OTHER_ACCOUNT;
      reopened.rerender();

      await act(async () => {
        settle({ status: 'success', transactionHash: HASH });
        await firstClaim;
      });

      expect(reopened.props.refetchClaimableBatches).not.toHaveBeenCalled();
    });

    it("refreshes once for the mount's own claim, not again from the settle watcher", async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const settle = settleLater();
      const { props, result } = setup();
      let claiming: Promise<void> = Promise.resolve();
      await prepareOnly(result, FIRST);
      await act(async () => {
        claiming = result.current.confirmPreparedClaim();
      });
      expect(pendingStatuses()).toEqual([`waiting ${HASH}`]);

      await act(async () => {
        settle({ status: 'success', transactionHash: HASH });
        await claiming;
      });

      expect(props.onSuccess).toHaveBeenCalledTimes(1);
      expect(props.refetchClaimableBatches).toHaveBeenCalledTimes(1);
    });

    it('does not refresh when an earlier modal claim is dropped before it was sent', async () => {
      const finishPrepare = prepareLater();
      const first = setup();
      let firstClaim: Promise<void> = Promise.resolve();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        firstClaim = first.result.current.confirmPreparedClaim();
      });
      first.unmount();
      const reopened = setup();
      expect(pendingStatuses()).toEqual(['preparing']);

      await act(async () => {
        finishPrepare(Promise.reject(new Error('rpc down')));
        await firstClaim;
      });

      expect(pendingStatuses()).toEqual([]);
      expect(reopened.props.refetchClaimableBatches).not.toHaveBeenCalled();
    });

    it('records the window ends of the transaction it sent', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const settle = settleLater();
      const { props, result } = setup();
      let claiming: Promise<void> = Promise.resolve();
      await prepareOnly(result, FIRST);
      await act(async () => {
        claiming = result.current.confirmPreparedClaim();
      });
      await act(async () => {
        settle({ status: 'success', transactionHash: HASH });
        await claiming;
      });

      // The end of each prepared window, taken when it was sent.
      expect(ownClaims()).toEqual(claimedThroughOf(FIRST));
      expect(props.onSuccess).toHaveBeenCalledTimes(1);
    });

    it('records a claim before clearing its entry, so another mount reads it as its own', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const { claim } = setup();
      // Every state the store passes through: the own claim must be there before the entry goes.
      const seen: { own: object; entries: string[] }[] = [];
      const unsubscribe = store.subscribe(() =>
        seen.push({ own: ownClaims(), entries: pendingStatuses() }),
      );

      await claim();
      unsubscribe();

      const cleared = seen.findIndex(({ entries }) => entries.length === 0);
      expect(seen[cleared - 1]).toEqual({
        own: claimedThroughOf(FIRST),
        entries: [`waiting ${HASH}`],
      });
    });

    it('names the sent hash of a claim behind one still being prepared', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const signFirst = signLater();
      mockWaitForTransactionReceipt.mockReturnValue(new Promise(() => undefined));
      const first = setup();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        first.result.current.confirmPreparedClaim();
      });
      first.unmount();
      const reopened = setup();
      act(() => reopened.result.current.dismissPendingClaim());
      mockPrepareClaim.mockReturnValueOnce(new Promise(() => undefined));
      await prepareOnly(reopened.result, FIRST);
      await act(async () => {
        reopened.result.current.confirmPreparedClaim();
      });

      await act(async () => {
        signFirst(OLD_HASH);
        await Promise.resolve();
      });
      expect(pendingStatuses()).toEqual(['preparing', `waiting ${OLD_HASH}`]);

      expect(reopened.result.current.pendingHash).toBe(OLD_HASH);
      await reopened.claim();
      expect(reopened.props.onNotice).toHaveBeenCalledWith({
        kind: 'already-in-flight',
        message: stillPendingMessage(OLD_HASH),
      });
    });

    it('reports the preparing button state only while the claim is being prepared', async () => {
      const finishPrepare = prepareLater();
      const { result } = setup();
      let claiming: Promise<void> = Promise.resolve();
      await prepareOnly(result, FIRST);
      await act(async () => {
        claiming = result.current.confirmPreparedClaim();
      });
      expect(result.current.claimButtonState).toBe('preparing');

      await act(async () => {
        finishPrepare(prepared(FIRST));
        await claiming;
      });
      expect(result.current.claimButtonState).toBe('idle');
    });

    it('refuses a second click before the first has re-rendered', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const { props, result } = setup();
      await prepareOnly(result, FIRST);

      await act(async () => {
        const { confirmPreparedClaim } = result.current;
        await Promise.all([confirmPreparedClaim(), confirmPreparedClaim()]);
      });

      expect(mockPrepareClaim).toHaveBeenCalledTimes(1);
      expect(mockWriteContract).toHaveBeenCalledTimes(1);
      expect(props.onNotice).toHaveBeenCalledWith({
        kind: 'already-in-flight',
        message: 'A claim is already being prepared. Finish it in your wallet first.',
      });
    });

    it.each<[string, () => void, ClaimStep[]]>([
      [
        'the prepare fails',
        () => mockPrepareClaim.mockRejectedValueOnce(new Error('rpc down')),
        [REBUILT],
      ],
      [
        'the wallet rejects',
        () => {
          mockPrepareClaim.mockResolvedValue(prepared(FIRST));
          mockWriteContract.mockRejectedValueOnce(new Error('rejected'));
        },
        [REBUILT],
      ],
      [
        'a concurrent claim stopped it for review',
        () => mockPrepareClaim.mockRejectedValueOnce(new RevertError('cursor moved')),
        [REBUILT],
      ],
      [
        'nothing is left to claim',
        () => mockPrepareClaim.mockRejectedValueOnce(new RevertError('cursor moved')),
        [],
      ],
    ])('is cleared when %s, so the next claim can send', async (_, fail, rebuiltBatches) => {
      fail();
      const { claim, props, result } = setup(rebuiltBatches);
      await claim();
      expect(result.current.claimButtonState).toBe('idle');
      const sendsBefore = mockWriteContract.mock.calls.length;

      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      mockWriteContract.mockResolvedValue(HASH);
      await claim();
      expect(mockWriteContract).toHaveBeenCalledTimes(sendsBefore + 1);
      expect(mockWriteContract).toHaveBeenLastCalledWith(
        {},
        { args: FIRST.batch, gas: BigInt(100) },
      );
      expect(props.onNotice).not.toHaveBeenCalledWith(
        expect.objectContaining({ kind: 'already-in-flight' }),
      );
    });

    it.each([
      ['reverted', { status: 'reverted', transactionHash: HASH }, undefined],
      ['cancelled', { status: 'success', transactionHash: '0xother' }, 'cancelled'],
      ['replaced', { status: 'success', transactionHash: '0xother' }, 'replaced'],
    ])(
      'is cleared after a %s receipt, so a new claim can be signed',
      async (_, receipt, reason) => {
        mockPrepareClaim.mockResolvedValue(prepared(FIRST));
        mockWaitForTransactionReceipt.mockImplementationOnce(
          async ({ onReplaced }: { onReplaced: (r: { reason: string }) => void }) => {
            if (reason) onReplaced({ reason });
            return receipt;
          },
        );
        const { claim, result } = setup();

        await claim();
        expect(result.current.pendingHash).toBeUndefined();
        expect(result.current.claimButtonState).toBe('idle');

        await claim();
        expect(mockWriteContract).toHaveBeenCalledTimes(2);
      },
    );

    it('is kept per account', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      timeOut();
      const { claim, result, rerender } = setup();
      await claim();
      expect(result.current.pendingHash).toBe(HASH);

      mockAccount.current = OTHER_ACCOUNT;
      rerender();
      expect(result.current.claimButtonState).toBe('idle');
      mockWaitForTransactionReceipt.mockResolvedValue({ status: 'success' });
      await claim();
      expect(mockWriteContract).toHaveBeenCalledTimes(2);

      mockAccount.current = ACCOUNT;
      mockGetTransactionReceipt.mockResolvedValue({ status: 'success', transactionHash: HASH });
      rerender();
      await act(async () => undefined);
      expect(result.current.pendingHash).toBeUndefined();
    });

    it('is not looked up while its receipt is still awaited', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      settleLater();
      const first = setup();
      await prepareOnly(first.result, FIRST);
      await act(async () => {
        first.result.current.confirmPreparedClaim();
      });
      first.unmount();

      const reopened = setup();
      await act(async () => undefined);

      expect(reopened.result.current.pendingHash).toBe(HASH);
      expect(mockGetTransactionReceipt).not.toHaveBeenCalled();
      // It may still mine, so it cannot be dismissed.
      expect(reopened.result.current.canDismissPendingClaim).toBe(false);
      act(() => reopened.result.current.dismissPendingClaim());
      expect(pendingStatuses()).toEqual([`waiting ${HASH}`]);
    });

    describe('after the wait timed out', () => {
      beforeEach(() => jest.useFakeTimers());
      afterEach(() => jest.useRealTimers());

      const timedOutClaim = async () => {
        mockPrepareClaim.mockResolvedValue(prepared(FIRST));
        timeOut();
        const view = setup();
        await view.claim();
        return view;
      };
      const poll = () => act(async () => jest.advanceTimersByTime(PENDING_RECEIPT_POLL_MS));

      it.each([
        ['success', true],
        ['reverted', false],
      ])('keeps looking for the receipt and reports a late %s receipt', async (status, claimed) => {
        const { props, result } = await timedOutClaim();
        await poll();
        expect(result.current.pendingHash).toBe(HASH);
        expect(props.onLateReceipt).not.toHaveBeenCalled();

        mockGetTransactionReceipt.mockResolvedValue({ status, transactionHash: HASH });
        await poll();

        expect(props.onLateReceipt).toHaveBeenCalledWith({ hash: HASH, claimed });
        expect(props.refetchClaimableBatches).toHaveBeenCalledTimes(1);
        // A late confirmation still counts as an own claim; a revert does not.
        expect(ownClaims()).toEqual(claimed ? claimedThroughOf(FIRST) : {});
        expect(result.current.pendingHash).toBeUndefined();
        expect(result.current.claimButtonState).toBe('idle');
      });

      it('logs a late receipt that reverted, with its hash', async () => {
        await timedOutClaim();
        mockGetTransactionReceipt.mockResolvedValue({ status: 'reverted', transactionHash: HASH });

        await poll();

        expect(console.error).toHaveBeenCalledWith(`Claim transaction ${HASH} reverted`);
      });

      it('records a late confirmation before refreshing the list', async () => {
        const { props } = await timedOutClaim();
        let ownAtRefresh: object | undefined;
        props.refetchClaimableBatches.mockImplementation(async () => {
          ownAtRefresh = ownClaims();
          return { steps: [], change: 'none' };
        });
        mockGetTransactionReceipt.mockResolvedValue({ status: 'success', transactionHash: HASH });

        await poll();

        expect(ownAtRefresh).toEqual(claimedThroughOf(FIRST));
      });

      it('records what the claim moved when sent, whatever a reopened modal has loaded', async () => {
        const { unmount } = await timedOutClaim();
        unmount();
        // The reopened modal's cursors are still loading, so it knows of no claimed cursors.
        setup();
        mockGetTransactionReceipt.mockResolvedValue({ status: 'success', transactionHash: HASH });

        await poll();

        expect(ownClaims()).toEqual(claimedThroughOf(FIRST));
      });

      it('looks the receipt up on mainnet', async () => {
        const { unmount } = await timedOutClaim();
        unmount();
        mockGetPublicClient.mockClear();

        setup();
        await poll();

        expect(mockGetPublicClient).toHaveBeenCalledWith({}, { chainId: 1 });
        expect(mockGetTransactionReceipt).toHaveBeenCalled();
      });

      it('logs and skips the lookup when there is no mainnet client', async () => {
        const { unmount } = await timedOutClaim();
        unmount();
        mockGetPublicClient.mockReturnValue(undefined);
        mockGetTransactionReceipt.mockClear();

        setup();
        await poll();

        expect(mockGetTransactionReceipt).not.toHaveBeenCalled();
        expect(console.error).toHaveBeenCalledWith(
          `No Ethereum mainnet client to check claim transaction ${HASH}`,
        );
      });

      it('reports a late receipt once when two lookups overlap', async () => {
        const { props } = await timedOutClaim();
        const lookups: ((receipt: unknown) => void)[] = [];
        mockGetTransactionReceipt.mockImplementation(
          () =>
            new Promise((resolve) => {
              lookups.push(resolve);
            }),
        );
        await poll();
        await poll();
        expect(lookups.length).toBeGreaterThanOrEqual(2);

        await act(async () => {
          lookups.forEach((resolve) => resolve({ status: 'success', transactionHash: HASH }));
        });

        expect(props.onLateReceipt).toHaveBeenCalledTimes(1);
        expect(props.refetchClaimableBatches).toHaveBeenCalledTimes(1);
      });

      it('reports nothing for a lookup that resolves after the claim was dismissed', async () => {
        const { props, result } = await timedOutClaim();
        let resolveLookup: (receipt: unknown) => void = () => undefined;
        mockGetTransactionReceipt.mockReturnValue(
          new Promise((resolve) => {
            resolveLookup = resolve;
          }),
        );
        await poll();

        act(() => result.current.dismissPendingClaim());
        await act(async () => resolveLookup({ status: 'success', transactionHash: HASH }));

        expect(props.onLateReceipt).not.toHaveBeenCalled();
      });

      it('logs a failed lookup, but not a receipt that does not exist yet', async () => {
        await timedOutClaim();
        jest.mocked(console.error).mockClear();

        await poll();
        expect(console.error).not.toHaveBeenCalled();

        mockGetTransactionReceipt.mockRejectedValue(new Error('rpc down'));
        await poll();
        expect(console.error).toHaveBeenCalledWith(
          `Could not check claim transaction ${HASH}`,
          expect.any(Error),
        );
      });

      it('tells the user once that the lookup is failing, and keeps polling', async () => {
        const { props, result } = await timedOutClaim();
        props.onNotice.mockClear();
        mockGetTransactionReceipt.mockRejectedValue(new Error('rpc down'));

        await poll();
        await poll();

        expect(props.onReceiptLookupFailed).toHaveBeenCalledTimes(1);
        expect(props.onReceiptLookupFailed).toHaveBeenCalledWith({ hash: HASH });
        // Not a claim failure: the transaction may still mine.
        expect(props.onNotice).not.toHaveBeenCalled();
        mockGetTransactionReceipt.mockResolvedValue({ status: 'success', transactionHash: HASH });
        await poll();
        expect(props.onLateReceipt).toHaveBeenCalledWith({ hash: HASH, claimed: true });
        expect(result.current.pendingHash).toBeUndefined();
      });

      it('polls every unconfirmed claim, not only the first', async () => {
        mockPrepareClaim.mockResolvedValue(prepared(FIRST));
        const signFirst = signLater();
        timeOut();
        const first = setup();
        await prepareOnly(first.result, FIRST);
        await act(async () => {
          first.result.current.confirmPreparedClaim();
        });
        first.unmount();
        const reopened = setup();
        act(() => reopened.result.current.dismissPendingClaim());
        await reopened.claim();
        await act(async () => {
          signFirst(OLD_HASH);
        });
        expect(pendingStatuses()).toEqual([`unconfirmed ${HASH}`, `unconfirmed ${OLD_HASH}`]);

        // Only the dismissed claim, second in the list, has mined.
        mockGetTransactionReceipt.mockImplementation(({ hash }: { hash: string }) =>
          hash === OLD_HASH
            ? Promise.resolve({ status: 'success', transactionHash: OLD_HASH })
            : Promise.reject(new TransactionReceiptNotFoundError({ hash: HASH })),
        );
        await poll();

        expect(reopened.props.onLateReceipt).toHaveBeenCalledWith({
          hash: OLD_HASH,
          claimed: true,
        });
        // Once, by the poll: an `unconfirmed` entry that clears is not a claim settling elsewhere.
        expect(reopened.props.refetchClaimableBatches).toHaveBeenCalledTimes(1);
        expect(pendingStatuses()).toEqual([`unconfirmed ${HASH}`]);
      });

      it('can be dismissed, for a hash the wallet replaced', async () => {
        const { result } = await timedOutClaim();
        expect(result.current.canDismissPendingClaim).toBe(true);

        act(() => result.current.dismissPendingClaim());

        expect(result.current.pendingHash).toBeUndefined();
        expect(result.current.claimButtonState).toBe('idle');
        mockGetTransactionReceipt.mockClear();
        await poll();
        expect(mockGetTransactionReceipt).not.toHaveBeenCalled();
      });
    });
  });
  describe('review before the wallet (review B1, B3)', () => {
    it('the first click only prepares: it shows the claim, its ETH and gas, and sends nothing', async () => {
      const { result } = setup();
      mockPrepareClaim.mockResolvedValue(prepared(FIRST, { value: BigInt(7) }));

      await act(() => result.current.prepareClaimForStep(FIRST));

      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(result.current.prepared).toMatchObject({
        differences: [],
        reviewedAgainst: 'plan',
        summary: { value: BigInt(7), gas: BigInt(100), numClaimedEpochs: 1 },
      });
      expect(pendingStatuses()).toEqual([]);
    });

    it('lists how the prepared claim differs from the plan step the user reviewed', async () => {
      const { result } = setup();
      mockPrepareClaim.mockResolvedValue(prepared(FIRST, { returnAmount: BigInt(5), toEpoch: 11 }));

      await act(() => result.current.prepareClaimForStep(FIRST));

      expect(result.current.prepared?.differences.map((d) => d.kind)).toEqual([
        'epochs',
        'returnAmount',
      ]);
    });

    it("simulates with the step's live numClaimedEpochs", async () => {
      const step = { ...FIRST, numClaimedEpochs: 3 };
      mockPrepareClaim.mockResolvedValue(prepared(step));
      const { result } = setup();

      await act(() => result.current.prepareClaimForStep(step));

      expect(mockPrepareClaim).toHaveBeenCalledWith(step.batch, ACCOUNT, BigInt(3));
    });

    it('confirming re-simulates and sends only what was confirmed', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const { result } = setup();

      await act(() => result.current.prepareClaimForStep(FIRST));
      await act(() => result.current.confirmPreparedClaim());

      expect(mockPrepareClaim).toHaveBeenCalledTimes(2);
      expect(mockWriteContract).toHaveBeenCalledTimes(1);
      expect(result.current.prepared).toBeNull();
    });

    it.each([
      ['a changed epoch range', { toEpoch: 11 }, 'epochs'],
      ['a changed return', { returnAmount: BigInt(1) }, 'returnAmount'],
      ['a changed incentive', { incentive: BigInt(1) }, 'incentive'],
      ['more ETH', { value: BigInt(1) }, 'value'],
    ])(
      'asks again, sending nothing, when the re-simulation finds %s',
      async (_, overrides, kind) => {
        const { props, result } = setup();
        mockPrepareClaim
          .mockResolvedValueOnce(prepared(FIRST))
          .mockResolvedValueOnce(prepared(FIRST, overrides));

        await act(() => result.current.prepareClaimForStep(FIRST));
        await act(() => result.current.confirmPreparedClaim());

        expect(mockWriteContract).not.toHaveBeenCalled();
        expect(props.onNotice).toHaveBeenCalledWith({ kind: 'confirmation-required' });
        expect(result.current.prepared).toMatchObject({
          reviewedAgainst: 'previous-preparation',
          differences: [expect.objectContaining({ kind })],
        });
        expect(pendingStatuses()).toEqual([]);

        // Confirming the changed claim sends it, if nothing changes again.
        mockPrepareClaim.mockResolvedValueOnce(prepared(FIRST, overrides));
        await act(() => result.current.confirmPreparedClaim());
        expect(mockWriteContract).toHaveBeenCalledTimes(1);
      },
    );

    it('sends with less ETH than confirmed without asking again', async () => {
      const { result } = setup();
      mockPrepareClaim
        .mockResolvedValueOnce(prepared(FIRST, { value: BigInt(9) }))
        .mockResolvedValueOnce(prepared(FIRST, { value: BigInt(8) }));

      await act(() => result.current.prepareClaimForStep(FIRST));
      await act(() => result.current.confirmPreparedClaim());

      expect(mockWriteContract).toHaveBeenCalledTimes(1);
    });

    it('stops for review when the first preparation reverts after a concurrent claim', async () => {
      const { props, result } = setup();
      mockPrepareClaim.mockRejectedValueOnce(new RevertError('cursor moved'));

      await act(() => result.current.prepareClaimForStep(FIRST));

      expect(props.onNotice).toHaveBeenCalledWith({ kind: 'claims-changed' });
      expect(result.current.prepared).toBeNull();
      expect(mockWriteContract).not.toHaveBeenCalled();
    });

    it('discarding a prepared claim means confirm sends nothing', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const { result } = setup();

      await act(() => result.current.prepareClaimForStep(FIRST));
      act(() => result.current.discardPreparedClaim());
      await act(() => result.current.confirmPreparedClaim());

      expect(mockWriteContract).not.toHaveBeenCalled();
    });

    it('drops a preparation that finishes after the modal unmounted', async () => {
      const finish = prepareLater();
      const { result, unmount } = setup();
      let preparing: Promise<void> = Promise.resolve();
      act(() => {
        preparing = result.current.prepareClaimForStep(FIRST);
      });
      unmount();
      await act(async () => {
        finish(prepared(FIRST));
        await preparing;
      });
      expect(mockWriteContract).not.toHaveBeenCalled();
    });

    it('records each target by chain and address (review B5)', async () => {
      mockPrepareClaim.mockResolvedValue(prepared(FIRST));
      const { claim } = setup();
      await claim();
      expect(Object.keys(ownClaims())).toEqual([
        nomineeKey(100, '0x0000000000000000000000000000000000000001'),
      ]);
    });
  });
});
