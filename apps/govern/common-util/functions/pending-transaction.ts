import {
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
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
