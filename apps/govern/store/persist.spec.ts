import { configureStore } from '@reduxjs/toolkit';
import type { Address } from 'viem';

import { nomineeKey } from 'common-util/functions/nominee-key';

import { type GovernPersistedState, governReducer, governSlice, setPendingClaim } from './govern';
import {
  CLAIM_STATE_STORAGE_KEY,
  loadPersistedClaimState,
  mergePersistedClaimChanges,
  normalisePersisted,
  savePersistedClaimState,
} from './persist';

const ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const KEY = nomineeKey(100, '0x00000000000000000000000000000000000000cc');
const EXPECTED = { fromEpoch: 50, toEpoch: 51, expectedReturn: '25' };

const memoryStorage = () => {
  const data = new Map<string, string>();
  return {
    getItem: (k: string) => data.get(k) ?? null,
    setItem: (k: string, v: string) => {
      data.set(k, v);
    },
  };
};

describe('persisted claim state (review B7)', () => {
  it('drops what never reached the wallet and marks waiting transactions for reconciliation', () => {
    expect(
      normalisePersisted({
        pendingClaims: {
          [ACCOUNT]: [
            { run: 1, status: 'preparing' },
            { run: 2, status: 'sending', claimedThrough: { [KEY]: 41 } },
            { run: 3, status: 'waiting', hash: '0xa', claimedThrough: { [KEY]: 41 } },
          ],
        },
        pendingRetains: {
          [ACCOUNT]: { status: 'waiting', hash: '0xb', expected: EXPECTED },
        },
        ownClaimedThrough: { [KEY]: 40 },
      }),
    ).toEqual({
      pendingClaims: {
        [ACCOUNT]: [
          { run: 2, status: 'sending', claimedThrough: { [KEY]: 41 } },
          { run: 3, status: 'unconfirmed', hash: '0xa', claimedThrough: { [KEY]: 41 } },
        ],
      },
      pendingRetains: { [ACCOUNT]: { status: 'unconfirmed', hash: '0xb', expected: EXPECTED } },
      ownClaimedThrough: { [KEY]: 40 },
    });
  });

  it('drops a retain that was only preparing', () => {
    expect(
      normalisePersisted({ pendingRetains: { [ACCOUNT]: { status: 'preparing' } } })
        ?.pendingRetains,
    ).toEqual({});
  });

  it('round-trips through storage, so a reloaded store still blocks a duplicate', () => {
    const storage = memoryStorage();
    const before = configureStore({ reducer: { govern: governReducer } });
    before.dispatch(
      setPendingClaim({
        account: ACCOUNT,
        run: 9,
        pending: { status: 'waiting', hash: '0xa', claimedThrough: { [KEY]: 41 } },
      }),
    );
    const { pendingClaims, pendingRetains, ownClaimedThrough } = before.getState().govern;
    savePersistedClaimState({ pendingClaims, pendingRetains, ownClaimedThrough }, storage);

    const persisted = loadPersistedClaimState(storage);
    const reloaded = configureStore({
      reducer: { govern: governReducer },
      preloadedState: { govern: { ...governSlice.getInitialState(), ...persisted } },
    });

    expect(reloaded.getState().govern.pendingClaims[ACCOUNT]).toEqual([
      { run: 9, status: 'unconfirmed', hash: '0xa', claimedThrough: { [KEY]: 41 } },
    ]);
  });

  it('ignores unreadable storage instead of failing the page', () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const storage = memoryStorage();
    storage.setItem(CLAIM_STATE_STORAGE_KEY, '{not json');
    expect(loadPersistedClaimState(storage)).toBeNull();
    expect(loadPersistedClaimState(null)).toBeNull();
    jest.restoreAllMocks();
  });

  it('does not throw when storage refuses the write', () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    const storage = {
      getItem: () => null,
      setItem: () => {
        throw new Error('quota');
      },
    };
    expect(() =>
      savePersistedClaimState(
        { pendingClaims: {}, pendingRetains: {}, ownClaimedThrough: {} },
        storage,
      ),
    ).not.toThrow();
    jest.restoreAllMocks();
  });
  it('keeps another tab’s receipt tracking when a stale tab prepares and then stops', () => {
    const empty = { pendingClaims: {}, pendingRetains: {}, ownClaimedThrough: {} };
    const pending: GovernPersistedState = {
      ...empty,
      pendingClaims: {
        [ACCOUNT]: [
          { run: 1, status: 'unconfirmed', hash: '0xabc', claimedThrough: { [KEY]: 41 } },
        ],
      },
      ownClaimedThrough: { [KEY]: 40 },
    };
    const preparing: GovernPersistedState = {
      ...empty,
      pendingClaims: {
        [ACCOUNT]: [{ run: 2, status: 'preparing' }],
      },
    };

    expect(mergePersistedClaimChanges(pending, empty, preparing)).toEqual(pending);
    expect(mergePersistedClaimChanges(pending, preparing, empty)).toEqual(pending);
  });

  it('does not resurrect a cleared claim or clear a newer retain from an old tab', () => {
    const previous: GovernPersistedState = {
      pendingClaims: {
        [ACCOUNT]: [
          { run: 1, status: 'unconfirmed', hash: '0xabc', claimedThrough: { [KEY]: 41 } },
        ],
      },
      pendingRetains: {},
      ownClaimedThrough: {},
    };
    const latest: GovernPersistedState = {
      pendingClaims: {},
      pendingRetains: {
        [ACCOUNT]: { status: 'sending', expected: EXPECTED, requestId: 'newer' },
      },
      ownClaimedThrough: {},
    };

    expect(
      mergePersistedClaimChanges(
        latest,
        {
          ...previous,
          pendingRetains: {
            [ACCOUNT]: { status: 'sending', expected: EXPECTED, requestId: 'older' },
          },
        },
        {
          ...previous,
          pendingClaims: {
            [ACCOUNT]: [
              {
                run: 1,
                status: 'unconfirmed',
                hash: '0xabc',
                claimedThrough: { [KEY]: 41 },
                transaction: { from: ACCOUNT, nonce: 3 },
              },
            ],
          },
        },
      ),
    ).toEqual(latest);
  });
});
