import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';

import type { StakingClaimAvailability } from 'hooks/useStakingClaimAvailability';

import { ClaimStakingIncentives } from './ClaimStakingIncentives';

let mockAvailability: StakingClaimAvailability = {
  status: 'available',
  observed: { seq: 1, blockNumber: 100n },
};
jest.mock('hooks/useStakingClaimAvailability', () => ({
  useStakingClaimAvailability: () => ({ availability: mockAvailability }),
}));
jest.mock('wagmi', () => ({ useAccount: () => ({ isConnected: true }) }));
jest.mock('./ClaimStakingIncentivesModal', () => ({ ClaimStakingIncentivesModal: () => null }));

const openButton = () => screen.getByRole('button', { name: 'Claim Staking Incentives' });

describe('<ClaimStakingIncentives /> pause handling', () => {
  it('enables opening the modal when claims are available', () => {
    mockAvailability = { status: 'available', observed: { seq: 1, blockNumber: 100n } };
    render(<ClaimStakingIncentives />);
    expect(openButton()).toBeEnabled();
  });

  it('disables opening the modal while paused and explains why', () => {
    mockAvailability = {
      status: 'paused',
      reason: 'The Treasury is paused.',
      observed: { seq: 1, blockNumber: 100n },
    };
    render(<ClaimStakingIncentives />);
    expect(openButton()).toBeDisabled();
    expect(screen.getByTestId('claim-availability-paused')).toHaveTextContent(
      'The Treasury is paused.',
    );
  });

  it('disables opening the modal when availability cannot be verified', () => {
    mockAvailability = { status: 'unverified', reason: 'read failed', observed: { seq: 1 } };
    render(<ClaimStakingIncentives />);
    expect(openButton()).toBeDisabled();
    expect(screen.getByText('Unable to verify availability')).toBeInTheDocument();
  });

  it('keeps the button disabled while availability is still being checked', () => {
    mockAvailability = { status: 'checking' };
    render(<ClaimStakingIncentives />);
    expect(openButton()).toBeDisabled();
  });
});
