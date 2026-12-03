import { useState } from 'react';
import { getPublicClient } from '@wagmi/core';
import { Button, Checkbox, Input, Space, Typography } from 'antd';
import type { Hex } from 'viem';
import { useAccount } from 'wagmi';

import { getErrorMessage, notifySuccess, notifyWarning } from 'libs/util-functions/src';
import { wagmiConfig } from 'common-util/config/wagmi';
import { MAINNET_CHAIN_ID } from 'common-util/constants/chains';
import { verifySignedTransactionIdentity } from 'common-util/functions/pending-transaction';
import {
  checkSharedWalletRequest,
  reconcileSafeWalletRequest,
  stopTrackingUnseenWalletRequest,
} from 'common-util/functions/shared-wallet-request';
import { isTransactionHash } from 'common-util/functions/transaction-record';
import { clearPendingTransaction, recordTransactionIdentity } from 'store/govern';
import { useAppDispatch, useAppSelector } from 'store/index';

export const PendingWalletRecovery = ({
  hash,
  onSettled,
}: {
  hash: Hex;
  onSettled: () => Promise<unknown>;
}) => {
  const { address: account } = useAccount();
  const dispatch = useAppDispatch();
  const receiptWaiting = useAppSelector(({ govern }) => {
    if (!account) return false;
    const retain = govern.pendingRetains[account];
    return (
      (retain?.status === 'waiting' && retain.hash === hash) ||
      govern.pendingClaims[account]?.some(
        (item) => item.status === 'waiting' && item.hash === hash,
      ) ||
      false
    );
  });
  const [proof, setProof] = useState('');
  const [executionHash, setExecutionHash] = useState('');
  const [unseen, setUnseen] = useState(false);
  const [walletChecked, setWalletChecked] = useState(false);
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
    setUnseen(false);
    setWalletChecked(false);

    try {
      const signed = proof.trim();
      const verified = signed ? await verifySignedTransactionIdentity(hash, signed) : undefined;
      setProof('');
      if (verified) dispatch(recordTransactionIdentity({ account, hash, transaction: verified }));

      const resolution = await checkSharedWalletRequest(account, hash, client, verified);
      if (resolution.kind === 'pending') {
        setUnseen(!resolution.transaction);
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

  const recover = async (useSafeReceipt: boolean) => {
    if (!account || checking || receiptWaiting || (!useSafeReceipt && !walletChecked)) return;
    const client = getPublicClient(wagmiConfig, { chainId: MAINNET_CHAIN_ID });
    if (!client) {
      setStatus({
        message: 'A mainnet connection is required to recover this request.',
        error: true,
      });
      return;
    }
    setChecking(true);
    setStatus(undefined);
    const clearLocal = () => dispatch(clearPendingTransaction({ account, hash }));
    try {
      if (useSafeReceipt) {
        const execution = executionHash.trim();
        if (!isTransactionHash(execution))
          throw new Error('Enter an Ethereum execution transaction hash.');
        const success = await reconcileSafeWalletRequest(
          account,
          hash,
          execution,
          client,
          clearLocal,
        );
        if (success) notifySuccess('Safe execution confirmed');
        else
          notifyWarning('Safe execution failed', 'Review the refreshed state before trying again.');
      } else {
        await stopTrackingUnseenWalletRequest(account, hash, client, clearLocal);
        const message = 'Stopped tracking this request. Your wallet may still execute it.';
        setStatus({ message });
        notifyWarning('Tracking stopped', message);
      }
      await onSettled();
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
        {unseen && !receiptWaiting && (
          <>
            <Input
              aria-label="Safe execution transaction hash"
              placeholder="Ethereum execution hash from Safe"
              value={executionHash}
              onChange={(event) => setExecutionHash(event.target.value)}
            />
            <Button
              size="small"
              disabled={!account || checking || !executionHash.trim()}
              onClick={() => recover(true)}
            >
              Verify Safe execution
            </Button>
            <Typography.Text type="secondary">
              You can stop tracking an unseen request after five minutes. Check your wallet or Safe
              queue first. The request may still execute and submitting again can cost gas.
            </Typography.Text>
            <Checkbox
              checked={walletChecked}
              onChange={(event) => setWalletChecked(event.target.checked)}
            >
              I checked my wallet or Safe queue and understand the risk.
            </Checkbox>
            <Button
              danger
              size="small"
              disabled={!account || checking || !walletChecked}
              onClick={() => recover(false)}
            >
              Stop tracking unseen request
            </Button>
          </>
        )}
        {status && (
          <Typography.Text type={status.error ? 'danger' : 'secondary'} role="status">
            {status.message}
          </Typography.Text>
        )}
      </Space>
    </details>
  );
};
