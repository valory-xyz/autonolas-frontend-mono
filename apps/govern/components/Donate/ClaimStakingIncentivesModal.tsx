import { useMemo, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { Button, Collapse, Flex, Modal, Space, Spin, Steps, Table, Tag, Typography } from 'antd';

import { formatWeiNumber, notifyError, notifySuccess } from 'libs/util-functions/src';
import { useAppSelector } from 'store/index';
import { StakingContract } from 'types';
import { useClaimableNomineesBatches } from 'hooks/useClaimableNomineeBatches';
import { useClaimStakingIncentivesBatch } from 'hooks/useClaimStakingIncentivesBatch';
import {
  AVAILABILITY_POLL_MS,
  type StakingClaimAvailability,
  recordAvailability,
  useStakingClaimAvailability,
} from 'hooks/useStakingClaimAvailability';

import { ClaimAvailabilityAlert, isClaimAvailable } from './ClaimAvailabilityAlert';
import { StakingIncentivesModalContainer } from './styles';

const { Text } = Typography;

const MODAL_WIDTH = 860;
const TABLE_SCROLL_HEIGHT = 420;
const STEP_CHANGE_DELAY = 1000;

const modalProps = {
  title: 'Claim Staking Incentives',
  open: true,
  width: MODAL_WIDTH,
  footer: null,
} as const;

const getSteps = (totalSteps: number) =>
  Array.from({ length: totalSteps }, (_, index) => ({
    title: `Batch ${index + 1}`,
    description: `Claim staking incentives batch #${index + 1}`,
  }));

const columns = [
  {
    title: 'Staking contract',
    dataIndex: 'metadata',
    render: (metadata: StakingContract['metadata']) => <Text>{metadata?.name}</Text>,
  },
  {
    title: 'Chain Id',
    dataIndex: 'chainId',
    width: 120,
  },
  {
    title: "Next Week's Weight",
    width: 200,
    dataIndex: 'nextWeight',
    render: (nextWeight: StakingContract['nextWeight']) => (
      <Space size={2} direction="vertical">
        <Text>{`${formatWeiNumber({
          value: nextWeight?.percentage,
          maximumFractionDigits: 3,
        })}%`}</Text>
        <Text type="secondary">{`${formatWeiNumber({
          value: nextWeight?.value,
          maximumFractionDigits: 3,
        })} veOLAS`}</Text>
      </Space>
    ),
  },
];

type ClaimStakingIncentivesModalProps = {
  onClose: () => void;
};

export const ClaimStakingIncentivesModal = ({ onClose }: ClaimStakingIncentivesModalProps) => {
  const [currentBatch, setCurrentBatch] = useState(0);
  const [claimedBatches, setClaimedBatches] = useState<number[]>([]);
  const { stakingContracts } = useAppSelector((state) => state.govern);
  const queryClient = useQueryClient();

  // Polled while the modal is open, so a pause that lands mid-flow disables the claim.
  const { availability } = useStakingClaimAvailability({ pollIntervalMs: AVAILABILITY_POLL_MS });

  const { nomineesToClaimBatches, isLoadingClaimableBatches, clearClaimableBatches } =
    useClaimableNomineesBatches();
  const { claimIncentivesForBatch, cancelPreparedClaim, isPending, isEstimating } =
    useClaimStakingIncentivesBatch({
      onSuccess: () => {
        setClaimedBatches((prev) => [...prev, currentBatch]);
        // Only move to next batch, if more batches are remaining.
        if (currentBatch < nomineesToClaimBatches.length - 1) {
          setTimeout(() => {
            setCurrentBatch((prev) => prev + 1);
          }, STEP_CHANGE_DELAY);
        }
        notifySuccess(`Staking incentives for batch ${currentBatch + 1} claimed successfully`);
      },
      onError: (error) => {
        console.error(error);
        notifyError(
          `Failed to claim staking incentives for batch ${currentBatch + 1}`,
          error instanceof Error ? error.message : undefined,
        );
      },
      onUnavailable: (latest) => {
        // Shown everywhere at once, unless an even newer reading is already recorded.
        recordAvailability(queryClient, latest);
        notifyError(
          latest.status === 'paused'
            ? `Batch ${currentBatch + 1} was not sent: staking incentive claims are paused`
            : `Batch ${currentBatch + 1} was not sent: unable to verify availability`,
          latest.reason,
        );
      },
    });

  const nomineesForCurrentBatch = useMemo(() => {
    const [, currentBatchNomineesSubArray] = nomineesToClaimBatches?.[currentBatch] ?? [];
    if (!currentBatchNomineesSubArray) return [];
    return currentBatchNomineesSubArray
      .flat()
      .map((nomineeAddress) => {
        const nominee = stakingContracts.find((nominee) => nominee.address === nomineeAddress);
        if (!nominee) return null;
        return nominee;
      })
      .filter((nominee): nominee is StakingContract => nominee !== null);
  }, [currentBatch, nomineesToClaimBatches, stakingContracts]);

  const handleClose = () => {
    // A claim still being prepared must not open the wallet after the modal is gone.
    cancelPreparedClaim();
    /* Clear claimable batches when the modal is closed, 
    this will ensure every time the modal is opened again it has the latest content. */
    clearClaimableBatches();
    onClose();
  };

  const handleClaimForBatch = () => claimIncentivesForBatch(nomineesToClaimBatches[currentBatch]);

  const isCurrentBatchClaimed = claimedBatches.includes(currentBatch);
  return (
    <Modal {...modalProps} onCancel={handleClose}>
      {nomineesToClaimBatches.length === 0 || isLoadingClaimableBatches ? (
        <EmptyModalContent isLoadingClaimableBatches={isLoadingClaimableBatches} />
      ) : (
        <ModalContent
          nomineesToClaimBatches={nomineesToClaimBatches}
          currentBatch={currentBatch}
          isCurrentBatchClaimed={isCurrentBatchClaimed}
          nomineesForCurrentBatch={nomineesForCurrentBatch}
          isPending={isPending}
          isEstimating={isEstimating}
          availability={availability}
          handleClaimForBatch={handleClaimForBatch}
        />
      )}
    </Modal>
  );
};

const EmptyModalContent = ({
  isLoadingClaimableBatches,
}: {
  isLoadingClaimableBatches: boolean;
}) => (
  <StakingIncentivesModalContainer $isEmpty>
    {isLoadingClaimableBatches && <Spin />}
    <Text style={{ fontSize: 18 }}>
      {isLoadingClaimableBatches
        ? 'Calculating which staking contracts can be claimed!'
        : 'All staking incentives were claimed this epoch.'}
    </Text>
  </StakingIncentivesModalContainer>
);

type ModalContentProps = {
  nomineesToClaimBatches: ReturnType<typeof useClaimableNomineesBatches>['nomineesToClaimBatches'];
  currentBatch: number;
  isCurrentBatchClaimed: boolean;
  nomineesForCurrentBatch: StakingContract[];
  isPending: boolean;
  isEstimating: boolean;
  availability: StakingClaimAvailability;
  handleClaimForBatch: () => void;
};

const ModalContent = ({
  nomineesToClaimBatches,
  currentBatch,
  isCurrentBatchClaimed,
  nomineesForCurrentBatch,
  isPending,
  isEstimating,
  availability,
  handleClaimForBatch,
}: ModalContentProps) => (
  <StakingIncentivesModalContainer>
    <Steps
      size="small"
      items={getSteps(nomineesToClaimBatches.length)}
      current={currentBatch}
      direction="vertical"
    />

    <Flex vertical gap={16} style={{ width: '100%', padding: '0 16px' }}>
      {isCurrentBatchClaimed && (
        <div>
          <Tag color="success">Batch Claimed</Tag>
        </div>
      )}

      <Collapse
        items={[
          {
            key: '1',
            label: "Staking Contracts' Details",
            children: (
              <Table
                scroll={{ y: TABLE_SCROLL_HEIGHT }}
                columns={columns}
                dataSource={nomineesForCurrentBatch}
                pagination={false}
                rowKey="address"
              />
            ),
          },
        ]}
      />

      {!isCurrentBatchClaimed && <ClaimAvailabilityAlert availability={availability} />}

      {!isCurrentBatchClaimed && (
        <Button
          type="primary"
          size="large"
          loading={isPending}
          disabled={!isClaimAvailable(availability)}
          onClick={handleClaimForBatch}
        >
          {isEstimating
            ? 'Estimating bridge costs...'
            : availability.status === 'checking'
              ? 'Checking availability...'
              : 'Claim Incentives'}
        </Button>
      )}
    </Flex>
  </StakingIncentivesModalContainer>
);
