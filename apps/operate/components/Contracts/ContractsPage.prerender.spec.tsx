import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';
import { STAKING_CONTRACT_DETAILS, sanitizeAvailableOn } from 'common-util/constants/contracts';
import { StakingContract } from 'types';

import { ContractsPage } from './index';

const mockUseStakingContractsList = jest.fn();

jest.mock('./hooks', () => ({
  useStakingContractsList: () => mockUseStakingContractsList(),
}));

jest.mock('components/RunAgentButton', () => ({
  RunAgentButton: ({ availableOn }: { availableOn: string }) => <button>{availableOn}</button>,
}));

const SNAPSHOT: StakingContract[] = [
  {
    key: '0x0000000000000000000000007248d855a3d4d17c32eb0d996a528f7520d2f4a3',
    address: '0x7248d855a3d4d17c32eb0d996a528f7520d2f4a3',
    chainId: 100,
    metadata: { name: 'Prerendered Contract', description: 'From the ISR snapshot.' },
    availableSlots: 5,
    maxSlots: 10,
    apy: 100,
    stakeRequired: '10000',
    availableOn: ['pearl'],
    availableRewards: '15170',
    epoch: 129,
    timeRemaining: '0D 4H 22M',
    epochEndsAt: '2026-09-07T18:42:00.000Z',
  },
];

describe('ContractsPage pre-rendered snapshot', () => {
  beforeEach(() => {
    // Nothing resolved yet: what the server render and the first client render both see.
    mockUseStakingContractsList.mockReturnValue({ contracts: [], isLoading: true });
  });

  // Guards the Phase 2 contract: this table must ship real rows in the server HTML.
  it('renders snapshot rows before the client hook resolves', () => {
    render(<ContractsPage initialContracts={SNAPSHOT} />);

    expect(screen.getByText('Prerendered Contract')).toBeInTheDocument();
    expect(screen.queryByText('No data')).not.toBeInTheDocument();
  });

  // A cached countdown is wrong by the time most readers see it; the absolute time is not.
  it('publishes an absolute epoch end alongside the relative countdown', () => {
    render(<ContractsPage initialContracts={SNAPSHOT} />);

    expect(screen.getByText('0D 4H 22M')).toBeInTheDocument();
    expect(screen.getByText(/Epoch 129 ends 7 Sep 2026, 18:42 UTC/)).toBeInTheDocument();
  });

  it('states the scope and when the snapshot was taken', () => {
    render(
      <ContractsPage initialContracts={SNAPSHOT} snapshotGeneratedAt="2026-09-07T18:00:00.000Z" />,
    );

    expect(screen.getByText(/1 Olas staking contract is listed below/)).toBeInTheDocument();
    expect(screen.getByText(/snapshot taken 7 Sep 2026, 18:00 UTC/)).toBeInTheDocument();
  });

  // The hidden summary must describe the rows actually served, not the full set: only the
  // selected tab is rendered, so counting everything would claim contracts the HTML lacks.
  it('counts only the rows it actually renders, and accounts for the rest', () => {
    const notAvailable: StakingContract = {
      ...SNAPSHOT[0],
      key: '0x0000000000000000000000009999999999999999999999999999999999999999',
      address: '0x9999999999999999999999999999999999999999',
      metadata: { name: 'Not Available Contract', description: 'No platform yet.' },
      availableOn: null,
    };

    render(<ContractsPage initialContracts={[...SNAPSHOT, notAvailable]} />);

    // The Live tab is selected, so only the one live contract is in the DOM.
    expect(screen.getByText('Prerendered Contract')).toBeInTheDocument();
    expect(screen.queryByText('Not Available Contract')).not.toBeInTheDocument();

    expect(screen.getByText(/1 Olas staking contract is listed below/)).toBeInTheDocument();
    expect(
      screen.getByText(/A further 1 registered contract is not yet available on any platform/),
    ).toBeInTheDocument();
  });

  it('never renders the bare "No data" empty state', () => {
    render(<ContractsPage initialContracts={[]} />);

    expect(screen.queryByText('No data')).not.toBeInTheDocument();
    expect(screen.getByText(/each contract in this table lists/i)).toBeInTheDocument();
  });
});

describe('ContractsPage snapshot fallback once the client settles', () => {
  const settle = (live: StakingContract[]) => {
    mockUseStakingContractsList.mockReturnValue({ contracts: [], isLoading: true });
    const view = render(<ContractsPage initialContracts={SNAPSHOT} />);
    mockUseStakingContractsList.mockReturnValue({ contracts: live, isLoading: false });
    view.rerender(<ContractsPage initialContracts={SNAPSHOT} />);
  };

  // A failing live read (e.g. a chain missing from the wagmi config) settles with no rows; the
  // snapshot must stay rather than blanking the table.
  it('keeps the snapshot when the live list settles empty', () => {
    settle([]);

    expect(screen.getByText('Prerendered Contract')).toBeInTheDocument();
  });

  it('swaps to the live list when it has rows', () => {
    settle([{ ...SNAPSHOT[0], metadata: { name: 'Live Contract', description: 'From chain.' } }]);

    expect(screen.getByText('Live Contract')).toBeInTheDocument();
    expect(screen.queryByText('Prerendered Contract')).not.toBeInTheDocument();
  });
});

// Rows built the way both fetchers build them: `availableOn` comes from STAKING_CONTRACT_DETAILS.
describe('ContractsPage retired and current Pearl contracts', () => {
  const row = (name: string, address: string, chainId: number): StakingContract => {
    const key = `0x000000000000000000000000${address.slice(2).toLowerCase()}` as const;
    return {
      ...SNAPSHOT[0],
      key,
      address: address.toLowerCase() as StakingContract['address'],
      chainId,
      metadata: { name, description: '' },
      availableOn: sanitizeAvailableOn(STAKING_CONTRACT_DETAILS[key]?.availableOn),
    };
  };

  const retired = row('Omenstrat I', '0x1E215da0541B4a77a66e21F17413A877B84Ab129', 100);
  const replacement = row('Omenstrat VIII', '0x9C254A169D71cFF6766D9702425Ec467B62B95EC', 100);
  const lst = row('LST', '0x22fa631064a99c43196ec5f8324b73211ced98f9', 100);

  beforeEach(() => {
    mockUseStakingContractsList.mockReturnValue({ contracts: [], isLoading: true });
  });

  it('lists the replacement as Live with a Pearl button, not the retired one', () => {
    render(<ContractsPage initialContracts={[retired, lst, replacement]} />);

    expect(screen.getByText('Omenstrat VIII')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: 'pearl' })).toBeInTheDocument();
    expect(screen.queryByText('Omenstrat I')).not.toBeInTheDocument();
    expect(screen.queryByText('LST')).not.toBeInTheDocument();
  });

  it('lists the retired contracts, including LST, under Not available', () => {
    render(<ContractsPage initialContracts={[retired, lst, replacement]} />);

    fireEvent.click(screen.getByText('Not available'));

    expect(screen.getByText('Omenstrat I')).toBeInTheDocument();
    expect(screen.getByText('LST')).toBeInTheDocument();
    const buttons = screen.getAllByRole('button', { name: 'Not available yet' });
    expect(buttons).toHaveLength(2);
    buttons.forEach((b) => expect(b).toBeDisabled());
    expect(screen.queryByText('Omenstrat VIII')).not.toBeInTheDocument();
  });
});
