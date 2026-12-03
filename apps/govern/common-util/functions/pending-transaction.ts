import {
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type TransactionSerialized,
  TransactionNotFoundError,
  TransactionReceiptNotFoundError,
  isHex,
  isAddressEqual,
  parseAbiItem,
  parseEventLogs,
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

const safeExecutionEvents = [
  parseAbiItem('event ExecutionSuccess(bytes32 txHash, uint256 payment)'),
  parseAbiItem('event ExecutionFailure(bytes32 txHash, uint256 payment)'),
  parseAbiItem('event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)'),
  parseAbiItem('event ExecutionFailure(bytes32 indexed txHash, uint256 payment)'),
];

export const readSafeExecution = async (
  client: Pick<TransactionClient, 'getTransactionReceipt'>,
  safe: Address,
  safeHash: Hex,
  executionHash: Hex,
) => {
  const receipt = await client.getTransactionReceipt({ hash: executionHash });
  const logs = receipt.logs.filter(({ address }) => isAddressEqual(address, safe));
  for (const event of safeExecutionEvents) {
    // Safe versions use both indexed and unindexed forms of the same execution event.
    const match = parseEventLogs({ abi: [event], logs }).find(
      (log) =>
        'txHash' in log.args && String(log.args.txHash).toLowerCase() === safeHash.toLowerCase(),
    );
    if (match) return receipt.status === 'success' && event.name === 'ExecutionSuccess';
  }
  throw new Error('That Ethereum receipt does not contain an execution for this Safe proposal.');
};
