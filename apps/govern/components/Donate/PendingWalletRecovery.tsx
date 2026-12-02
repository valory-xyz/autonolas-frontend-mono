import { useState } from 'react';
import { getPublicClient } from '@wagmi/core';
import { Button, Input, Space, Typography } from 'antd';
import type { Hex } from 'viem';
import { useAccount } from 'wagmi';

import { getErrorMessage } from 'libs/util-functions/src';
import { wagmiConfig } from 'common-util/config/wagmi';
import { MAINNET_CHAIN_ID } from 'common-util/constants/chains';
import { verifySignedTransactionIdentity } from 'common-util/functions/pending-transaction';
import { checkSharedWalletRequest } from 'common-util/functions/shared-wallet-request';
import { recordTransactionIdentity } from 'store/govern';
import { useAppDispatch } from 'store/index';

export const PendingWalletRecovery = ({
  hash,
  onSettled,
}: {
  hash: Hex;
  onSettled: () => Promise<unknown>;
}) => {
  const { address: account } = useAccount();
  const dispatch = useAppDispatch();
  const [proof, setProof] = useState('');
  const [status, setStatus] = useState<{ message: string; error?: boolean }>();
  const [checking, setChecking] = useState(false);

  const check = async () => {
    if (!account || checking) return;
    const client = getPublicClient(wagmiConfig, { chainId: MAINNET_CHAIN_ID });
    if (!client) {
      setStatus({
        message: 'A mainnet connection is required to check this transaction.',
        error: true,
      });
      return;
    }
    setChecking(true);
    setStatus(undefined);

    try {
      const signed = proof.trim();
      const verified = signed ? await verifySignedTransactionIdentity(hash, signed) : undefined;
      setProof('');
      if (verified) dispatch(recordTransactionIdentity({ account, hash, transaction: verified }));

      const resolution = await checkSharedWalletRequest(account, hash, client, verified);
      if (resolution.kind === 'pending') {
        if (resolution.transaction) {
          dispatch(
            recordTransactionIdentity({ account, hash, transaction: resolution.transaction }),
          );
        }
        setStatus({
          message: resolution.transaction
            ? 'The transaction can still be included. Its sender and nonce are recorded.'
            : 'No receipt or sender and nonce were found. Check your wallet for the signed transaction data.',
        });
      } else {
        await onSettled();
        setStatus({
          message:
            resolution.kind === 'nonce-consumed'
              ? 'The sender’s nonce has already been used. Review the refreshed information.'
              : 'The transaction receipt was found. Review the refreshed information.',
        });
      }
    } catch (error) {
      setStatus({ message: getErrorMessage(error), error: true });
    } finally {
      setChecking(false);
    }
  };

  return (
    <details>
      <summary>Check a pending transaction</summary>
      <Space direction="vertical" size={8}>
        <Typography.Text type="secondary">
          If your wallet can export the original signed transaction, use it to verify the sender and
          nonce for this hash. The signed data is checked in your browser.
        </Typography.Text>
        <Input.TextArea
          aria-label="Original signed transaction data"
          placeholder="Signed transaction data (optional)"
          autoComplete="off"
          value={proof}
          onChange={(event) => setProof(event.target.value)}
        />
        <Button size="small" loading={checking} onClick={check} disabled={!account}>
          Check transaction
        </Button>
        {status && (
          <Typography.Text type={status.error ? 'danger' : 'secondary'} role="status">
            {status.message}
          </Typography.Text>
        )}
      </Space>
    </details>
  );
};
