import { useRef } from 'react';
import { Button, Flex, Modal, Space, Spin, Typography } from 'antd';

import { notifyError, notifySuccess, notifyWarning } from 'libs/util-functions/src';
import { useAppSelector } from 'store/index';
import {
  AVAILABILITY_POLL_MS,
  useStakingClaimAvailability,
} from 'hooks/useStakingClaimAvailability';
import { useClaimableNomineesBatches } from 'hooks/useClaimableNomineeBatches';
import {
  type ClaimButtonState,
  type ClaimNotice,
  stillPendingMessage,
  useClaimStakingIncentivesBatch,
} from 'hooks/useClaimStakingIncentivesBatch';
import type { ClaimPlan } from 'common-util/functions/historical-claim-plan';
import type { StakingContract } from 'types';

import { ClaimAvailabilityAlert, isClaimAvailable } from './ClaimAvailabilityAlert';
import { NextStep, PlanSummary, PreparedClaimPanel, TargetsTable } from './ClaimPlanPreview';
import { UnreadableClaimStateRecovery } from './UnreadableClaimStateRecovery';
import { UnreadableWalletRecovery } from './UnreadableWalletRecovery';
import { PendingWalletRecovery } from './PendingWalletRecovery';
import { StakingIncentivesModalContainer } from './styles';

const { Text } = Typography;

const MODAL_WIDTH = 920;
const FAILED_ON_CHAIN_HINT = 'Claim again to sign a new transaction.';

const modalProps = {
  title: 'Claim Staking Incentives',
  open: true,
  width: MODAL_WIDTH,
  footer: null,
} as const;

const isClaimFailure = ({ kind }: ClaimNotice) =>
  kind === 'reverted-after-simulation' ||
  kind === 'contract-reverted' ||
  kind === 'rpc-unavailable' ||
  kind === 'other';

const notifyClaimNotice = (notice: ClaimNotice, batchNumber: number) => {
  switch (notice.kind) {
    case 'unavailable':
      notifyWarning('Claim held', notice.reason);
      return;
    case 'wallet-rejected':
      notifyWarning('Claim cancelled in your wallet');
      return;
    case 'nothing-to-claim':
      notifyWarning('These incentives were already claimed. Nothing is left to claim.');
      return;
    case 'confirmation-required':
      notifyWarning(
        'The transaction changed before the wallet opened',
        'Nothing was sent. Review the changes and confirm again.',
      );
      return;
    case 'quote-changed':
      notifyWarning(
        'The simulation did not match the preview',
        'Nothing was sent. The plan has been recalculated; review it and claim again.',
      );
      return;
    case 'claims-changed':
      notifyWarning(
        'Claims changed while preparing the transaction',
        'The list has been refreshed. Review it and claim again.',
      );
      return;
    case 'reverted-after-simulation':
      notifyError(`Claim transaction ${batchNumber} failed on-chain`, FAILED_ON_CHAIN_HINT);
      return;
    case 'tracking-not-saved':
      notifyWarning(
        'Transaction sent but tracking could not be saved',
        `Check your wallet for ${notice.hash} if you reload this page.`,
      );
      return;
    case 'nonce-consumed':
      notifyWarning(
        'The earlier claim can no longer be included',
        `No receipt was found for ${notice.hash}. The sender’s nonce has already been used.`,
      );
      return;
    case 'still-pending':
      notifyWarning(
        'Claim not confirmed yet',
        notice.timedOut
          ? stillPendingMessage(notice.hash)
          : `Could not confirm transaction ${notice.hash}. Check your wallet before claiming again.`,
      );
      return;
    case 'already-in-flight':
      notifyWarning('A claim is already in progress', notice.message);
      return;
    case 'refresh-failed':
      notifyWarning('Could not refresh the claim list', notice.message);
      return;
    case 'contract-reverted':
      notifyError('The Dispenser rejected the claim', notice.message);
      return;
    case 'rpc-unavailable':
      notifyError('Mainnet RPC request failed', notice.message);
      return;
    case 'other':
      notifyError(
        `Failed to claim staking incentives (transaction ${batchNumber})`,
        notice.message,
      );
      return;
    default: {
      // A new kind must be handled above; until then it still reads as a failure.
      const unhandled: never = notice;
      notifyError('Failed to claim staking incentives', JSON.stringify(unhandled));
    }
  }
};

type ClaimStakingIncentivesModalProps = {
  onClose: () => void;
};

export const ClaimStakingIncentivesModal = ({ onClose }: ClaimStakingIncentivesModalProps) => {
  const { availability, checkNow, readCachedAvailability } = useStakingClaimAvailability({
    pollIntervalMs: AVAILABILITY_POLL_MS,
  });
  const canClaim = isClaimAvailable(availability);
  const { stakingContracts } = useAppSelector((state) => state.govern);
  const {
    plan,
    nomineesToClaimBatches: steps,
    claimableBatchesError,
    isLoadingClaimableBatches,
    clearClaimableBatches,
    refetchClaimableBatches,
  } = useClaimableNomineesBatches();
  // Steps already confirmed while this modal is open, so the next one is numbered after them.
  const confirmedCount = useRef(0);

  const {
    prepareClaimForStep,
    confirmPreparedClaim,
    discardPreparedClaim,
    prepared,
    dismissPendingClaim,
    claimButtonState,
    pendingHash,
    unreadableSnapshot,
    canDismissPendingClaim,
  } = useClaimStakingIncentivesBatch({
    checkAvailability: checkNow,
    readCachedAvailability,
    onSuccess: () => {
      confirmedCount.current += 1;
      notifySuccess(
        `Claim transaction ${confirmedCount.current} confirmed`,
        'Recalculating the plan from the new cursors.',
      );
    },
    onNotice: (notice) => {
      if (isClaimFailure(notice)) console.error(notice);
      else console.warn(notice);
      notifyClaimNotice(notice, confirmedCount.current + 1);
    },
    onReceiptLookupFailed: ({ hash }) =>
      notifyWarning(
        `Could not check claim transaction ${hash}`,
        'It may still be pending. Check your wallet or a block explorer.',
      ),
    onLateReceipt: ({ hash, claimed, savedCursorsUnavailable }) => {
      if (claimed) {
        const message = `Claim transaction ${hash} was confirmed.`;
        if (savedCursorsUnavailable) {
          notifySuccess(
            message,
            'Saved cursor advances are unavailable. Claim availability is being refreshed.',
          );
        } else {
          notifySuccess(message);
        }
      } else {
        notifyError(`Claim transaction ${hash} failed on-chain`, FAILED_ON_CHAIN_HINT);
      }
    },
    refetchClaimableBatches,
    // The plan always starts at its next transaction, so a rebuild needs no reset here.
    onBatchesRebuilt: () => undefined,
  });

  const handleClose = () => {
    // A prepared claim is dropped with the modal, so it can never be sent unseen.
    discardPreparedClaim();
    // Cleared on close, so a reopened modal reads fresh cursors and quotes.
    clearClaimableBatches();
    onClose();
  };

  const nextStep = steps[0];
  return (
    <Modal {...modalProps} onCancel={handleClose}>
      <ClaimAvailabilityAlert availability={availability} />
      <UnreadableClaimStateRecovery />
      {unreadableSnapshot != null && <UnreadableWalletRecovery snapshot={unreadableSnapshot} />}
      {(pendingHash || canDismissPendingClaim) && (
        <Space direction="vertical" size={4}>
          {pendingHash && (
            <>
              <Text type="warning">{stillPendingMessage(pendingHash)}</Text>
              <PendingWalletRecovery
                key={pendingHash}
                hash={pendingHash}
                onSettled={async () => {
                  discardPreparedClaim();
                  await refetchClaimableBatches();
                }}
              />
            </>
          )}
          {canDismissPendingClaim && (
            <Space size={8}>
              <Text type="secondary">
                Check your wallet for the earlier request before clearing it.
              </Text>
              <Button size="small" onClick={dismissPendingClaim}>
                Clear unanswered request
              </Button>
            </Space>
          )}
        </Space>
      )}
      {claimableBatchesError ? (
        <StakingIncentivesModalContainer $isEmpty>
          <Text type="danger">{`Could not build the claim plan: ${claimableBatchesError}`}</Text>
        </StakingIncentivesModalContainer>
      ) : isLoadingClaimableBatches || !plan ? (
        <EmptyModalContent isLoadingClaimableBatches />
      ) : prepared ? (
        <PreparedClaimPanel
          prepared={prepared}
          contracts={stakingContracts}
          isBusy={claimButtonState !== 'idle'}
          canConfirm={canClaim}
          onConfirm={confirmPreparedClaim}
          onBack={discardPreparedClaim}
        />
      ) : (
        <PlanContent
          plan={plan}
          nextStep={nextStep}
          contracts={stakingContracts}
          claimButtonState={claimButtonState}
          canClaim={canClaim}
          handleClaim={() => nextStep && prepareClaimForStep(nextStep)}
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
        ? 'Reading cursors and quoting every unprocessed epoch...'
        : 'Nothing left to claim.'}
    </Text>
  </StakingIncentivesModalContainer>
);

type PlanContentProps = {
  plan: ClaimPlan;
  nextStep: ClaimPlan['steps'][number] | undefined;
  contracts: StakingContract[];
  claimButtonState: ClaimButtonState;
  canClaim: boolean;
  handleClaim: () => void;
};

const PlanContent = ({
  plan,
  nextStep,
  contracts,
  claimButtonState,
  canClaim,
  handleClaim,
}: PlanContentProps) => (
  <Flex vertical gap={16} style={{ width: '100%' }}>
    <PlanSummary plan={plan} />
    <TargetsTable plan={plan} contracts={contracts} />
    {nextStep ? (
      <>
        <NextStep step={nextStep} index={0} total={plan.steps.length} contracts={contracts} />
        <Button
          type="primary"
          size="large"
          loading={claimButtonState !== 'idle'}
          disabled={!canClaim}
          onClick={handleClaim}
        >
          {claimButtonState === 'preparing'
            ? 'Simulating the transaction...'
            : 'Simulate the next transaction'}
        </Button>
      </>
    ) : (
      <Text style={{ fontSize: 16 }} data-testid={plan.isComplete ? 'nothing-to-claim' : undefined}>
        {plan.isComplete
          ? 'Nothing left to claim. No unprocessed epoch pays an incentive or returns an amount.'
          : 'No verified claim is ready. Some epochs could not be quoted.'}
      </Text>
    )}
  </Flex>
);
