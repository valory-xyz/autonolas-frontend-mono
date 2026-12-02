import { keccak256 } from 'viem';
import { generatePrivateKey, privateKeyToAccount } from 'viem/accounts';

import { verifySignedTransactionIdentity } from './pending-transaction';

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
