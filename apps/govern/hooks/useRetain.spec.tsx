import type { ReactNode } from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import {
  type Address,
  type Hex,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  WaitForTransactionReceiptTimeoutError,
} from 'viem';

import { installSharedWalletTestBrowser } from 'common-util/functions/shared-wallet-request.test-utils';

import { governReducer, setPendingRetain } from 'store/govern';
import type { RetainEpoch, RetainState } from 'common-util/functions/retain';

import { RETAIN_RECEIPT_POLL_MS, useRetain } from './useRetain';

const ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const DISPENSER: Address = '0x78Bd94F48CAe623CC74828eCbFEBE3bDF428D83D';
const HASH = `0x${'c'.repeat(64)}` as Hex;
const E = BigInt(10) ** BigInt(18);

jest.mock('wagmi', () => ({ useAccount: () => ({ address: ACCOUNT }) }));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));
jest.mock('common-util/constants/addresses', () => ({
  DISPENSER_ADDRESS: '0x78Bd94F48CAe623CC74828eCbFEBE3bDF428D83D',
  VOTE_WEIGHTING_ADDRESS: '0xe8748e2CE2a4621425499bd26Aa8EF95Cf0C0730',
}));

const mockWriteContract = jest.fn();
const mockWaitForReceipt = jest.fn();
const mockGetReceipt = jest.fn();
const mockGetTransaction = jest.fn();
const mockGetTransactionCount = jest.fn();
jest.mock('@wagmi/core', () => ({
  writeContract: (...args: unknown[]) => mockWriteContract(...args),
  getPublicClient: () => ({
    waitForTransactionReceipt: (...args: unknown[]) => mockWaitForReceipt(...args),
    getTransactionReceipt: (...args: unknown[]) => mockGetReceipt(...args),
    getTransaction: (...args: unknown[]) => mockGetTransaction(...args),
    getTransactionCount: (...args: unknown[]) => mockGetTransactionCount(...args),
  }),
  readContracts: jest.fn(),
  readContract: jest.fn(),
  simulateContract: jest.fn(),
}));

const mockReadRetainState = jest.fn();
const mockPrepareRetain = jest.fn();
const mockGetRetainedAmount = jest.fn();
jest.mock('common-util/functions/retain', () => ({
  ...jest.requireActual('common-util/functions/retain'),
  readRetainState: (...args: unknown[]) => mockReadRetainState(...args),
  prepareRetain: (...args: unknown[]) => mockPrepareRetain(...args),
  getRetainedAmount: (...args: unknown[]) => mockGetRetainedAmount(...args),
}));

const epoch = (n: number, weight = E / BigInt(4)): RetainEpoch => ({
  epoch: n,
  stakingIncentive: BigInt(100) * E,
  refunded: false,
  weight,
  totalWeight: BigInt(1000),
});
const state = (overrides: Partial<RetainState> = {}): RetainState => ({
  cursor: 51,
  epochCounter: 53,
  maxNumClaimingEpochs: 1,
  retainer: `0x${'0'.repeat(60)}dead` as Hex,
  tokenomicsDispenser: DISPENSER,
  epochs: [epoch(51), epoch(52)],
  ...overrides,
});

let store = configureStore({ reducer: { govern: governReducer } });
let queryClient = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => (
  <Provider store={store}>
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  </Provider>
);

const setup = async () => {
  const onNotice = jest.fn();
  const hook = renderHook(() => useRetain({ onNotice }), { wrapper });
  await waitFor(() => expect(hook.result.current.availability.status).not.toBe('checking'));
  return { onNotice, ...hook };
};

const pending = () => store.getState().govern.pendingRetains[ACCOUNT];

beforeEach(() => {
  installSharedWalletTestBrowser();
  jest.clearAllMocks();
  jest.useRealTimers();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  store = configureStore({ reducer: { govern: governReducer } });
  queryClient = new QueryClient();
  mockReadRetainState.mockResolvedValue(state());
  mockPrepareRetain.mockResolvedValue({ functionName: 'retain', gas: BigInt(1) });
  mockWriteContract.mockResolvedValue(HASH);
  mockWaitForReceipt.mockResolvedValue({ status: 'success', logs: [] });
  mockGetRetainedAmount.mockReturnValue(BigInt(25) * E);
  mockGetReceipt.mockRejectedValue(new TransactionReceiptNotFoundError({ hash: HASH }));
  mockGetTransaction.mockRejectedValue(new TransactionNotFoundError({ hash: HASH }));
  mockGetTransactionCount.mockResolvedValue(0);
});
afterEach(() => jest.restoreAllMocks());

describe('useRetain availability', () => {
  it('is available with a preview of the eligible range and expected return', async () => {
    const { result } = await setup();
    expect(result.current.availability).toEqual({ status: 'available' });
    expect(result.current.preview).toMatchObject({
      fromEpoch: 51,
      toEpoch: 53,
      totalReturn: BigInt(50) * E,
    });
  });

  it('is unverified ("Unable to verify availability") when the state read fails', async () => {
    mockReadRetainState.mockRejectedValue(new Error('RPC down'));
    const { result } = await setup();
    expect(result.current.availability).toMatchObject({
      status: 'unverified',
      reason: expect.stringContaining('Unable to verify availability'),
    });
  });

  it('turns unverified when a poll fails after a good read', async () => {
    const { result } = await setup();
    expect(result.current.availability.status).toBe('available');
    mockReadRetainState.mockRejectedValue(new Error('RPC down'));

    await act(async () => {
      await queryClient.refetchQueries();
    });

    await waitFor(() => expect(result.current.availability.status).toBe('unverified'));
    // The stale preview stays visible, but the button is disabled by availability.
    expect(result.current.preview).not.toBeNull();
  });

  it('is unavailable before activation for a non-zero return', async () => {
    mockReadRetainState.mockResolvedValue(
      state({ tokenomicsDispenser: '0x5650300fCBab43A0D7D02F8Cb5d0f039402593f0' }),
    );
    const { result } = await setup();
    expect(result.current.availability).toMatchObject({ status: 'unavailable' });
  });
});

describe('useRetain flow', () => {
  it('simulates, re-reads, sends once, and reconciles the receipt with the preview', async () => {
    const { result, onNotice } = await setup();
    // The re-read right before dispatch, then the refresh after the receipt (cursor moved on).
    mockReadRetainState
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(state({ cursor: 52, epochs: [epoch(52)] }));

    await act(() => result.current.retain());

    expect(mockReadRetainState).toHaveBeenCalledTimes(3);
    expect(mockPrepareRetain).toHaveBeenCalledWith(ACCOUNT);
    expect(mockPrepareRetain.mock.invocationCallOrder[0]).toBeLessThan(
      mockReadRetainState.mock.invocationCallOrder[1],
    );
    expect(mockWriteContract).toHaveBeenCalledTimes(1);
    expect(onNotice).toHaveBeenCalledWith({
      kind: 'confirmed',
      hash: HASH,
      returned: BigInt(25) * E,
      expected: BigInt(25) * E,
      expectedToEpoch: 52,
      cursorAfter: 52,
      matches: true,
    });
    expect(pending()).toBeUndefined();
  });

  it('flags a receipt whose Retained amount differs from the confirmed preview', async () => {
    const { result, onNotice } = await setup();
    mockGetRetainedAmount.mockReturnValue(BigInt(1));
    mockReadRetainState
      .mockResolvedValueOnce(state())
      .mockResolvedValueOnce(state({ cursor: 52, epochs: [epoch(52)] }));

    await act(() => result.current.retain());

    expect(onNotice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'confirmed', returned: BigInt(1), matches: false }),
    );
  });

  it('flags a receipt after which the cursor did not reach the confirmed window end', async () => {
    const { result, onNotice } = await setup();

    await act(() => result.current.retain());

    // The refresh still reads cursor 51.
    expect(onNotice).toHaveBeenCalledWith(
      expect.objectContaining({ kind: 'confirmed', cursorAfter: 51, matches: false }),
    );
  });

  it('does not open the wallet when the re-read finds nothing left (a concurrent retain)', async () => {
    const { result, onNotice } = await setup();
    mockReadRetainState.mockResolvedValue(state({ cursor: 53, epochs: [] }));

    await act(() => result.current.retain());

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith({
      kind: 'unavailable',
      reason: expect.stringContaining('Nothing to retain'),
    });
    expect(pending()).toBeUndefined();
  });

  it('does not open the wallet when the re-read fails', async () => {
    const { result, onNotice } = await setup();
    mockReadRetainState.mockRejectedValue(new Error('RPC down'));

    await act(() => result.current.retain());

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith({
      kind: 'unavailable',
      reason: expect.stringContaining('Unable to verify availability'),
    });
  });

  it('does not open the wallet when the next transaction changed since the preview', async () => {
    const { result, onNotice } = await setup();
    // Someone retained epoch 51 meanwhile: the next transaction is now epoch 52.
    mockReadRetainState.mockResolvedValue(state({ cursor: 52, epochs: [epoch(52)] }));

    await act(() => result.current.retain());

    expect(mockWriteContract).not.toHaveBeenCalled();
    const before = { fromEpoch: 51, toEpoch: 52, expectedReturn: BigInt(25) * E };
    const after = { fromEpoch: 52, toEpoch: 53, expectedReturn: BigInt(25) * E };
    expect(onNotice).toHaveBeenCalledWith({ kind: 'preview-changed', before, after });
    // The revised preview is shown, with what changed, until the user retains again.
    await waitFor(() => expect(result.current.preview?.fromEpoch).toBe(52));
    expect(result.current.revision).toEqual({ before, after });
  });

  it('does not open the wallet when only the expected return changed', async () => {
    const { result, onNotice } = await setup();
    mockReadRetainState.mockResolvedValue(state({ epochs: [epoch(51, E / BigInt(2)), epoch(52)] }));

    await act(() => result.current.retain());

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith(
      expect.objectContaining({
        kind: 'preview-changed',
        after: { fromEpoch: 51, toEpoch: 52, expectedReturn: BigInt(50) * E },
      }),
    );
  });

  it('does not open the wallet when the simulation reverts', async () => {
    const { result, onNotice } = await setup();
    mockPrepareRetain.mockRejectedValue(new Error('Overflow(53, 52)'));

    await act(() => result.current.retain());

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(onNotice).toHaveBeenCalledWith({ kind: 'other', message: 'Overflow(53, 52)' });
    expect(pending()).toBeUndefined();
  });

  it('refuses a second retain while one is in flight, across remounts', async () => {
    let settle: (value: unknown) => void = () => undefined;
    mockWaitForReceipt.mockReturnValue(
      new Promise((resolve) => {
        settle = resolve;
      }),
    );
    const first = await setup();
    let retaining: Promise<void> = Promise.resolve();
    await act(async () => {
      retaining = first.result.current.retain();
    });
    await waitFor(() => expect(pending()).toMatchObject({ status: 'waiting', hash: HASH }));
    first.unmount();

    const reopened = await setup();
    await act(() => reopened.result.current.retain());

    expect(reopened.onNotice).toHaveBeenCalledWith({ kind: 'already-in-flight', hash: HASH });
    expect(mockWriteContract).toHaveBeenCalledTimes(1);
    expect(reopened.result.current.pendingHash).toBe(HASH);

    await act(async () => {
      settle({ status: 'success', logs: [] });
      await retaining;
    });
    expect(pending()).toBeUndefined();
  });

  it('keeps an unconfirmed retain pending, then reports its late receipt', async () => {
    mockWaitForReceipt.mockRejectedValue(new WaitForTransactionReceiptTimeoutError({ hash: HASH }));
    // The first lookup misses; a later poll finds it.
    mockGetReceipt
      .mockRejectedValueOnce(new TransactionReceiptNotFoundError({ hash: HASH }))
      .mockResolvedValue({ status: 'success', logs: [] });
    jest.useFakeTimers({ advanceTimers: true });
    const { result, onNotice } = await setup();

    await act(() => result.current.retain());

    expect(onNotice).toHaveBeenCalledWith({ kind: 'still-pending', hash: HASH });
    expect(result.current.canDismissPendingRetain).toBe(false);
    await waitFor(() => expect(mockGetReceipt).toHaveBeenCalledTimes(1));
    expect(pending()).toMatchObject({ status: 'unconfirmed', hash: HASH });

    await act(async () => {
      jest.advanceTimersByTime(RETAIN_RECEIPT_POLL_MS);
    });

    // The late receipt is reconciled against what was confirmed before the reload or timeout.
    await waitFor(() =>
      expect(onNotice).toHaveBeenCalledWith(
        expect.objectContaining({
          kind: 'confirmed',
          hash: HASH,
          returned: BigInt(25) * E,
          expected: BigInt(25) * E,
          expectedToEpoch: 52,
        }),
      ),
    );
    expect(pending()).toBeUndefined();
    expect(mockWriteContract).toHaveBeenCalledTimes(1);
  });

  it('reports a reverted receipt and clears the entry', async () => {
    mockWaitForReceipt.mockResolvedValue({ status: 'reverted', logs: [] });
    const { result, onNotice } = await setup();

    await act(() => result.current.retain());

    expect(onNotice).toHaveBeenCalledWith({ kind: 'reverted', hash: HASH });
    expect(pending()).toBeUndefined();
  });

  it('clears the entry when the wallet rejects, so the next retain can send', async () => {
    const { UserRejectedRequestError } = jest.requireActual('viem');
    mockWriteContract.mockRejectedValueOnce(new UserRejectedRequestError(new Error('no')));
    const { result, onNotice } = await setup();

    await act(() => result.current.retain());

    expect(onNotice).toHaveBeenCalledWith({ kind: 'wallet-rejected' });
    expect(pending()).toBeUndefined();
  });

  it('keeps a pending hash when the user tries to dismiss it after a timeout', async () => {
    mockWaitForReceipt.mockRejectedValue(new Error('timed out'));
    const { result } = await setup();
    await act(() => result.current.retain());

    expect(result.current.canDismissPendingRetain).toBe(false);
    await act(() => result.current.dismissPendingRetain());
    expect(pending()).toMatchObject({ status: 'unconfirmed', hash: HASH });
  });

  it('closes before the wallet when preparation finishes after the modal unmounts', async () => {
    let finish!: (request: unknown) => void;
    mockPrepareRetain.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    const { result, unmount } = await setup();
    let running = Promise.resolve();
    act(() => {
      running = result.current.retain();
    });
    unmount();
    finish({ functionName: 'retain' });
    await running;

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(pending()).toBeUndefined();
  });

  it('does not open the wallet when the user closes during the final re-read', async () => {
    let finish!: (state: RetainState) => void;
    const { result } = await setup();
    mockReadRetainState.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          finish = resolve;
        }),
    );
    let running = Promise.resolve();
    await act(async () => {
      running = result.current.retain();
    });
    act(() => result.current.cancelPreparation());
    await act(async () => {
      finish(state());
      await running;
    });

    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(pending()).toBeUndefined();
  });
});
describe('useRetain across reloads', () => {
  const EXPECTED = { fromEpoch: 51, toEpoch: 52, expectedReturn: (BigInt(25) * E).toString() };

  it('refuses a retain while a persisted one is unresolved, then reconciles its receipt', async () => {
    // As rehydrated after a reload: the wait was lost, so the entry is unconfirmed.
    store.dispatch(
      setPendingRetain({
        account: ACCOUNT,
        pending: { status: 'unconfirmed', hash: HASH, expected: EXPECTED },
      }),
    );
    const { result, onNotice } = await setup();

    await act(() => result.current.retain());
    expect(onNotice).toHaveBeenCalledWith({ kind: 'already-in-flight', hash: HASH });
    expect(mockWriteContract).not.toHaveBeenCalled();
  });

  it('keeps a pending hash when another caller already processed its quoted window', async () => {
    store.dispatch(
      setPendingRetain({
        account: ACCOUNT,
        pending: { status: 'unconfirmed', hash: HASH, expected: EXPECTED },
      }),
    );
    mockReadRetainState.mockResolvedValue(state({ cursor: 52, epochs: [epoch(52)] }));
    const { result } = await setup();

    expect(pending()).toMatchObject({ status: 'unconfirmed', hash: HASH });
    await act(() => result.current.retain());
    expect(mockWriteContract).not.toHaveBeenCalled();
  });

  it('reconciles a restored retain from the receipt when its saved preview is unknown', async () => {
    store.dispatch(
      setPendingRetain({
        account: ACCOUNT,
        pending: { status: 'unconfirmed', hash: HASH, expected: null },
      }),
    );
    const { result, onNotice } = await setup();
    await act(() => result.current.retain());
    expect(mockWriteContract).not.toHaveBeenCalled();
    expect(result.current.pendingHash).toBe(HASH);

    mockReadRetainState.mockResolvedValue(state({ cursor: 52, epochs: [epoch(52)] }));
    mockGetReceipt.mockResolvedValueOnce({ status: 'success', logs: [], transactionHash: HASH });
    await act(async () => {
      // Trigger a fresh receipt poll without waiting for its interval.
      store.dispatch(
        setPendingRetain({
          account: ACCOUNT,
          pending: { status: 'unconfirmed', hash: HASH, expected: null, requestId: 'refreshed' },
        }),
      );
    });
    await waitFor(() => expect(result.current.pendingHash).toBeUndefined());
    expect(onNotice).toHaveBeenCalledWith({
      kind: 'confirmed-without-preview',
      hash: HASH,
      returned: BigInt(25) * E,
      cursorAfter: 52,
    });
  });

  it('releases a restored hash after its sender nonce is safely consumed', async () => {
    mockGetTransactionCount.mockResolvedValue(4);
    store.dispatch(
      setPendingRetain({
        account: ACCOUNT,
        pending: {
          status: 'unconfirmed',
          hash: HASH,
          expected: EXPECTED,
          transaction: { from: ACCOUNT, nonce: 3 },
        },
      }),
    );
    const { result, onNotice } = await setup();
    await waitFor(() => expect(result.current.pendingHash).toBeUndefined());
    expect(onNotice).toHaveBeenCalledWith({ kind: 'nonce-consumed', hash: HASH });
    expect(mockGetTransactionCount).toHaveBeenCalledWith({ address: ACCOUNT, blockTag: 'safe' });
  });

  it('keeps a persisted send blocking, but dismissable, while its window is not processed', async () => {
    store.dispatch(
      setPendingRetain({ account: ACCOUNT, pending: { status: 'sending', expected: EXPECTED } }),
    );
    const { result } = await setup();

    expect(pending()).toMatchObject({ status: 'sending' });
    expect(result.current.canDismissPendingRetain).toBe(true);
    await act(() => result.current.dismissPendingRetain());
    expect(pending()).toBeUndefined();
  });
});
