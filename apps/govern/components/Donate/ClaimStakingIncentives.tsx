import { useState } from 'react';
import { Button, Flex } from 'antd';
import { useAccount } from 'wagmi';

import { useStakingClaimAvailability } from 'hooks/useStakingClaimAvailability';

import { ClaimAvailabilityAlert, isClaimAvailable } from './ClaimAvailabilityAlert';
import { ClaimStakingIncentivesModal } from './ClaimStakingIncentivesModal';

export const ClaimStakingIncentives = () => {
  const { isConnected: isAccountConnected } = useAccount();

  const [showModal, setShowModal] = useState(false);
  const { availability } = useStakingClaimAvailability({ enabled: isAccountConnected });

  const handleShowModal = () => setShowModal((state) => !state);

  return (
    <Flex gap={8} vertical style={{ marginTop: 16 }}>
      <Button
        onClick={handleShowModal}
        // An open modal stays reachable so it can show why its claim is disabled.
        disabled={!isAccountConnected || (!showModal && !isClaimAvailable(availability))}
        type="primary"
        size="large"
        style={{ width: 'fit-content' }}
      >
        {showModal ? 'Claiming...' : 'Claim Staking Incentives'}
      </Button>
      {isAccountConnected && !showModal && <ClaimAvailabilityAlert availability={availability} />}
      {showModal && <ClaimStakingIncentivesModal onClose={handleShowModal} />}
    </Flex>
  );
};
