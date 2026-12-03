import { useState } from 'react';
import { Alert, Button, Descriptions, Flex, Modal, Space, Spin, Typography } from 'antd';
import { useAccount } from 'wagmi';

import { notifyError, notifySuccess, notifyWarning } from 'libs/util-functions/src';
import { type RetainNotice, useRetain } from 'hooks/useRetain';
import { UNVERIFIED_MESSAGE } from 'common-util/constants/availability';

import { formatOlas } from './ClaimPlanPreview';
import { UnreadableClaimStateRecovery } from './UnreadableClaimStateRecovery';
import { UnreadableWalletRecovery } from './UnreadableWalletRecovery';
import { PendingWalletRecovery } from './PendingWalletRecovery';

const { Text, Paragraph } = Typography;

export const notifyRetainNotice = (notice: RetainNotice) => {
  switch (notice.kind) {
    case 'confirmed':
      if (notice.matches) {
        notifySuccess(
          'Retain confirmed',
          `${formatOlas(notice.expected)} returned to staking inflation, as previewed.`,
        );
      } else {
        notifyWarning(
          'Retain confirmed, but not as previewed',
          `Transaction ${notice.hash}: returned ${
            notice.returned === null ? 'an unknown amount' : formatOlas(notice.returned)
          } (expected ${formatOlas(notice.expected)}); the cursor is at ${
            notice.cursorAfter ?? 'an unread epoch'
          } (expected at least ${notice.expectedToEpoch}).`,
        );
      }
      return;
    case 'confirmed-without-preview':
      notifySuccess(
        'Retain confirmed',
        `Transaction ${notice.hash} returned ${
          notice.returned === null ? 'an unknown amount' : formatOlas(notice.returned)
        }. The saved preview is unavailable. Current cursor: ${notice.cursorAfter ?? 'unknown'}.`,
      );
      return;
    case 'unavailable':
      notifyWarning('Retain not sent', notice.reason);
      return;
    case 'preview-changed':
      notifyWarning(
        'The retainer changed while preparing',
        'Nothing was sent. The revised preview is shown; review it and retain again.',
      );
      return;
    case 'already-in-flight':
      notifyWarning(
        'A retain is already in progress',
        notice.hash
          ? `Transaction ${notice.hash} is still pending. Check your wallet before retaining again.`
          : 'Finish it in your wallet first.',
      );
      return;
    case 'settled-elsewhere':
      notifyWarning('The earlier wallet request has settled. Review the refreshed preview.');
      return;
    case 'wallet-rejected':
      notifyWarning('Retain cancelled in your wallet');
      return;
    case 'tracking-not-saved':
      notifyWarning(
        'Transaction sent but tracking could not be saved',
        `Check your wallet for ${notice.hash} if you reload this page.`,
      );
      return;
    case 'nonce-consumed':
      notifyWarning(
        'The earlier retain can no longer be included',
        `No receipt was found for ${notice.hash}. The sender’s nonce has already been used.`,
      );
      return;
    case 'still-pending':
      notifyWarning(
        'Retain not confirmed yet',
        `Transaction ${notice.hash} is still pending. Check your wallet before retaining again.`,
      );
      return;
    case 'reverted':
      notifyError(`Retain transaction ${notice.hash} failed on-chain`);
      return;
    case 'refresh-failed':
      notifyWarning('Could not refresh the retainer state', notice.message);
      return;
    case 'other':
      notifyError('Failed to retain', notice.message);
      return;
    default: {
      const unhandled: never = notice;
      notifyError('Failed to retain', JSON.stringify(unhandled));
    }
  }
};

const epochRange = (from: number, to: number) =>
  to - from === 1 ? `epoch ${from}` : `epochs ${from}–${to - 1}`;

export const RetainModal = ({ onClose }: { onClose: () => void }) => {
  const {
    availability,
    preview,
    retain,
    cancelPreparation,
    refresh,
    pendingHash,
    unreadableSnapshot,
    canDismissPendingRetain,
    dismissPendingRetain,
    buttonState,
    revision,
  } = useRetain({ onNotice: notifyRetainNotice, poll: true });

  const next = preview?.transactions[0];
  const close = () => {
    cancelPreparation();
    onClose();
  };
  return (
    <Modal title="Retain staking incentives" open width={720} footer={null} onCancel={close}>
      <Flex vertical gap={16}>
        <Paragraph type="secondary" style={{ marginBottom: 0 }}>
          Voting power left unallocated goes to the retainer. Calling retain() returns the
          retainer&apos;s share of each finished epoch to staking inflation. Anyone can call it; it
          pays nothing to the caller. It has no pause check of its own.
        </Paragraph>

        <UnreadableClaimStateRecovery />
        {unreadableSnapshot != null && <UnreadableWalletRecovery snapshot={unreadableSnapshot} />}
        {pendingHash && (
          <>
            <Text type="warning">{`Transaction ${pendingHash} is still pending.`}</Text>
            <PendingWalletRecovery key={pendingHash} hash={pendingHash} onSettled={refresh} />
          </>
        )}
        {canDismissPendingRetain && (
          <Space size={8} wrap>
            <Text type="warning">
              Check your wallet for the earlier request before clearing it.
            </Text>
            <Button size="small" onClick={dismissPendingRetain}>
              Clear unanswered request
            </Button>
          </Space>
        )}

        {revision && (
          <Alert
            type="warning"
            showIcon
            data-testid="retain-revision"
            message="The preview changed before the wallet opened"
            description={`Shown: ${
              revision.before
                ? `${epochRange(revision.before.fromEpoch, revision.before.toEpoch)}, ${formatOlas(revision.before.expectedReturn)}`
                : 'nothing'
            }. Now: ${
              revision.after
                ? `${epochRange(revision.after.fromEpoch, revision.after.toEpoch)}, ${formatOlas(revision.after.expectedReturn)}`
                : 'nothing to retain'
            }. Nothing was sent; review the revised preview below.`}
          />
        )}

        {availability.status === 'checking' ? (
          <Spin />
        ) : (
          <>
            {preview && preview.toEpoch > preview.fromEpoch && (
              <Descriptions size="small" column={1} bordered data-testid="retain-preview">
                <Descriptions.Item label="Eligible range">
                  {epochRange(preview.fromEpoch, preview.toEpoch)}
                </Descriptions.Item>
                <Descriptions.Item label="Per transaction">
                  {`Up to ${preview.epochsPerTransaction} epoch${
                    preview.epochsPerTransaction === 1 ? '' : 's'
                  } (maxNumClaimingEpochs, read from the Dispenser)`}
                </Descriptions.Item>
                {next && (
                  <Descriptions.Item label="Next transaction">
                    {`${epochRange(next.fromEpoch, next.toEpoch)}: returns ${formatOlas(
                      next.expectedReturn,
                    )}`}
                  </Descriptions.Item>
                )}
                <Descriptions.Item label="Expected return to staking inflation">
                  {`${formatOlas(preview.totalReturn)} over ${preview.transactions.length} transaction${
                    preview.transactions.length === 1 ? '' : 's'
                  }${preview.isComplete ? '' : ' (unverified: later epochs not quoted)'}`}
                </Descriptions.Item>
              </Descriptions>
            )}

            {availability.status === 'unverified' && (
              <Alert
                type="error"
                showIcon
                message={UNVERIFIED_MESSAGE}
                description={availability.reason}
                data-testid="retain-unverified"
              />
            )}
            {availability.status === 'unavailable' && (
              <Alert
                type="info"
                showIcon
                message="Retain is not available"
                description={availability.reason}
                data-testid="retain-unavailable"
              />
            )}

            <Text type="secondary">
              Amounts are computed from on-chain epoch data. The transaction is simulated right
              before you sign it.
            </Text>
            <Button
              type="primary"
              size="large"
              disabled={availability.status !== 'available'}
              loading={buttonState !== 'idle'}
              onClick={retain}
            >
              {buttonState === 'preparing' ? 'Simulating retain...' : 'Simulate and retain'}
            </Button>
          </>
        )}
      </Flex>
    </Modal>
  );
};

export const RetainStakingIncentives = () => {
  const { isConnected } = useAccount();
  const [showModal, setShowModal] = useState(false);
  if (process.env.NEXT_PUBLIC_ENABLE_GOVERN_RETAIN !== 'true') return null;
  return (
    <Flex gap={8} vertical>
      <Button
        onClick={() => setShowModal(true)}
        disabled={!isConnected}
        size="large"
        style={{ width: 'fit-content' }}
      >
        Retain Staking Incentives
      </Button>
      {showModal && <RetainModal onClose={() => setShowModal(false)} />}
    </Flex>
  );
};
