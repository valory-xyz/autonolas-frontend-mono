import {
  type Address,
  type Hex,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from 'viem';

import { CLAIM_STATE_STORAGE_KEY } from 'store/persist';

import {
  checkSharedWalletRequest,
  clearUnansweredWalletRequest,
  clearUnreadableWalletRequest,
  parseWalletRequest,
  recordSharedWalletTransaction,
  sendGuardedWalletRequest,
  settleSharedWalletRequest,
  stopTrackingUnseenWalletRequest,
  UNSEEN_WALLET_WAIT_MS,
  walletRequestSnapshot,
} from './shared-wallet-request';
import { installSharedWalletTestBrowser } from './shared-wallet-request.test-utils';

const ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const OTHER_ACCOUNT: Address = '0x00000000000000000000000000000000000000bb';
const HASH: Hex = `0x${'a'.repeat(64)}`;
const OTHER_HASH: Hex = `0x${'b'.repeat(64)}`;

const getTransactionReceipt = jest.fn();
const getTransaction = jest.fn();
const getTransactionCount = jest.fn();
const client = { getTransactionReceipt, getTransaction, getTransactionCount };
const opts = {
  account: ACCOUNT,
  client,
  validate: async () => true,
  canSend: () => true,
  wasRejected: (error: unknown) => error instanceof Error && error.message === 'wallet rejected',
};
const pending = () => parseWalletRequest(walletRequestSnapshot(ACCOUNT));

beforeEach(() => {
  jest.resetAllMocks();
  installSharedWalletTestBrowser();
  getTransactionReceipt.mockRejectedValue(new TransactionReceiptNotFoundError({ hash: HASH }));
  getTransaction.mockRejectedValue(new TransactionNotFoundError({ hash: HASH }));
});

describe('shared wallet request', () => {
  const storageKey = `govern.wallet-request.v1:${ACCOUNT}`;

  it('refuses to send or clear when cross-tab locks are unavailable', async () => {
    Object.defineProperty(window.navigator, 'locks', { configurable: true, value: undefined });
    const send = jest.fn();
    await expect(sendGuardedWalletRequest({ ...opts, send })).rejects.toThrow('across tabs');
    await expect(clearUnansweredWalletRequest(ACCOUNT, 'unanswered')).rejects.toThrow(
      'across tabs',
    );
    expect(send).not.toHaveBeenCalled();
    expect(pending()).toBeNull();
  });

  it('does not open the wallet if the final validation returns no request', async () => {
    const send = jest.fn();
    await expect(
      sendGuardedWalletRequest({ ...opts, send, validate: async () => null }),
    ).resolves.toEqual({ kind: 'cancelled' });
    expect(send).not.toHaveBeenCalled();
    expect(pending()).toBeNull();
  });

  it('withholds the wallet when saved claim activity becomes unreadable during validation', async () => {
    const send = jest.fn();
    await expect(
      sendGuardedWalletRequest({
        ...opts,
        send,
        validate: async () => {
          window.localStorage.setItem(CLAIM_STATE_STORAGE_KEY, '{broken JSON');
          return true;
        },
      }),
    ).rejects.toThrow('Saved claim activity is unreadable');
    expect(send).not.toHaveBeenCalled();
    expect(pending()).toBeNull();
  });

  it('rejects a receipt check for a different hash without contacting the RPC', async () => {
    await sendGuardedWalletRequest({ ...opts, send: async () => HASH });
    await expect(checkSharedWalletRequest(ACCOUNT, OTHER_HASH, client)).rejects.toThrow(
      'pending wallet request changed',
    );
    expect(getTransactionReceipt).not.toHaveBeenCalled();
    expect(pending()?.hash).toBe(HASH);
  });

  it('blocks signing on an unreadable record and clears only the reviewed version', async () => {
    const corrupt = '{broken JSON';
    window.localStorage.setItem(storageKey, corrupt);
    const send = jest.fn();
    await expect(sendGuardedWalletRequest({ ...opts, send })).rejects.toThrow(
      'saved wallet request could not be read',
    );
    expect(send).not.toHaveBeenCalled();
    await expect(clearUnreadableWalletRequest(ACCOUNT, corrupt)).resolves.toBe(true);
    expect(pending()).toBeNull();

    await sendGuardedWalletRequest({ ...opts, send: async () => HASH });
    await expect(clearUnreadableWalletRequest(ACCOUNT, corrupt)).resolves.toBe(false);
    expect(pending()?.hash).toBe(HASH);
  });

  it('preserves a valid hash with damaged metadata and rejects malformed hashes', async () => {
    const damaged = JSON.stringify({
      id: 1,
      hash: HASH,
      transaction: { from: ACCOUNT, nonce: -1 },
    });
    window.localStorage.setItem(storageKey, damaged);
    expect(pending()).toEqual({ id: HASH, hash: HASH });
    await expect(clearUnreadableWalletRequest(ACCOUNT, damaged)).resolves.toBe(false);
    expect(() => parseWalletRequest(JSON.stringify({ id: '1', hash: '0x123' }))).toThrow(
      'saved wallet request could not be read',
    );
  });

  it('only releases an unseen hash after the wait and a fresh lookup', async () => {
    const clock = jest.spyOn(Date, 'now').mockReturnValue(1000);
    try {
      await sendGuardedWalletRequest({ ...opts, send: async () => HASH });
      const clearLocal = jest.fn();
      await expect(
        stopTrackingUnseenWalletRequest(ACCOUNT, HASH, client, clearLocal),
      ).rejects.toThrow('waiting period');
      expect(clearLocal).not.toHaveBeenCalled();
      clock.mockReturnValue(1000 + UNSEEN_WALLET_WAIT_MS);
      getTransaction.mockResolvedValueOnce({ from: ACCOUNT, nonce: 3 });
      await expect(
        stopTrackingUnseenWalletRequest(ACCOUNT, HASH, client, clearLocal),
      ).rejects.toThrow('can now be checked');
      expect(pending()?.hash).toBe(HASH);
      getTransactionReceipt.mockRejectedValueOnce(new Error('RPC unavailable'));
      await expect(
        stopTrackingUnseenWalletRequest(ACCOUNT, HASH, client, clearLocal),
      ).rejects.toThrow('RPC unavailable');
      await stopTrackingUnseenWalletRequest(ACCOUNT, HASH, client, clearLocal);
      expect(clearLocal).toHaveBeenCalledTimes(1);
      expect(pending()).toBeNull();
    } finally {
      clock.mockRestore();
    }
  });

  it('refuses another tab while the wallet is open and while its hash is pending', async () => {
    let sign!: (hash: Hex) => void;
    let opened!: () => void;
    const walletOpened = new Promise<void>((resolve) => {
      opened = resolve;
    });
    const first = sendGuardedWalletRequest({
      ...opts,
      send: () =>
        new Promise<Hex>((resolve) => {
          sign = resolve;
          opened();
        }),
    });
    await walletOpened;

    const duplicate = jest.fn().mockResolvedValue(OTHER_HASH);
    await expect(sendGuardedWalletRequest({ ...opts, send: duplicate })).resolves.toEqual({
      kind: 'busy',
    });
    await expect(clearUnansweredWalletRequest(ACCOUNT, pending()!.id)).resolves.toBe(false);

    sign(HASH);
    await expect(first).resolves.toMatchObject({ kind: 'sent', hash: HASH });
    await expect(sendGuardedWalletRequest({ ...opts, send: duplicate })).resolves.toEqual({
      kind: 'busy',
      hash: HASH,
    });
    expect(duplicate).not.toHaveBeenCalled();
    await expect(clearUnansweredWalletRequest(ACCOUNT, pending()!.id)).resolves.toBe(false);

    await settleSharedWalletRequest(ACCOUNT, { hash: HASH });
    await expect(sendGuardedWalletRequest({ ...opts, send: duplicate })).resolves.toMatchObject({
      kind: 'sent',
      hash: OTHER_HASH,
    });
    await settleSharedWalletRequest(ACCOUNT, { hash: HASH });
    expect(pending()?.hash).toBe(OTHER_HASH);
  });

  it('reports an unsaved broadcast while retaining the unanswered request guard', async () => {
    const setItem = Storage.prototype.setItem;
    const write = jest.spyOn(Storage.prototype, 'setItem').mockImplementation(function (
      this: Storage,
      key: string,
      value: string,
    ) {
      if (value.includes(HASH)) throw new Error('Storage quota reached');
      setItem.call(this, key, value);
    });
    const logError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    try {
      await expect(
        sendGuardedWalletRequest({ ...opts, send: async () => HASH }),
      ).resolves.toMatchObject({ kind: 'sent', hash: HASH, hashSaved: false });
      expect(pending()).toEqual({ id: '1' });
      const duplicate = jest.fn();
      await expect(sendGuardedWalletRequest({ ...opts, send: duplicate })).resolves.toEqual({
        kind: 'busy',
      });
      expect(duplicate).not.toHaveBeenCalled();
    } finally {
      write.mockRestore();
      logError.mockRestore();
    }
  });

  it('lets another account use its wallet while the first is outstanding', async () => {
    await sendGuardedWalletRequest({ ...opts, send: async () => HASH });
    const other = await sendGuardedWalletRequest({
      ...opts,
      account: OTHER_ACCOUNT,
      send: async () => OTHER_HASH,
    });
    expect(other).toMatchObject({ kind: 'sent', hash: OTHER_HASH });
    expect(pending()?.hash).toBe(HASH);
  });

  it('can recover using the saved sender nonce if the sending tab is gone', async () => {
    const sent = await sendGuardedWalletRequest({ ...opts, send: async () => HASH });
    if (sent.kind !== 'sent') throw new Error('Expected the original send');
    await recordSharedWalletTransaction(ACCOUNT, sent, { from: ACCOUNT, nonce: 3 });

    const duplicate = jest.fn().mockResolvedValue(OTHER_HASH);
    getTransactionCount.mockResolvedValue(3);
    await expect(sendGuardedWalletRequest({ ...opts, send: duplicate })).resolves.toMatchObject({
      kind: 'busy',
    });
    getTransactionCount.mockResolvedValue(4);
    await expect(sendGuardedWalletRequest({ ...opts, send: duplicate })).resolves.toEqual({
      kind: 'settled-elsewhere',
    });
    expect(getTransactionCount).toHaveBeenLastCalledWith({ address: ACCOUNT, blockTag: 'safe' });
    expect(duplicate).not.toHaveBeenCalled();
    expect(pending()).toBeNull();
  });

  it('keeps an unknown hash pending until authenticated identity proves the nonce was used', async () => {
    await sendGuardedWalletRequest({ ...opts, send: async () => HASH });
    await expect(checkSharedWalletRequest(ACCOUNT, HASH, client)).resolves.toEqual({
      kind: 'pending',
      transaction: null,
    });

    getTransactionCount.mockResolvedValue(3);
    await expect(
      checkSharedWalletRequest(ACCOUNT, HASH, client, { from: ACCOUNT, nonce: 3 }),
    ).resolves.toMatchObject({ kind: 'pending' });
    expect(pending()).toMatchObject({ hash: HASH, transaction: { from: ACCOUNT, nonce: 3 } });

    getTransactionCount.mockResolvedValue(4);
    await expect(checkSharedWalletRequest(ACCOUNT, HASH, client)).resolves.toEqual({
      kind: 'nonce-consumed',
    });
    expect(pending()).toBeNull();
  });

  it('leaves an ambiguous hashless send guarded until the user clears it', async () => {
    await expect(
      sendGuardedWalletRequest({
        ...opts,
        send: async () => {
          throw new Error('RPC failed');
        },
      }),
    ).rejects.toThrow('RPC failed');
    const duplicate = jest.fn();
    await expect(sendGuardedWalletRequest({ ...opts, send: duplicate })).resolves.toEqual({
      kind: 'busy',
    });
    expect(duplicate).not.toHaveBeenCalled();
    await expect(clearUnansweredWalletRequest(ACCOUNT, pending()!.id)).resolves.toBe(true);
    expect(pending()).toBeNull();
  });

  it('creates no pending entry when the modal closes during final validation', async () => {
    let open = true;
    const send = jest.fn();
    await expect(
      sendGuardedWalletRequest({
        ...opts,
        canSend: () => open,
        validate: async () => {
          open = false;
          return true;
        },
        send,
      }),
    ).resolves.toEqual({ kind: 'cancelled' });
    expect(send).not.toHaveBeenCalled();
    expect(pending()).toBeNull();
  });
});
