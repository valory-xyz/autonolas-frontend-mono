import { Alert } from 'antd';

import { UNVERIFIED_MESSAGE } from 'common-util/functions/dispenser-availability';
import type { StakingClaimAvailability } from 'hooks/useStakingClaimAvailability';

/** Explains why a staking claim is disabled; renders nothing while it is available. */
export const ClaimAvailabilityAlert = ({
  availability,
}: {
  availability: StakingClaimAvailability;
}) => {
  if (availability.status === 'paused') {
    return (
      <Alert
        type="warning"
        showIcon
        message="Staking incentive claims are paused"
        description={availability.reason}
        data-testid="claim-availability-paused"
      />
    );
  }
  if (availability.status === 'unverified') {
    return (
      <Alert
        type="error"
        showIcon
        message={UNVERIFIED_MESSAGE}
        description={availability.reason}
        data-testid="claim-availability-unverified"
      />
    );
  }
  return null;
};

export const isClaimAvailable = (availability: StakingClaimAvailability) =>
  availability.status === 'available';
