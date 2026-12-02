import type { Address, Hex } from 'viem';

import type { NomineeKey } from 'common-util/functions/nominee-key';

import type { GovernPersistedState, TransactionIdentity } from './govern';

/**
 * Claim and retain transactions in flight, and the cursors own claims moved, survive a reload so
 * no reloaded page can send a duplicate before the earlier transaction is reconciled. Only these
 * three fields are kept; nothing else of the store is persisted.
 */
export const CLAIM_STATE_STORAGE_KEY = 'govern.claimState.v1';

type Storage = Pick<globalThis.Storage, 'getItem' | 'setItem'>;

const browserStorage = (): Storage | null => {
  try {
    return typeof window === 'undefined' ? null : window.localStorage;
  } catch {
    return null;
  }
};

/**
 * Normalises what was in flight at the last save. A claim still `preparing` never reached the
 * wallet, so it is dropped. A `waiting` one lost its receipt wait with the page, so it becomes
 * `unconfirmed` and is reconciled by transaction receipt. A `sending` entry with no recorded
 * hash blocks further sends until the user checks the earlier request in their wallet.
 */
export const normalisePersisted = (raw: unknown): GovernPersistedState | null => {
  if (!raw || typeof raw !== 'object') return null;
  const {
    pendingClaims = {},
    pendingRetains = {},
    ownClaimedThrough = {},
  } = raw as Partial<GovernPersistedState>;
  const claims: GovernPersistedState['pendingClaims'] = {};
  Object.entries(pendingClaims).forEach(([account, entries]) => {
    const kept = (entries ?? [])
      .filter((entry) => entry.status !== 'preparing')
      .map((entry) =>
        entry.status === 'waiting' ? { ...entry, status: 'unconfirmed' as const } : entry,
      );
    if (kept.length > 0) claims[account as keyof typeof claims] = kept;
  });
  const retains: GovernPersistedState['pendingRetains'] = {};
  Object.entries(pendingRetains).forEach(([account, entry]) => {
    if (!entry || entry.status === 'preparing') return;
    retains[account as keyof typeof retains] =
      entry.status === 'waiting' ? { ...entry, status: 'unconfirmed' } : entry;
  });
  return { pendingClaims: claims, pendingRetains: retains, ownClaimedThrough };
};

export const loadPersistedClaimState = (storage = browserStorage()) => {
  try {
    const text = storage?.getItem(CLAIM_STATE_STORAGE_KEY);
    return text ? normalisePersisted(JSON.parse(text)) : null;
  } catch (error) {
    console.error('Could not read the persisted claim state', error);
    return null;
  }
};

export const savePersistedClaimState = (
  state: GovernPersistedState,
  storage = browserStorage(),
) => {
  try {
    storage?.setItem(CLAIM_STATE_STORAGE_KEY, JSON.stringify(state));
  } catch (error) {
    console.error('Could not persist the claim state', error);
  }
};

type PendingEntry = {
  status: string;
  hash?: Hex;
  transaction?: TransactionIdentity;
  requestId?: string;
};

const sameEntry = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);

const samePendingRequest = (
  previous: PendingEntry | undefined,
  current: PendingEntry | undefined,
) => {
  if (!previous || !current) return previous === current;
  if (previous.hash || current.hash) return !!previous.hash && previous.hash === current.hash;
  if (previous.requestId || current.requestId) return previous.requestId === current.requestId;
  return sameEntry(previous, current);
};

const preserveIdentity = <Entry extends PendingEntry>(next: Entry, current: Entry | undefined) =>
  next.hash && next.hash === current?.hash && !next.transaction && current.transaction
    ? { ...next, transaction: current.transaction }
    : next;

const emptyState = (): GovernPersistedState => ({
  pendingClaims: {},
  pendingRetains: {},
  ownClaimedThrough: {},
});

/** Applies only this tab's transitions. A reclaimed run is never brought back by a stale write. */
export const mergePersistedClaimChanges = (
  latest: GovernPersistedState,
  previous: GovernPersistedState,
  next: GovernPersistedState,
): GovernPersistedState => {
  const before = normalisePersisted(previous) ?? emptyState();
  const after = normalisePersisted(next) ?? emptyState();
  const pendingClaims = { ...latest.pendingClaims };
  const pendingRetains = { ...latest.pendingRetains };
  const ownClaimedThrough = { ...latest.ownClaimedThrough };

  const claimAccounts = new Set([
    ...Object.keys(before.pendingClaims),
    ...Object.keys(after.pendingClaims),
  ]);
  for (const address of claimAccounts) {
    const account = address as Address;
    const previousRuns = new Map(
      (before.pendingClaims[account] ?? []).map((entry) => [entry.run, entry]),
    );
    const nextRuns = new Map(
      (after.pendingClaims[account] ?? []).map((entry) => [entry.run, entry]),
    );
    const savedRuns = new Map((pendingClaims[account] ?? []).map((entry) => [entry.run, entry]));
    for (const run of new Set([...previousRuns.keys(), ...nextRuns.keys()])) {
      const was = previousRuns.get(run);
      const change = nextRuns.get(run);
      const saved = savedRuns.get(run);
      if (sameEntry(was, change) || !samePendingRequest(was, saved)) continue;
      if (change) savedRuns.set(run, preserveIdentity(change, saved));
      else savedRuns.delete(run);
    }
    if (savedRuns.size > 0) pendingClaims[account] = [...savedRuns.values()];
    else delete pendingClaims[account];
  }

  const retainAccounts = new Set([
    ...Object.keys(before.pendingRetains),
    ...Object.keys(after.pendingRetains),
  ]);
  for (const address of retainAccounts) {
    const account = address as Address;
    const was = before.pendingRetains[account];
    const change = after.pendingRetains[account];
    const saved = pendingRetains[account];
    if (sameEntry(was, change) || !samePendingRequest(was, saved)) continue;
    if (change) pendingRetains[account] = preserveIdentity(change, saved);
    else delete pendingRetains[account];
  }

  const nomineeKeys = new Set([
    ...Object.keys(before.ownClaimedThrough),
    ...Object.keys(after.ownClaimedThrough),
  ]);
  for (const name of nomineeKeys) {
    const key = name as NomineeKey;
    const was = before.ownClaimedThrough[key];
    const change = after.ownClaimedThrough[key];
    const saved = ownClaimedThrough[key];
    if (was === change) continue;
    if (change !== undefined && (saved === undefined || change > saved)) {
      ownClaimedThrough[key] = change;
    } else if (change === undefined && saved === was) {
      delete ownClaimedThrough[key];
    }
  }

  return { pendingClaims, pendingRetains, ownClaimedThrough };
};

export const persistClaimChanges = (previous: GovernPersistedState, next: GovernPersistedState) => {
  const storage = browserStorage();
  if (!storage) return;
  const save = () => {
    const latest = loadPersistedClaimState(storage) ?? emptyState();
    const merged = mergePersistedClaimChanges(latest, previous, next);
    if (!sameEntry(latest, merged)) savePersistedClaimState(merged, storage);
  };

  const locks = window.navigator.locks;
  if (locks) {
    void locks.request(CLAIM_STATE_STORAGE_KEY, save).catch((error: unknown) => {
      console.error('Could not update persisted claim state', error);
    });
  } else {
    save();
  }
};
