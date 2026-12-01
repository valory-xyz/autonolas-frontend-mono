import '@testing-library/jest-dom';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import type { ReactNode } from 'react';

import type { ObservedAvailability } from 'common-util/functions/dispenser-availability';
import type { StakingClaimAvailability } from 'hooks/useStakingClaimAvailability';

import { ClaimStakingIncentives } from './ClaimStakingIncentives';
import { ClaimStakingIncentivesModal } from './ClaimStakingIncentivesModal';

const NOMINEE = '0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';

// @wagmi/core ships untransformed ESM; the real read path is covered in dispenser-availability.spec.
jest.mock('@wagmi/core', () => ({ readContract: jest.fn(), readContracts: jest.fn() }));
let mockAvailability: StakingClaimAvailability = { status: 'available', observed: { seq: 1 } };
const mockUseAvailability = jest.fn();
jest.mock('hooks/useStakingClaimAvailability', () => ({
  ...jest.requireActual('hooks/useStakingClaimAvailability'),
  useStakingClaimAvailability: (args: unknown) => {
    mockUseAvailability(args);
    return { availability: mockAvailability, isFetching: false, recheck: jest.fn() };
  },
}));

type ClaimHookProps = {
  onUnavailable: (availability: Exclude<ObservedAvailability, { status: 'available' }>) => void;
};
const mockClaimIncentivesForBatch = jest.fn();
const mockCancelPreparedClaim = jest.fn();
let mockClaimHookProps: ClaimHookProps | undefined;
jest.mock('hooks/useClaimStakingIncentivesBatch', () => ({
  useClaimStakingIncentivesBatch: (props: ClaimHookProps) => {
    mockClaimHookProps = props;
    return {
      claimIncentivesForBatch: mockClaimIncentivesForBatch,
      cancelPreparedClaim: mockCancelPreparedClaim,
      isPending: false,
      isEstimating: false,
      isCheckingAvailability: false,
    };
  },
}));

jest.mock('hooks/useClaimableNomineeBatches', () => ({
  useClaimableNomineesBatches: () => ({
    nomineesToClaimBatches: [[[100], [[NOMINEE]]]],
    isLoadingClaimableBatches: false,
    clearClaimableBatches: jest.fn(),
  }),
}));

jest.mock('store/index', () => ({
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      govern: {
        stakingContracts: [
          {
            address: NOMINEE,
            chainId: 100,
            metadata: { name: 'Test staking' },
            nextWeight: { percentage: 1, value: 1 },
          },
        ],
      },
    }),
}));

const mockNotifyError = jest.fn();
jest.mock('libs/util-functions/src', () => ({
  formatWeiNumber: ({ value }: { value: number }) => String(value),
  notifyError: (...args: unknown[]) => mockNotifyError(...args),
  notifySuccess: jest.fn(),
}));

let mockIsConnected = true;
jest.mock('wagmi', () => ({ useAccount: () => ({ isConnected: mockIsConnected }) }));

const renderWithClient = (ui: ReactNode, client = new QueryClient()) => ({
  client,
  ...render(<QueryClientProvider client={client}>{ui}</QueryClientProvider>),
});

const claimButton = () => screen.getByRole('button', { name: /Claim Incentives|Checking/ });

describe('<ClaimStakingIncentivesModal /> pause handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockAvailability = { status: 'available', observed: { seq: 1 } };
    mockClaimHookProps = undefined;
  });

  it('normal flow: the claim button is enabled and sends the batch', async () => {
    renderWithClient(<ClaimStakingIncentivesModal onClose={jest.fn()} />);

    expect(claimButton()).toBeEnabled();
    expect(screen.queryByTestId('claim-availability-paused')).not.toBeInTheDocument();
    await userEvent.click(claimButton());
    expect(mockClaimIncentivesForBatch).toHaveBeenCalledWith([[100], [[NOMINEE]]]);
  });

  it('polls availability while the modal is open', () => {
    renderWithClient(<ClaimStakingIncentivesModal onClose={jest.fn()} />);
    expect(mockUseAvailability).toHaveBeenCalledWith({ pollIntervalMs: 15_000 });
  });

  it('active pause: disables the claim and explains why', () => {
    mockAvailability = {
      status: 'paused',
      reason: 'The Dispenser has paused staking incentives.',
      observed: { seq: 1 },
    };
    renderWithClient(<ClaimStakingIncentivesModal onClose={jest.fn()} />);

    expect(claimButton()).toBeDisabled();
    expect(screen.getByTestId('claim-availability-paused')).toHaveTextContent(
      'The Dispenser has paused staking incentives.',
    );
  });

  it('failed read: shows "Unable to verify availability" and disables the claim', () => {
    mockAvailability = {
      status: 'unverified',
      reason: 'the pause state could not be read',
      observed: { seq: 1 },
    };
    renderWithClient(<ClaimStakingIncentivesModal onClose={jest.fn()} />);

    expect(claimButton()).toBeDisabled();
    expect(screen.getByTestId('claim-availability-unverified')).toHaveTextContent(
      'Unable to verify availability',
    );
  });

  it('pause arriving while the modal is open disables the claim', () => {
    const { rerender, client } = renderWithClient(
      <ClaimStakingIncentivesModal onClose={jest.fn()} />,
    );
    expect(claimButton()).toBeEnabled();

    mockAvailability = { status: 'paused', reason: 'Paused mid-flow.', observed: { seq: 1 } };
    rerender(
      <QueryClientProvider client={client}>
        <ClaimStakingIncentivesModal onClose={jest.fn()} />
      </QueryClientProvider>,
    );

    expect(claimButton()).toBeDisabled();
    expect(screen.getByTestId('claim-availability-paused')).toHaveTextContent('Paused mid-flow.');
  });

  it('a pause found by the pre-wallet recheck is shared and reported', () => {
    const { client } = renderWithClient(<ClaimStakingIncentivesModal onClose={jest.fn()} />);
    const latest = {
      status: 'paused',
      reason: 'Found just before the wallet.',
      observed: { seq: 2 },
    } as const;

    act(() => mockClaimHookProps?.onUnavailable(latest));

    expect(
      client.getQueryData(['govern', 'dispenser-availability', 'claimStakingIncentives']),
    ).toBe(latest);
    expect(mockNotifyError).toHaveBeenCalledWith(
      'Batch 1 was not sent: staking incentive claims are paused',
      'Found just before the wallet.',
    );
  });
});

describe('<ClaimStakingIncentivesModal /> closing', () => {
  it('cancels a claim still being prepared when the modal is closed', async () => {
    const onClose = jest.fn();
    renderWithClient(<ClaimStakingIncentivesModal onClose={onClose} />);

    await userEvent.click(screen.getByRole('button', { name: 'Close' }));

    expect(mockCancelPreparedClaim).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(mockCancelPreparedClaim.mock.invocationCallOrder[0]).toBeLessThan(
      onClose.mock.invocationCallOrder[0],
    );
  });

  it('keeps a newer recorded reading when an older pre-wallet result arrives', () => {
    const { client } = renderWithClient(<ClaimStakingIncentivesModal onClose={jest.fn()} />);
    const newer = { status: 'unverified', reason: 'newer', observed: { seq: 9 } } as const;
    client.setQueryData(['govern', 'dispenser-availability', 'claimStakingIncentives'], newer);

    act(() =>
      mockClaimHookProps?.onUnavailable({
        status: 'paused',
        reason: 'older',
        observed: { seq: 3 },
      }),
    );

    expect(
      client.getQueryData(['govern', 'dispenser-availability', 'claimStakingIncentives']),
    ).toBe(newer);
  });
});

describe('<ClaimStakingIncentives /> pause handling', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockIsConnected = true;
  });

  const openButton = () => screen.getByRole('button', { name: 'Claim Staking Incentives' });

  it('enables opening the modal when claims are available', () => {
    mockAvailability = { status: 'available', observed: { seq: 1 } };
    renderWithClient(<ClaimStakingIncentives />);
    expect(openButton()).toBeEnabled();
  });

  it('disables opening the modal while paused and explains why', () => {
    mockAvailability = {
      status: 'paused',
      reason: 'The Treasury is paused.',
      observed: { seq: 1 },
    };
    renderWithClient(<ClaimStakingIncentives />);
    expect(openButton()).toBeDisabled();
    expect(screen.getByTestId('claim-availability-paused')).toHaveTextContent(
      'The Treasury is paused.',
    );
  });

  it('disables opening the modal when availability cannot be verified', () => {
    mockAvailability = { status: 'unverified', reason: 'read failed', observed: { seq: 1 } };
    renderWithClient(<ClaimStakingIncentives />);
    expect(openButton()).toBeDisabled();
    expect(screen.getByText('Unable to verify availability')).toBeInTheDocument();
  });

  it('keeps the button disabled while availability is still being checked', () => {
    mockAvailability = { status: 'checking' };
    renderWithClient(<ClaimStakingIncentives />);
    expect(openButton()).toBeDisabled();
  });
});
