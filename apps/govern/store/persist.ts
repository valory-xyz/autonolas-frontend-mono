import type { Address, Hex } from 'viem';

import type { NomineeKey } from 'common-util/functions/nominee-key';
import {
  isAccountAddress,
  isNonNegativeInteger,
  isRecord,
  isTransactionHash,
  isTransactionIdentity,
} from 'common-util/functions/transaction-record';

import type {
  GovernPersistedState,
  PendingClaim,
  PendingRetain,
  RetainExpectation,
  TransactionIdentity,
} from './govern';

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

const asRecord = (value: unknown) => (isRecord(value) ? value : {});

const isNomineeKey = (key: string): key is NomineeKey =>
  /^[1-9]\d*:0x(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(key);

const readCursors = (value: unknown): GovernPersistedState['ownClaimedThrough'] => {
  const cursors: GovernPersistedState['ownClaimedThrough'] = {};
  for (const [key, cursor] of Object.entries(asRecord(value))) {
    if (isNomineeKey(key) && isNonNegativeInteger(cursor)) cursors[key] = cursor;
  }
  return cursors;
};

const readTracking = (value: Record<string, unknown>) => {
  if (!isTransactionHash(value.hash)) return null;
  return {
    hash: value.hash,
    ...(isTransactionIdentity(value.transaction) ? { transaction: value.transaction } : {}),
    ...(typeof value.requestId === 'string' ? { requestId: value.requestId } : {}),
  };
};

const readClaim = (value: unknown): PendingClaim | null => {
  if (!isRecord(value) || !isNonNegativeInteger(value.run)) return null;
  const { run, status } = value;
  const claimedThrough = readCursors(value.claimedThrough);
  if (status === 'sending') return { run, status, claimedThrough };
  if (status !== 'waiting' && status !== 'unconfirmed') return null;
  const tracked = readTracking(value);
  return tracked && { run, status: 'unconfirmed', claimedThrough, ...tracked };
};

const isRetainExpectation = (value: unknown): value is RetainExpectation =>
  isRecord(value) &&
  isNonNegativeInteger(value.fromEpoch) &&
  isNonNegativeInteger(value.toEpoch) &&
  value.fromEpoch < value.toEpoch &&
  typeof value.expectedReturn === 'string' &&
  /^\d+$/.test(value.expectedReturn);

const readRetain = (value: unknown): PendingRetain | null => {
  if (!isRecord(value) || !isRetainExpectation(value.expected)) return null;
  const { expected, status, requestId } = value;
  if (status === 'sending') {
    return { status, expected, ...(typeof requestId === 'string' ? { requestId } : {}) };
  }
  if (status !== 'waiting' && status !== 'unconfirmed') return null;
  const tracked = readTracking(value);
  return tracked && { status: 'unconfirmed', expected, ...tracked };
};

/** A reloaded tab reconciles sent transactions by receipt. Preparations never reached the wallet. */
export const normalisePersisted = (raw: unknown): GovernPersistedState | null => {
  if (!isRecord(raw)) return null;
  const pendingClaims: GovernPersistedState['pendingClaims'] = {};
  for (const [account, entries] of Object.entries(asRecord(raw.pendingClaims))) {
    if (!isAccountAddress(account) || !Array.isArray(entries)) continue;
    const kept = entries.map(readClaim).filter((entry): entry is PendingClaim => entry !== null);
    if (kept.length > 0) pendingClaims[account] = kept;
  }
  const pendingRetains: GovernPersistedState['pendingRetains'] = {};
  for (const [account, entry] of Object.entries(asRecord(raw.pendingRetains))) {
    if (!isAccountAddress(account)) continue;
    const kept = readRetain(entry);
    if (kept) pendingRetains[account] = kept;
  }
  return { pendingClaims, pendingRetains, ownClaimedThrough: readCursors(raw.ownClaimedThrough) };
};

const readPersistedClaimState = (storage: Storage | null) => {
  const text = storage?.getItem(CLAIM_STATE_STORAGE_KEY);
  if (text == null) return null;
  const state = normalisePersisted(JSON.parse(text));
  if (!state) throw new Error('Invalid persisted claim state');
  return state;
};

export const loadPersistedClaimState = (storage = browserStorage()) => {
  try {
    return readPersistedClaimState(storage);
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
    const latest = readPersistedClaimState(storage) ?? emptyState();
    const merged = mergePersistedClaimChanges(latest, previous, next);
    if (!sameEntry(latest, merged)) savePersistedClaimState(merged, storage);
  };

  const locks = window.navigator.locks;
  if (locks) {
    void locks.request(CLAIM_STATE_STORAGE_KEY, save).catch((error: unknown) => {
      console.error('Could not update persisted claim state', error);
    });
  } else {
    try {
      save();
    } catch (error) {
      console.error('Could not update persisted claim state', error);
    }
  }
};
