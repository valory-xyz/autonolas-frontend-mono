import '@testing-library/jest-dom';
import { render, screen } from '@testing-library/react';
import { Allocation } from 'types';

import { useAppSelector } from 'store/index';

import { MyVotingWeight } from './MyVotingWeight';

jest.mock('wagmi', () => ({
  useAccount: jest.fn().mockReturnValue({ address: '0x1234', isConnected: true }),
  useReadContract: jest.fn().mockReturnValue({
    data: undefined,
    isFetching: false,
    refetch: jest.fn(),
  }),
  useReadContracts: jest.fn().mockReturnValue({
    data: undefined,
    isFetching: false,
    refetch: jest.fn(),
  }),
}));
jest.mock('hooks/index', () => ({ useVotingPower: jest.fn().mockReturnValue({ data: '75.05' }) }));
jest.mock('store/index', () => ({
  useAppSelector: jest.fn().mockReturnValue({
    userVotes: {},
    stakingContracts: [],
  }),
}));
jest.mock('components/Login', () => ({ LoginV2: 'Login' }));
jest.mock('../EditVotes', () => ({ EditVotes: () => <div data-testid="edit-votes" /> }));
jest.mock('../../Donate/hooks', () => ({
  useThresholdData: jest.fn().mockReturnValue({ nextEpochEndTime: null }),
}));
jest.mock('./Votes', () => ({ Votes: 'Votes' }));

const allocationsMock: Allocation[] = [];

const MyVotingWeightExample = () => {
  return (
    <MyVotingWeight
      isUpdating={false}
      setIsUpdating={() => {}}
      allocations={allocationsMock}
      setAllocations={() => {}}
    />
  );
};

describe('<MyVotingWeight/>', () => {
  it('should display title and description', () => {
    render(<MyVotingWeightExample />);

    expect(screen.getByText(/My voting weight/)).toBeInTheDocument();
    expect(
      screen.getByText(
        'Allocate your voting power to direct OLAS emissions to different staking contracts.',
      ),
    ).toBeInTheDocument();
  });

  it('should display no staking contracts to vote message', () => {
    render(<MyVotingWeightExample />);

    expect(
      screen.getByText(/You haven't added any staking contracts to vote on yet./),
    ).toBeInTheDocument();
  });

  it('keeps the editor visible when the final allocation is removed from existing votes', () => {
    jest.mocked(useAppSelector).mockReturnValue({
      isUserVotesLoading: false,
      userVotes: { '0x1234': {} },
    });
    render(
      <MyVotingWeight
        isUpdating
        allocations={[]}
        setAllocations={() => {}}
        setIsUpdating={() => {}}
      />,
    );
    expect(screen.getByTestId('edit-votes')).toBeInTheDocument();
  });
});
