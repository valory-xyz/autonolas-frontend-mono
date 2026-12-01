import type { ReactNode } from 'react';
import { Provider } from 'react-redux';
import { configureStore } from '@reduxjs/toolkit';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { Address, Hex } from 'viem';

import { governReducer, recordOwnClaims, setPendingClaim } from 'store/govern';
import { nomineeKey } from 'common-util/functions/nominee-key';
import type { EpochEffect } from 'common-util/functions/historical-claim-plan';
import type { ClaimPlanInputs } from 'common-util/functions/historical-claim-reads';

import { useClaimableNomineesBatches } from './useClaimableNomineeBatches';

const ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const A = `0x${'0'.repeat(24)}${'a'.repeat(40)}` as Hex;
const B = `0x${'0'.repeat(24)}${'b'.repeat(40)}` as Hex;
const R = `0x${'0'.repeat(24)}${'c'.repeat(40)}` as Hex;
const E = BigInt(10) ** BigInt(18);
// Cursor and own-claim maps are keyed by nominee: chain and address together.
const KA = nomineeKey(100, A);

jest.mock('wagmi', () => ({ useAccount: () => ({ address: ACCOUNT }) }));
const mockReadInputs = jest.fn();
jest.mock('common-util/functions/historical-claim-reads', () => ({
  ...jest.requireActual('common-util/functions/historical-claim-reads'),
  readClaimPlanInputs: (...args: unknown[]) => mockReadInputs(...args),
}));
jest.mock('@wagmi/core', () => ({
  readContracts: jest.fn(),
  readContract: jest.fn(),
  simulateContract: jest.fn(),
}));

/** One epoch per value: a number is an incentive in OLAS, 0 means no effect. */
const effects = (from: number, values: number[]): EpochEffect[] =>
  values.map((v, i) => ({
    epoch: from + i,
    incentive: BigInt(v) * E,
    returnAmount: BigInt(0),
    zeroWeight: false,
  }));

type Target = { target: Hex; cursor: number; values: number[]; removedEpoch?: number };
const inputs = (
  targets: Target[],
  { epochCounter = 43, maxNumClaimingEpochs = 1 } = {},
): ClaimPlanInputs => ({
  bounds: { epochCounter, maxNumClaimingEpochs, maxNumStakingTargets: 10 },
  withheldByChain: {},
  candidates: targets.map((t) => ({
    target: t.target,
    chainId: 100,
    cursor: t.cursor,
    removedEpoch: t.removedEpoch ?? 0,
    isRemoved: !!t.removedEpoch,
  })),
  histories: targets.map((t) => {
    const bound = t.removedEpoch ? Math.min(t.removedEpoch, epochCounter) : epochCounter;
    return {
      target: t.target,
      chainId: 100,
      cursor: t.cursor,
      bound,
      removedEpoch: t.removedEpoch ?? 0,
      epochs: effects(t.cursor, t.values.slice(0, bound - t.cursor)),
    };
  }),
});

let store = configureStore({ reducer: { govern: governReducer } });
let queryClient = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => (
  <Provider store={store}>
    <QueryClientProvider client={queryClient}>{children}</QueryClientProvider>
  </Provider>
);

const setup = async () => {
  const hook = renderHook(() => useClaimableNomineesBatches(), { wrapper });
  await waitFor(() => expect(hook.result.current.isLoadingClaimableBatches).toBe(false));
  return hook;
};

const firstEpochs = (result: { current: ReturnType<typeof useClaimableNomineesBatches> }) =>
  result.current.nomineesToClaimBatches[0]?.entries.map((e) => [e.target, e.fromEpoch]);

beforeEach(() => {
  jest.clearAllMocks();
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
  store = configureStore({ reducer: { govern: governReducer } });
  queryClient = new QueryClient();
});
afterEach(() => jest.restoreAllMocks());

describe('useClaimableNomineesBatches plan', () => {
  it('plans from on-chain cursors in cursor order, with the live epoch limit', async () => {
    mockReadInputs.mockResolvedValue(inputs([{ target: A, cursor: 40, values: [0, 0, 5] }]));
    const { result } = await setup();

    expect(mockReadInputs).toHaveBeenCalledWith(ACCOUNT);
    expect(result.current.nomineesToClaimBatches.map((s) => s.entries[0].fromEpoch)).toEqual([
      40, 41, 42,
    ]);
    expect(result.current.nomineesToClaimBatches.every((s) => s.numClaimedEpochs === 1)).toBe(true);
    expect(result.current.plan?.incentive).toBe(BigInt(5) * E);
  });

  it('includes the eligible history of a removed nominee, up to its removal epoch', async () => {
    mockReadInputs.mockResolvedValue(
      inputs([{ target: R, cursor: 38, values: [0, 4, 9, 9], removedEpoch: 40 }]),
    );
    const { result } = await setup();

    expect(result.current.plan?.targets[0]).toMatchObject({ removedEpoch: 40, bound: 40 });
    expect(result.current.nomineesToClaimBatches.map((s) => s.entries[0].fromEpoch)).toEqual([
      38, 39,
    ]);
    expect(result.current.plan?.incentive).toBe(BigInt(4) * E);
  });

  it('shows a failed first read as an error, not as nothing to claim', async () => {
    mockReadInputs.mockRejectedValue(new Error('RPC down'));
    const { result } = await setup();

    expect(result.current.claimableBatchesError).toBe('RPC down');
    expect(result.current.plan).toBeNull();
  });

  it('does not show an epoch an own claim took when the read lags it', async () => {
    store.dispatch(recordOwnClaims({ [KA]: 41 }));
    mockReadInputs.mockResolvedValue(inputs([{ target: A, cursor: 40, values: [3, 0, 5] }]));
    const { result } = await setup();

    expect(firstEpochs(result)).toEqual([[A, 41]]);
    expect(result.current.plan?.incentive).toBe(BigInt(5) * E);
  });

  // Regression (review B7): a claim left by a reload is reconciled from fresh cursors.
  it('settles a persisted claim once the loaded cursors show its window processed', async () => {
    store.dispatch(
      setPendingClaim({
        account: ACCOUNT,
        run: 1,
        pending: { status: 'sending', claimedThrough: { [KA]: 41 } },
      }),
    );
    mockReadInputs.mockResolvedValue(inputs([{ target: A, cursor: 41, values: [0, 5] }]));

    await setup();

    expect(store.getState().govern.pendingClaims[ACCOUNT]).toBeUndefined();
    expect(store.getState().govern.ownClaimedThrough).toEqual({ [KA]: 41 });
  });

  it('keeps a persisted claim (and so refuses new ones) while its window is not processed', async () => {
    store.dispatch(
      setPendingClaim({
        account: ACCOUNT,
        run: 1,
        pending: { status: 'unconfirmed', hash: '0xa', claimedThrough: { [KA]: 41 } },
      }),
    );
    mockReadInputs.mockResolvedValue(inputs([{ target: A, cursor: 40, values: [3, 5] }]));

    await setup();

    expect(store.getState().govern.pendingClaims[ACCOUNT]).toHaveLength(1);
  });

  it('keeps the cursors of one address on two chains apart (review B5)', async () => {
    store.dispatch(recordOwnClaims({ [nomineeKey(137, A)]: 42 }));
    mockReadInputs.mockResolvedValue(inputs([{ target: A, cursor: 40, values: [3, 0, 5] }]));
    const { result } = await setup();
    // The chain-137 claim does not move the chain-100 nominee.
    expect(firstEpochs(result)).toEqual([[A, 40]]);
  });
});

describe('useClaimableNomineesBatches refetchClaimableBatches', () => {
  it('reports unchanged cursors when nobody claimed meanwhile', async () => {
    mockReadInputs.mockResolvedValue(inputs([{ target: A, cursor: 40, values: [0, 0, 5] }]));
    const { result } = await setup();

    let refresh: Awaited<ReturnType<typeof result.current.refetchClaimableBatches>> | undefined;
    await act(async () => {
      refresh = await result.current.refetchClaimableBatches();
    });
    expect(refresh?.change).toBe('none');
    expect(refresh?.steps).toHaveLength(3);
  });

  it('reports a concurrent change and rebuilds when someone else moved a cursor', async () => {
    mockReadInputs.mockResolvedValueOnce(
      inputs([
        { target: A, cursor: 40, values: [0, 0, 5] },
        { target: B, cursor: 40, values: [1, 0, 0] },
      ]),
    );
    const { result } = await setup();
    mockReadInputs.mockResolvedValueOnce(
      inputs([
        { target: A, cursor: 42, values: [5] },
        { target: B, cursor: 40, values: [1, 0, 0] },
      ]),
    );

    let refresh: Awaited<ReturnType<typeof result.current.refetchClaimableBatches>> | undefined;
    await act(async () => {
      refresh = await result.current.refetchClaimableBatches();
    });
    expect(refresh?.change).toBe('concurrent');
    expect(refresh?.steps[0].entries.map((e) => [e.target, e.fromEpoch])).toEqual([
      [A, 42],
      [B, 40],
    ]);
    // The shown plan follows the refresh.
    await waitFor(() =>
      expect(firstEpochs(result)).toEqual([
        [A, 42],
        [B, 40],
      ]),
    );
  });

  it('does not count a cursor moved by a recorded own claim as concurrent', async () => {
    mockReadInputs.mockResolvedValueOnce(inputs([{ target: A, cursor: 40, values: [0, 0, 5] }]));
    const { result } = await setup();
    store.dispatch(recordOwnClaims({ [KA]: 41 }));
    mockReadInputs.mockResolvedValueOnce(inputs([{ target: A, cursor: 41, values: [0, 5] }]));

    let refresh: Awaited<ReturnType<typeof result.current.refetchClaimableBatches>> | undefined;
    await act(async () => {
      refresh = await result.current.refetchClaimableBatches();
    });
    expect(refresh?.change).toBe('own-claims');
    // Reached by the read, so the own claim is forgotten.
    expect(store.getState().govern.ownClaimedThrough).toEqual({});
  });

  it('treats a read that lags an own claim as lagging, not as a claim, and keeps the claim', async () => {
    mockReadInputs.mockResolvedValueOnce(inputs([{ target: A, cursor: 40, values: [0, 0, 5] }]));
    const { result } = await setup();
    store.dispatch(recordOwnClaims({ [KA]: 41 }));
    mockReadInputs.mockResolvedValueOnce(inputs([{ target: A, cursor: 40, values: [0, 0, 5] }]));

    let refresh: Awaited<ReturnType<typeof result.current.refetchClaimableBatches>> | undefined;
    await act(async () => {
      refresh = await result.current.refetchClaimableBatches();
    });
    expect(refresh?.change).toBe('own-claims');
    expect(refresh?.steps[0].entries[0].fromEpoch).toBe(41);
    expect(store.getState().govern.ownClaimedThrough).toEqual({ [KA]: 41 });
  });

  it('throws on a failed refresh instead of returning an empty plan', async () => {
    mockReadInputs.mockResolvedValueOnce(inputs([{ target: A, cursor: 40, values: [5] }]));
    const { result } = await setup();
    mockReadInputs.mockRejectedValueOnce(new Error('RPC down'));

    await expect(result.current.refetchClaimableBatches()).rejects.toThrow('RPC down');
  });

  it('reports the plan as empty only when nothing has an effect', async () => {
    mockReadInputs.mockResolvedValue(inputs([{ target: A, cursor: 40, values: [0, 0, 0] }]));
    const { result } = await setup();

    expect(result.current.nomineesToClaimBatches).toEqual([]);
    expect(result.current.plan?.targets[0].status).toBe('no-effect');
    expect(result.current.claimableBatchesError).toBeNull();
  });
});
