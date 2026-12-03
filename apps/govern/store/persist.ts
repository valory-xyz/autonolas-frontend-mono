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

/** Stores pending transactions and confirmed cursor changes across reloads. */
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
  if (!isRecord(value)) return null;
  const { run, status } = value;
  const tracked = readTracking(value);
  if (tracked) {
    const claimedThrough = isRecord(value.claimedThrough)
      ? readCursors(value.claimedThrough)
      : null;
    const completeCursors =
      claimedThrough &&
      Object.keys(claimedThrough).length === Object.keys(asRecord(value.claimedThrough)).length;
    return {
      run: isNonNegativeInteger(run) ? run : tracked.hash,
      status: 'unconfirmed',
      claimedThrough: completeCursors ? claimedThrough : null,
      ...tracked,
    };
  }
  if (status === 'sending' && isNonNegativeInteger(run)) {
    return { run, status, claimedThrough: readCursors(value.claimedThrough) };
  }
  return null;
};

const isRetainExpectation = (value: unknown): value is RetainExpectation =>
  isRecord(value) &&
  isNonNegativeInteger(value.fromEpoch) &&
  isNonNegativeInteger(value.toEpoch) &&
  value.fromEpoch < value.toEpoch &&
  typeof value.expectedReturn === 'string' &&
  /^\d+$/.test(value.expectedReturn);

const readRetain = (value: unknown): PendingRetain | null => {
  if (!isRecord(value)) return null;
  const { expected, status, requestId } = value;
  const tracked = readTracking(value);
  if (tracked) {
    return {
      status: 'unconfirmed',
      expected: isRetainExpectation(expected) ? expected : null,
      ...tracked,
    };
  }
  if (status === 'sending' && isRetainExpectation(expected)) {
    return { status, expected, ...(typeof requestId === 'string' ? { requestId } : {}) };
  }
  return null;
};

const readClaims = (entries: unknown[]): PendingClaim[] => {
  const claims = new Map<PendingClaim['run'], PendingClaim>();
  const hashes = new Set<Hex>();
  for (const raw of entries) {
    const claim = readClaim(raw);
    if (!claim) continue;
    if (claim.status === 'unconfirmed') {
      if (hashes.has(claim.hash)) continue;
      hashes.add(claim.hash);
      const run = claims.has(claim.run) ? claim.hash : claim.run;
      claims.set(run, { ...claim, run });
    } else if (!claims.has(claim.run)) {
      claims.set(claim.run, claim);
    }
  }
  return [...claims.values()];
};

/** A reloaded tab reconciles sent transactions by receipt. Preparations never reached the wallet. */
export const normalisePersisted = (raw: unknown): GovernPersistedState | null => {
  if (!isRecord(raw)) return null;
  const pendingClaims: GovernPersistedState['pendingClaims'] = {};
  for (const [account, entries] of Object.entries(asRecord(raw.pendingClaims))) {
    if (!isAccountAddress(account) || !Array.isArray(entries)) continue;
    const kept = readClaims(entries);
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

const parseClaimState = (text: string) => {
  const state = normalisePersisted(JSON.parse(text));
  if (!state) throw new Error('Invalid persisted claim state');
  return state;
};

const readPersistedClaimState = (storage: Storage | null) => {
  const text = storage?.getItem(CLAIM_STATE_STORAGE_KEY);
  return text == null ? null : parseClaimState(text);
};

const claimStateResetEvent = 'govern-claim-state-reset';

export const unreadableClaimStateSnapshot = () => {
  const text = browserStorage()?.getItem(CLAIM_STATE_STORAGE_KEY);
  if (text == null) return null;
  try {
    parseClaimState(text);
    return null;
  } catch {
    return text;
  }
};

export const subscribeToClaimStateRecovery = (listener: () => void) => {
  const onStorage = (event: StorageEvent) => {
    if (event.key === CLAIM_STATE_STORAGE_KEY || event.key === null) listener();
  };
  window.addEventListener('storage', onStorage);
  window.addEventListener(claimStateResetEvent, listener);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(claimStateResetEvent, listener);
  };
};

export const resetUnreadableClaimState = (
  snapshot: string,
  currentState: () => GovernPersistedState,
) => {
  const storage = browserStorage();
  if (!storage || !window.navigator.locks) {
    throw new Error('This browser cannot safely reset saved claim activity.');
  }

  return window.navigator.locks.request(CLAIM_STATE_STORAGE_KEY, () => {
    if (unreadableClaimStateSnapshot() !== snapshot) return false;
    const state = normalisePersisted(currentState());
    const backupKey = `${CLAIM_STATE_STORAGE_KEY}.backup.${window.crypto.randomUUID()}`;
    storage.setItem(backupKey, snapshot);
    storage.setItem(CLAIM_STATE_STORAGE_KEY, JSON.stringify(state));
    window.dispatchEvent(new Event(claimStateResetEvent));
    return true;
  });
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
