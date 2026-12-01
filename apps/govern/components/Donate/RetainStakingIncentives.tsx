import { useState } from 'react';
import { Alert, Button, Descriptions, Flex, Modal, Space, Spin, Typography } from 'antd';
import { useAccount } from 'wagmi';

import { notifyError, notifySuccess, notifyWarning } from 'libs/util-functions/src';
import { type RetainNotice, useRetain } from 'hooks/useRetain';
import { UNVERIFIED_MESSAGE } from 'common-util/functions/retain';

import { formatOlas } from './ClaimPlanPreview';

const { Text, Paragraph } = Typography;

export const notifyRetainNotice = (notice: RetainNotice) => {
  switch (notice.kind) {
    case 'confirmed':
      notifySuccess(
        'Retain confirmed',
        notice.returned === null
          ? `Transaction ${notice.hash} confirmed.`
          : `${formatOlas(notice.returned)} returned to staking inflation.`,
      );
      return;
    case 'unavailable':
      notifyWarning('Retain not sent', notice.reason);
      return;
    case 'preview-changed':
      notifyWarning(
        'The retainer changed while preparing',
        'Nothing was sent. The preview has been refreshed; review it and retain again.',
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
    case 'wallet-rejected':
      notifyWarning('Retain cancelled in your wallet');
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
    pendingHash,
    canDismissPendingRetain,
    dismissPendingRetain,
    buttonState,
  } = useRetain({ onNotice: notifyRetainNotice, poll: true });

  const next = preview?.transactions[0];
  return (
    <Modal title="Retain staking incentives" open width={720} footer={null} onCancel={onClose}>
      <Flex vertical gap={16}>
        <Paragraph type="secondary" style={{ marginBottom: 0 }}>
          Voting power left unallocated goes to the retainer. Calling retain() returns the
          retainer&apos;s share of each finished epoch to staking inflation. Anyone can call it; it
          pays nothing to the caller. It has no pause check of its own.
        </Paragraph>

        {pendingHash && (
          <Space size={8} wrap>
            <Text type="warning">{`Transaction ${pendingHash} is still pending.`}</Text>
            {canDismissPendingRetain && (
              <Button size="small" onClick={dismissPendingRetain}>
                Dismiss
              </Button>
            )}
          </Space>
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
