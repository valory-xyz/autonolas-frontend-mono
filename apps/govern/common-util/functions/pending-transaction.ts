import {
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type TransactionSerialized,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  isHex,
  keccak256,
  parseTransaction,
  recoverTransactionAddress,
} from 'viem';

import type { TransactionIdentity } from 'store/govern';

type TransactionClient = Pick<
  PublicClient,
  'getTransaction' | 'getTransactionCount' | 'getTransactionReceipt'
>;

export const readTransactionIdentity = async (
  client: Pick<TransactionClient, 'getTransaction'>,
  hash: Hex,
): Promise<TransactionIdentity | null> => {
  try {
    const { from, nonce } = await client.getTransaction({ hash });
    return { from, nonce };
  } catch (error) {
    if (error instanceof TransactionNotFoundError) return null;
    throw error;
  }
};

/** The wallet's signed bytes authenticate the exact hash, sender and nonce. */
export const verifySignedTransactionIdentity = async (
  hash: Hex,
  raw: string,
): Promise<TransactionIdentity> => {
  if (!isHex(raw) || keccak256(raw).toLowerCase() !== hash.toLowerCase()) {
    throw new Error('The signed transaction does not match the pending hash.');
  }
  const serializedTransaction = raw as TransactionSerialized;
  const { chainId, nonce } = parseTransaction(serializedTransaction);
  if (chainId !== undefined && chainId !== 1) {
    throw new Error('The signed transaction belongs to a different chain.');
  }
  if (nonce === undefined) throw new Error('The signed transaction does not include a nonce.');
  const from = await recoverTransactionAddress({ serializedTransaction });
  return { from, nonce };
};

type Resolution =
  | { kind: 'receipt'; receipt: TransactionReceipt }
  | { kind: 'nonce-consumed' }
  | { kind: 'pending'; transaction: TransactionIdentity | null };

export const readTransactionResolution = async (
  client: TransactionClient,
  hash: Hex,
  identity?: TransactionIdentity,
): Promise<Resolution> => {
  try {
    return { kind: 'receipt', receipt: await client.getTransactionReceipt({ hash }) };
  } catch (error) {
    if (!(error instanceof TransactionReceiptNotFoundError)) throw error;
  }

  const transaction = identity ?? (await readTransactionIdentity(client, hash));
  if (transaction) {
    const nonce = await client.getTransactionCount({ address: transaction.from, blockTag: 'safe' });
    // The original transaction can no longer be included when its sender's nonce has been
    // consumed. Without a receipt we can't attribute the on-chain effect to this hash.
    if (nonce > transaction.nonce) return { kind: 'nonce-consumed' };
  }
  return { kind: 'pending', transaction };
};
