import type { GovernPersistedState } from './govern';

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
 * `unconfirmed` and is reconciled (receipt lookup, or cursors) before anything else is sent. A
 * `sending` one may have been signed without a hash being recorded: it stays and blocks claims
 * until the cursors show it mined or the user dismisses it.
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
