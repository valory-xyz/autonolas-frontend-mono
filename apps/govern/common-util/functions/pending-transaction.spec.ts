import {
  encodeAbiParameters,
  encodeEventTopics,
  keccak256,
  parseAbiItem,
  type TransactionReceipt,
} from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { readSafeExecution, verifySignedTransactionIdentity } from './pending-transaction';

const makeSignedTransaction = async (chainId = 1) => {
  const account = privateKeyToAccount(generatePrivateKey());
  const signed = await account.signTransaction({
    chainId,
    to: account.address,
    nonce: 3,
    type: 'eip1559',
    maxFeePerGas: 10n,
    maxPriorityFeePerGas: 1n,
    gas: 21000n,
    value: 0n,
  });
  return { signed, hash: keccak256(signed), from: account.address };
};

describe('verifySignedTransactionIdentity', () => {
  it('derives sender and nonce from the original signed transaction', async () => {
    const { signed, hash, from } = await makeSignedTransaction();
    await expect(verifySignedTransactionIdentity(hash, signed)).resolves.toEqual({
      from,
      nonce: 3,
    });
  });

  it('rejects a different signed transaction and one from another chain', async () => {
    const first = await makeSignedTransaction();
    const second = await makeSignedTransaction(10);
    await expect(verifySignedTransactionIdentity(first.hash, second.signed)).rejects.toThrow(
      'does not match the pending hash',
    );
    await expect(verifySignedTransactionIdentity(second.hash, second.signed)).rejects.toThrow(
      'different chain',
    );
  });
});

describe('readSafeExecution', () => {
  const safe = `0x${'1'.repeat(40)}` as const;
  const wrongSafe = `0x${'2'.repeat(40)}` as const;
  const safeHash = `0x${'3'.repeat(64)}` as const;
  const executionHash = `0x${'4'.repeat(64)}` as const;

  it.each([false, true])(
    'matches both forms of a Safe execution event (indexed=%s)',
    async (indexed) => {
      const event = indexed
        ? parseAbiItem('event ExecutionSuccess(bytes32 indexed txHash, uint256 payment)')
        : parseAbiItem('event ExecutionSuccess(bytes32 txHash, uint256 payment)');
      const topics = indexed
        ? encodeEventTopics({
            abi: [event],
            eventName: 'ExecutionSuccess',
            args: { txHash: safeHash },
          })
        : encodeEventTopics({ abi: [event], eventName: 'ExecutionSuccess' });
      const data = indexed
        ? encodeAbiParameters([{ type: 'uint256' }], [0n])
        : encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [safeHash, 0n]);
      const receipt = {
        status: 'success',
        logs: [{ address: safe, topics, data }],
      } as TransactionReceipt;
      const client = { getTransactionReceipt: jest.fn().mockResolvedValue(receipt) };
      await expect(readSafeExecution(client, safe, safeHash, executionHash)).resolves.toBe(true);
      await expect(readSafeExecution(client, wrongSafe, safeHash, executionHash)).rejects.toThrow(
        'does not contain',
      );
      await expect(readSafeExecution(client, safe, executionHash, executionHash)).rejects.toThrow(
        'does not contain',
      );
    },
  );

  it('recognizes Safe execution failure even when the outer transaction succeeded', async () => {
    const event = parseAbiItem('event ExecutionFailure(bytes32 indexed txHash, uint256 payment)');
    const topics = encodeEventTopics({
      abi: [event],
      eventName: 'ExecutionFailure',
      args: { txHash: safeHash },
    });
    const data = encodeAbiParameters([{ type: 'uint256' }], [0n]);
    const receipt = {
      status: 'success',
      logs: [{ address: safe, topics, data }],
    } as TransactionReceipt;
    const client = { getTransactionReceipt: jest.fn().mockResolvedValue(receipt) };
    await expect(readSafeExecution(client, safe, safeHash, executionHash)).resolves.toBe(false);
  });
});
