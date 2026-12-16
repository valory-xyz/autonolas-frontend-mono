import type { Address, Hex } from 'viem';

import type { TransactionIdentity } from 'store/govern';
import { loadPersistedClaimState, unreadableClaimStateSnapshot } from 'store/persist';

import { readSafeExecution, readTransactionResolution } from './pending-transaction';
import {
  isNonNegativeInteger,
  isRecord,
  isTransactionHash,
  isTransactionIdentity,
} from './transaction-record';

export type SharedWalletRequest = {
  id: string;
  hash?: Hex;
  transaction?: TransactionIdentity;
  submittedAt?: number;
};

const changeEvent = 'govern-wallet-request-changed';
const keyFor = (account: Address) => `govern.wallet-request.v1:${account.toLowerCase()}`;

export const walletRequestSnapshot = (account?: Address): string | null => {
  if (!account || typeof window === 'undefined') return null;
  try {
    return window.localStorage.getItem(keyFor(account));
  } catch {
    return null;
  }
};

export const subscribeWalletRequests = (listener: () => void) => {
  window.addEventListener(changeEvent, listener);
  window.addEventListener('storage', listener);
  return () => {
    window.removeEventListener(changeEvent, listener);
    window.removeEventListener('storage', listener);
  };
};

const corruptRequestMessage =
  'A saved wallet request could not be read. Check your wallet before clearing it.';

export class UnreadableWalletRequest extends Error {
  constructor() {
    super(corruptRequestMessage);
  }
}

export const parseWalletRequest = (value: string | null): SharedWalletRequest | null => {
  if (value === null) return null;
  let entry: unknown;
  try {
    entry = JSON.parse(value);
  } catch {
    throw new UnreadableWalletRequest();
  }
  if (!isRecord(entry)) throw new UnreadableWalletRequest();

  const id = typeof entry.id === 'string' && entry.id.length > 0 ? entry.id : undefined;
  if (isTransactionHash(entry.hash)) {
    const transaction = isTransactionIdentity(entry.transaction) ? entry.transaction : undefined;
    // Keep an identifiable transaction even if its local metadata is damaged.
    return {
      id: id ?? entry.hash,
      hash: entry.hash,
      ...(transaction ? { transaction } : {}),
      ...(isNonNegativeInteger(entry.submittedAt) ? { submittedAt: entry.submittedAt } : {}),
    };
  }
  if (id && entry.hash === undefined) return { id };
  throw new UnreadableWalletRequest();
};

const read = (account: Address) => parseWalletRequest(window.localStorage.getItem(keyFor(account)));

const save = (account: Address, entry: SharedWalletRequest | null) => {
  const key = keyFor(account);
  if (entry) window.localStorage.setItem(key, JSON.stringify(entry));
  else window.localStorage.removeItem(key);
  window.dispatchEvent(new Event(changeEvent));
};

const coordinationError = 'Unable to verify pending wallet requests across tabs in this browser.';
type TransactionClient = Parameters<typeof readTransactionResolution>[0];

export const checkSharedWalletRequest = async (
  account: Address,
  hash: Hex,
  client: TransactionClient,
  verifiedIdentity?: TransactionIdentity,
) => {
  if (!window.navigator.locks) throw new Error(coordinationError);
  return window.navigator.locks.request(keyFor(account), async () => {
    const current = checkRecoveryRequest(account, hash);

    const identity = verifiedIdentity ?? current?.transaction;
    // Keep an authenticated identity even if the RPC call fails. The next check can retry it.
    if (current && verifiedIdentity && !current.transaction) {
      save(account, { ...current, transaction: verifiedIdentity });
    }
    const result = await readTransactionResolution(client, hash, identity);
    if (current && result.kind !== 'pending') save(account, null);
    if (current && result.kind === 'pending' && result.transaction && !identity) {
      save(account, { ...current, transaction: result.transaction });
    }
    if (result.kind === 'pending' && !result.transaction && current?.submittedAt === undefined) {
      save(account, { id: current?.id ?? hash, hash, submittedAt: Date.now() });
    }
    return result;
  });
};

export const UNSEEN_WALLET_WAIT_MS = 5 * 60 * 1000;

const checkRecoveryRequest = (account: Address, hash: Hex) => {
  const current = read(account);
  if (current && current.hash !== hash) {
    throw new Error('The pending wallet request changed. Reopen this form and try again.');
  }
  return current;
};

export const reconcileSafeWalletRequest = async (
  account: Address,
  hash: Hex,
  executionHash: Hex,
  client: TransactionClient,
  clearLocal: () => void,
) => {
  if (!window.navigator.locks) throw new Error(coordinationError);
  return window.navigator.locks.request(keyFor(account), async () => {
    const current = checkRecoveryRequest(account, hash);
    const success = await readSafeExecution(client, account, hash, executionHash);
    clearLocal();
    if (current) save(account, null);
    return success;
  });
};

/** Releases local tracking only after an explicit wallet check and another successful RPC lookup. */
export const stopTrackingUnseenWalletRequest = async (
  account: Address,
  hash: Hex,
  client: TransactionClient,
  clearLocal: () => void,
) => {
  if (!window.navigator.locks) throw new Error(coordinationError);
  return window.navigator.locks.request(keyFor(account), async () => {
    const current = checkRecoveryRequest(account, hash);
    if (!current) throw new Error('The pending wallet request was already cleared.');
    if (unreadableClaimStateSnapshot() !== null) {
      throw new Error('Saved claim activity is unreadable. Check your wallet before resetting it.');
    }
    const persisted = loadPersistedClaimState();
    const records = [
      ...(persisted?.pendingClaims[account] ?? []),
      persisted?.pendingRetains[account],
    ];
    const tracked = records.find((entry) => entry && 'hash' in entry && entry.hash === hash);
    const identity =
      current?.transaction ?? (tracked && 'hash' in tracked ? tracked.transaction : undefined);
    const result = await readTransactionResolution(client, hash, identity);
    if (result.kind !== 'pending' || result.transaction) {
      throw new Error('The transaction can now be checked. Use Check transaction to reconcile it.');
    }
    if (
      current.submittedAt === undefined ||
      Date.now() - current.submittedAt < UNSEEN_WALLET_WAIT_MS
    ) {
      throw new Error(
        'The waiting period has not finished. Check your wallet and try again later.',
      );
    }
    clearLocal();
    save(account, null);
  });
};

type GuardedSend<T> =
  | { kind: 'sent'; hash: Hex; id: string; validated: T; hashSaved: boolean }
  | { kind: 'busy'; hash?: Hex }
  | { kind: 'settled-elsewhere' }
  | { kind: 'cancelled' };

type SendOptions<T> = {
  account: Address;
  client: TransactionClient;
  validate: () => Promise<T | null>;
  canSend: () => boolean;
  send: (validated: T, id: string) => Promise<Hex>;
  wasRejected: (error: unknown) => boolean;
};

/** Uses a browser lock for the wallet prompt and a saved record for receipt reconciliation. */
export const sendGuardedWalletRequest = <T>({
  account,
  client,
  validate,
  canSend,
  send,
  wasRejected,
}: SendOptions<T>): Promise<GuardedSend<T>> => {
  if (!window.navigator.locks) return Promise.reject(new Error(coordinationError));
  return window.navigator.locks.request(keyFor(account), { ifAvailable: true }, async (lock) => {
    if (!lock) return { kind: 'busy' };
    const pending = read(account);
    if (pending) {
      if (!pending.hash) return { kind: 'busy' };
      const resolution = await readTransactionResolution(client, pending.hash, pending.transaction);
      if (resolution.kind !== 'pending') {
        save(account, null);
        return { kind: 'settled-elsewhere' };
      }
      if (!pending.transaction && resolution.transaction) {
        save(account, { ...pending, transaction: resolution.transaction });
      }
      return { kind: 'busy', hash: pending.hash };
    }

    const validated = canSend() ? await validate() : null;
    if (validated === null || !canSend()) return { kind: 'cancelled' };
    if (unreadableClaimStateSnapshot() !== null) {
      throw new Error('Saved claim activity is unreadable. Check your wallet before resetting it.');
    }
    const id = window.crypto.randomUUID();
    save(account, { id });
    let hash: Hex;
    try {
      hash = await send(validated, id);
    } catch (error) {
      // An ambiguous wallet or RPC error can hide a broadcast. Only a wallet rejection proves
      // that the request can be cleared without the user checking the wallet.
      if (wasRejected(error)) save(account, null);
      throw error;
    }
    let hashSaved = true;
    try {
      save(account, { id, hash, submittedAt: Date.now() });
    } catch (error) {
      hashSaved = false;
      // The initial entry still prevents another request. Keep processing the known hash.
      console.error('Could not save the wallet transaction hash', error);
    }
    return { kind: 'sent', hash, id, validated, hashSaved };
  });
};

export const recordSharedWalletTransaction = async (
  account: Address,
  expected: { hash: Hex; id: string },
  transaction: TransactionIdentity,
) => {
  try {
    await window.navigator.locks?.request(keyFor(account), () => {
      const current = read(account);
      if (current?.id === expected.id) {
        save(account, { ...current, hash: expected.hash, transaction });
      }
    });
  } catch (error) {
    console.error('Could not save wallet transaction details', error);
  }
};

export const settleSharedWalletRequest = async (
  account: Address,
  expected: { hash: Hex; id?: string },
) => {
  try {
    await window.navigator.locks?.request(keyFor(account), () => {
      const current = read(account);
      if (current && (current.hash === expected.hash || current.id === expected.id)) {
        save(account, null);
      }
    });
  } catch (error) {
    console.error('Could not clear the settled wallet request', error);
  }
};

export const clearUnansweredWalletRequest = (account: Address, id: string) => {
  if (!window.navigator.locks) return Promise.reject(new Error(coordinationError));
  return window.navigator.locks.request(keyFor(account), { ifAvailable: true }, (lock) => {
    if (!lock) return false;
    const current = read(account);
    if (!current || current.id !== id || current.hash) return false;
    save(account, null);
    return true;
  });
};

/** Clear only the same unreadable record the user reviewed, while excluding active prompts. */
export const clearUnreadableWalletRequest = (account: Address, snapshot: string) => {
  if (!window.navigator.locks) return Promise.reject(new Error(coordinationError));
  return window.navigator.locks.request(keyFor(account), { ifAvailable: true }, (lock) => {
    if (!lock || window.localStorage.getItem(keyFor(account)) !== snapshot) return false;
    try {
      parseWalletRequest(snapshot);
      return false;
    } catch (error) {
      if (!(error instanceof UnreadableWalletRequest)) throw error;
      save(account, null);
      return true;
    }
  });
};
