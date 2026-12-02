import {
  type Address,
  type Hex,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
} from 'viem';

import {
  checkSharedWalletRequest,
  clearUnansweredWalletRequest,
  parseWalletRequest,
  recordSharedWalletTransaction,
  sendGuardedWalletRequest,
  settleSharedWalletRequest,
  walletRequestSnapshot,
} from './shared-wallet-request';
import { installSharedWalletTestBrowser } from './shared-wallet-request.test-utils';

const ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const OTHER_ACCOUNT: Address = '0x00000000000000000000000000000000000000bb';
const HASH: Hex = '0xabc';
const OTHER_HASH: Hex = '0xdef';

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
