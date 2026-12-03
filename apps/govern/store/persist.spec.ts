import type { Address, Hex } from 'viem';

import { installSharedWalletTestBrowser } from 'common-util/functions/shared-wallet-request.test-utils';
import { nomineeKey } from 'common-util/functions/nominee-key';

import { type GovernPersistedState, recordOwnClaims, setPendingClaim } from './govern';
import {
  CLAIM_STATE_STORAGE_KEY,
  loadPersistedClaimState,
  mergePersistedClaimChanges,
  normalisePersisted,
  persistClaimChanges,
  resetUnreadableClaimState,
  unreadableClaimStateSnapshot,
  savePersistedClaimState,
} from './persist';

const ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const KEY = nomineeKey(100, '0x00000000000000000000000000000000000000cc');
const CLAIM_HASH: Hex = `0x${'a'.repeat(64)}`;
const RETAIN_HASH: Hex = `0x${'b'.repeat(64)}`;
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

describe('persisted claim state', () => {
  it('drops what never reached the wallet and marks waiting transactions for reconciliation', () => {
    expect(
      normalisePersisted({
        pendingClaims: {
          [ACCOUNT]: [
            { run: 1, status: 'preparing' },
            { run: 2, status: 'sending', claimedThrough: { [KEY]: 41 } },
            { run: 3, status: 'waiting', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
          ],
        },
        pendingRetains: {
          [ACCOUNT]: { status: 'waiting', hash: RETAIN_HASH, expected: EXPECTED },
        },
        ownClaimedThrough: { [KEY]: 40 },
      }),
    ).toEqual({
      pendingClaims: {
        [ACCOUNT]: [
          { run: 2, status: 'sending', claimedThrough: { [KEY]: 41 } },
          { run: 3, status: 'unconfirmed', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
        ],
      },
      pendingRetains: {
        [ACCOUNT]: { status: 'unconfirmed', hash: RETAIN_HASH, expected: EXPECTED },
      },
      ownClaimedThrough: { [KEY]: 40 },
    });
  });

  it('drops a retain that was only preparing', () => {
    expect(
      normalisePersisted({ pendingRetains: { [ACCOUNT]: { status: 'preparing' } } })
        ?.pendingRetains,
    ).toEqual({});
  });

  it('persists store dispatches under a browser lock and hydrates them after a reload', async () => {
    installSharedWalletTestBrowser();
    const locks = window.navigator.locks;
    const lockRequest = jest.spyOn(locks, 'request');
    const loadStore = () => {
      let loaded: typeof import('./index').store | undefined;
      jest.isolateModules(() => {
        loaded = jest.requireActual<typeof import('./index')>('./index').store;
      });
      if (!loaded) throw new Error('Expected the store to load');
      return loaded;
    };

    const before = loadStore();
    before.dispatch(
      setPendingClaim({
        account: ACCOUNT,
        run: 9,
        pending: { status: 'waiting', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
      }),
    );
    before.dispatch(recordOwnClaims({ [KEY]: 40 }));
    await locks.request(CLAIM_STATE_STORAGE_KEY, () => undefined);
    expect(lockRequest).toHaveBeenCalledTimes(3);

    const reloaded = loadStore().getState().govern;
    expect(reloaded.pendingClaims[ACCOUNT]).toEqual([
      { run: 9, status: 'unconfirmed', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
    ]);
    expect(reloaded.ownClaimedThrough).toEqual({ [KEY]: 40 });
  });

  it('drops individual damaged records while keeping valid work and cursors', () => {
    expect(
      normalisePersisted({
        pendingClaims: {
          [ACCOUNT]: [
            null,
            { run: 1, status: 'unconfirmed', hash: 'broken' },
            { run: 2, status: 'waiting', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
          ],
          '0x00000000000000000000000000000000000000bb': null,
        },
        pendingRetains: { [ACCOUNT]: { status: 'waiting', hash: RETAIN_HASH, expected: EXPECTED } },
        ownClaimedThrough: { bad: 15, [KEY]: 40 },
      }),
    ).toEqual({
      pendingClaims: {
        [ACCOUNT]: [
          { run: 2, status: 'unconfirmed', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
        ],
      },
      pendingRetains: {
        [ACCOUNT]: { status: 'unconfirmed', hash: RETAIN_HASH, expected: EXPECTED },
      },
      ownClaimedThrough: { [KEY]: 40 },
    });
  });

  it('keeps damaged claim and retain hashes across an unrelated save and reload', async () => {
    installSharedWalletTestBrowser();
    const tx = { from: ACCOUNT, nonce: 3 };
    window.localStorage.setItem(
      CLAIM_STATE_STORAGE_KEY,
      JSON.stringify({
        pendingClaims: {
          [ACCOUNT]: [
            { run: 'damaged', status: 'waiting', hash: CLAIM_HASH, transaction: tx },
            { status: 'damaged', hash: RETAIN_HASH, claimedThrough: { [KEY]: 'damaged' } },
          ],
        },
        pendingRetains: { [ACCOUNT]: { status: 'damaged', hash: RETAIN_HASH, expected: null } },
      }),
    );
    const previous = loadPersistedClaimState()!;
    const expectedClaims = [
      {
        run: CLAIM_HASH,
        status: 'unconfirmed',
        hash: CLAIM_HASH,
        transaction: tx,
        claimedThrough: null,
      },
      { run: RETAIN_HASH, status: 'unconfirmed', hash: RETAIN_HASH, claimedThrough: null },
    ];
    const expectedRetain = { status: 'unconfirmed', hash: RETAIN_HASH, expected: null };
    expect(previous.pendingClaims[ACCOUNT]).toEqual(expectedClaims);
    expect(previous.pendingRetains[ACCOUNT]).toEqual(expectedRetain);

    persistClaimChanges(previous, { ...previous, ownClaimedThrough: { [KEY]: 41 } });
    await window.navigator.locks.request(CLAIM_STATE_STORAGE_KEY, () => undefined);
    expect(loadPersistedClaimState()).toEqual({
      pendingClaims: { [ACCOUNT]: expectedClaims },
      pendingRetains: { [ACCOUNT]: expectedRetain },
      ownClaimedThrough: { [KEY]: 41 },
    });

    const current = loadPersistedClaimState()!;
    persistClaimChanges(current, {
      ...current,
      pendingClaims: { [ACCOUNT]: current.pendingClaims[ACCOUNT]!.slice(1) },
      pendingRetains: {},
    });
    await window.navigator.locks.request(CLAIM_STATE_STORAGE_KEY, () => undefined);
    expect(loadPersistedClaimState()?.pendingClaims[ACCOUNT]).toEqual(expectedClaims.slice(1));
    expect(loadPersistedClaimState()?.pendingRetains[ACCOUNT]).toBeUndefined();
  });

  it('keeps distinct hashes when damaged run metadata collides with another record', () => {
    const saved = normalisePersisted({
      pendingClaims: {
        [ACCOUNT]: [
          { run: 5, status: 'waiting', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
          { run: 5, status: 'waiting', hash: RETAIN_HASH, claimedThrough: { [KEY]: 42 } },
        ],
      },
    });
    expect(saved?.pendingClaims[ACCOUNT]).toEqual([
      { run: 5, status: 'unconfirmed', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
      { run: RETAIN_HASH, status: 'unconfirmed', hash: RETAIN_HASH, claimedThrough: { [KEY]: 42 } },
    ]);
    expect(normalisePersisted(saved)).toEqual(saved);
  });

  it('backs up only the reviewed unreadable snapshot and preserves tracked activity from this tab', async () => {
    installSharedWalletTestBrowser();
    const snapshot = '{broken JSON';
    window.localStorage.setItem(CLAIM_STATE_STORAGE_KEY, snapshot);
    const current: GovernPersistedState = {
      pendingClaims: {
        [ACCOUNT]: [{ run: 9, status: 'waiting', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } }],
      },
      pendingRetains: {},
      ownClaimedThrough: {},
    };
    expect(unreadableClaimStateSnapshot()).toBe(snapshot);
    await expect(resetUnreadableClaimState('[previous snapshot]', () => current)).resolves.toBe(
      false,
    );
    expect(window.localStorage.length).toBe(1);

    await expect(resetUnreadableClaimState(snapshot, () => current)).resolves.toBe(true);
    expect(unreadableClaimStateSnapshot()).toBeNull();
    expect(window.localStorage.getItem(`${CLAIM_STATE_STORAGE_KEY}.backup.1`)).toBe(snapshot);
    expect(loadPersistedClaimState()?.pendingClaims[ACCOUNT]).toEqual([
      { run: 9, status: 'unconfirmed', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
    ]);
  });

  it('does not overwrite unreadable storage after a dispatch', async () => {
    const logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    installSharedWalletTestBrowser();
    window.localStorage.setItem(CLAIM_STATE_STORAGE_KEY, '{broken JSON');
    const previous = { pendingClaims: {}, pendingRetains: {}, ownClaimedThrough: {} };
    try {
      persistClaimChanges(previous, { ...previous, ownClaimedThrough: { [KEY]: 41 } });
      await window.navigator.locks.request(CLAIM_STATE_STORAGE_KEY, () => undefined);
      expect(window.localStorage.getItem(CLAIM_STATE_STORAGE_KEY)).toBe('{broken JSON');
    } finally {
      logError.mockRestore();
    }
  });

  it('keeps the larger cursor when an older tab saves its own claim', () => {
    const base = { pendingClaims: {}, pendingRetains: {}, ownClaimedThrough: {} };
    const latest = { ...base, ownClaimedThrough: { [KEY]: 42 } };
    expect(
      mergePersistedClaimChanges(latest, base, { ...base, ownClaimedThrough: { [KEY]: 41 } }),
    ).toEqual(latest);
  });

  it('round-trips values through the storage interface', () => {
    const storage = memoryStorage();
    const state: GovernPersistedState = {
      pendingClaims: {
        [ACCOUNT]: [{ run: 9, status: 'waiting', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } }],
      },
      pendingRetains: {},
      ownClaimedThrough: {},
    };
    savePersistedClaimState(state, storage);
    expect(loadPersistedClaimState(storage)?.pendingClaims[ACCOUNT]).toEqual([
      { run: 9, status: 'unconfirmed', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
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
          { run: 1, status: 'unconfirmed', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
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
          { run: 1, status: 'unconfirmed', hash: CLAIM_HASH, claimedThrough: { [KEY]: 41 } },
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
                hash: CLAIM_HASH,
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
