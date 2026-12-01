import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';
import type { Hex } from 'viem';

import { notifyError, notifySuccess, notifyWarning } from 'libs/util-functions/src';
import {
  buildClaimPlan,
  type ClaimPlan,
  type EpochEffect,
  type TargetHistory,
} from 'common-util/functions/historical-claim-plan';
import {
  type ClaimNotice,
  useClaimStakingIncentivesBatch,
} from 'hooks/useClaimStakingIncentivesBatch';

import { describeTargetPlan, formatEpochs } from './ClaimPlanPreview';
import { ClaimStakingIncentivesModal } from './ClaimStakingIncentivesModal';

jest.mock('libs/util-functions/src', () => ({
  formatWeiNumber: ({ value }: { value: string }) => String(Number(value)),
  notifyError: jest.fn(),
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
}));
jest.mock('store/index', () => ({
  useAppSelector: (selector: (state: unknown) => unknown) =>
    selector({
      govern: {
        stakingContracts: [
          { address: `0x${'0'.repeat(24)}${'1'.repeat(40)}`, metadata: { name: 'Pool One' } },
        ],
      },
    }),
}));

const T1 = `0x${'0'.repeat(24)}${'1'.repeat(40)}` as Hex;
const T2 = `0x${'0'.repeat(24)}${'2'.repeat(40)}` as Hex;
const E = BigInt(10) ** BigInt(18);
const effects = (from: number, values: number[]): EpochEffect[] =>
  values.map((v, i) => ({
    epoch: from + i,
    incentive: BigInt(v) * E,
    returnAmount: BigInt(0),
    zeroWeight: false,
  }));
const history = (overrides: Partial<TargetHistory> & Pick<TargetHistory, 'target'>) => ({
  chainId: 100,
  cursor: 40,
  bound: 43,
  removedEpoch: 0,
  epochs: effects(40, [0, 0, 5]),
  ...overrides,
});
const planOf = (histories: TargetHistory[]) =>
  buildClaimPlan({ histories, maxNumClaimingEpochs: 1, maxNumStakingTargets: 10 });

const mockPlan: { current: ClaimPlan | null } = { current: null };
const mockLoadError: { current: string | null } = { current: null };
jest.mock('hooks/useClaimableNomineeBatches', () => ({
  useClaimableNomineesBatches: () => ({
    plan: mockPlan.current,
    nomineesToClaimBatches: mockPlan.current?.steps ?? [],
    claimableBatchesError: mockLoadError.current,
    getClaimedThrough: jest.fn(),
    isLoadingClaimableBatches: false,
    clearClaimableBatches: jest.fn(),
    refetchClaimableBatches: jest.fn(),
  }),
}));
jest.mock('hooks/useClaimStakingIncentivesBatch', () => ({
  stillPendingMessage: (hash: string) => `pending: ${hash}`,
  useClaimStakingIncentivesBatch: jest.fn(),
}));

type ClaimProps = Parameters<typeof useClaimStakingIncentivesBatch>[0];
type ClaimState = ReturnType<typeof useClaimStakingIncentivesBatch>;
const HASH = '0xabc';
const CLAIM_BUTTON = /Simulate and claim next transaction/;

const renderModal = (claimState: Partial<ClaimState> = {}) => {
  const renders: ClaimProps[] = [];
  const claimIncentivesForBatch = jest.fn();
  jest.mocked(useClaimStakingIncentivesBatch).mockImplementation((props) => {
    renders.push(props);
    return {
      claimIncentivesForBatch,
      dismissPendingClaim: jest.fn(),
      claimButtonState: 'idle',
      pendingHash: undefined,
      canDismissPendingClaim: false,
      ...claimState,
    };
  });
  render(<ClaimStakingIncentivesModal onClose={jest.fn()} />);
  const latestProps = () => renders[renders.length - 1];
  return { latestProps, claimIncentivesForBatch };
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPlan.current = planOf([history({ target: T1 })]);
  mockLoadError.current = null;
  jest.spyOn(console, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('<ClaimStakingIncentivesModal /> plan preview', () => {
  it('previews incentives, returns, required transactions and fees', () => {
    renderModal();

    expect(screen.getByText('Expected staking incentives')).toBeInTheDocument();
    expect(screen.getAllByText('5 OLAS').length).toBeGreaterThan(0);
    expect(
      screen.getByText(/^3 \(each processes up to 1 epoch per staking contract/),
    ).toBeInTheDocument();
    expect(screen.getByText(/Gas only/)).toBeInTheDocument();
  });

  it('shows the next transaction as a cursor advance and explains why it is needed', () => {
    renderModal();

    expect(screen.getByText('Next: transaction 1 of 3')).toBeInTheDocument();
    expect(screen.getByText('Cursor advance only')).toBeInTheDocument();
    expect(
      screen.getByText(/Epochs 40–41 have no effect but must be processed to reach epoch 42/),
    ).toBeInTheDocument();
  });

  it('sends the first step of the plan', () => {
    const { claimIncentivesForBatch } = renderModal();
    act(() => screen.getByRole('button', { name: CLAIM_BUTTON }).click());
    expect(claimIncentivesForBatch).toHaveBeenCalledWith(mockPlan.current?.steps[0]);
  });

  it('labels an unverified plan', () => {
    mockPlan.current = planOf([
      history({ target: T1, bound: 45, incompleteReason: 'Quoted 3 of 5 epochs.' }),
    ]);
    renderModal();
    expect(screen.getByTestId('plan-unverified')).toBeInTheDocument();
    expect(screen.getAllByText('Unverified').length).toBeGreaterThan(0);
  });

  it('says nothing is left when no epoch has an effect, without a claim button', () => {
    mockPlan.current = planOf([history({ target: T2, epochs: effects(40, [0, 0, 0]) })]);
    renderModal();
    expect(screen.getByTestId('nothing-to-claim')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: CLAIM_BUTTON })).toBeNull();
  });

  it('shows a failed load as an error, not as nothing to claim', () => {
    mockLoadError.current = 'RPC down';
    renderModal();
    expect(screen.getByText('Could not build the claim plan: RPC down')).toBeInTheDocument();
    expect(screen.queryByTestId('nothing-to-claim')).toBeNull();
    expect(screen.queryByRole('button', { name: CLAIM_BUTTON })).toBeNull();
  });
});

describe('<ClaimStakingIncentivesModal /> notices and pending claims', () => {
  it.each<[ClaimNotice, typeof notifyError, string[]]>([
    [
      { kind: 'reverted-after-simulation' },
      notifyError,
      ['Claim transaction 1 failed on-chain', 'Claim again to sign a new transaction.'],
    ],
    [
      { kind: 'other', message: 'Paused()' },
      notifyError,
      ['Failed to claim staking incentives (transaction 1)', 'Paused()'],
    ],
    [{ kind: 'wallet-rejected' }, notifyWarning, ['Claim cancelled in your wallet']],
    [
      { kind: 'quote-changed' },
      notifyWarning,
      [
        'The simulation did not match the preview',
        'Nothing was sent. The plan has been recalculated; review it and claim again.',
      ],
    ],
    [
      { kind: 'nothing-to-claim' },
      notifyWarning,
      ['These incentives were already claimed. Nothing is left to claim.'],
    ],
    [
      { kind: 'claims-changed' },
      notifyWarning,
      [
        'Claims changed while preparing the transaction',
        'The list has been refreshed. Review it and claim again.',
      ],
    ],
    [
      { kind: 'still-pending', hash: HASH, timedOut: true },
      notifyWarning,
      ['Claim not confirmed yet', `pending: ${HASH}`],
    ],
    [
      { kind: 'already-in-flight', message: 'in flight' },
      notifyWarning,
      ['A claim is already in progress', 'in flight'],
    ],
    [
      { kind: 'refresh-failed', message: 'rate limited' },
      notifyWarning,
      ['Could not refresh the claim list', 'rate limited'],
    ],
  ])('shows the %o notice with its own message', (notice, notifier, expectedArgs) => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { latestProps } = renderModal();
    act(() => latestProps().onNotice(notice));
    expect(notifier).toHaveBeenCalledWith(...expectedArgs);
  });

  it('numbers the next transaction after the ones confirmed in this modal', () => {
    const { latestProps } = renderModal();
    act(() => latestProps().onSuccess());
    expect(notifySuccess).toHaveBeenCalledWith(
      'Claim transaction 1 confirmed',
      'Recalculating the plan from the new cursors.',
    );
    act(() => latestProps().onNotice({ kind: 'reverted-after-simulation' }));
    expect(notifyError).toHaveBeenCalledWith(
      'Claim transaction 2 failed on-chain',
      'Claim again to sign a new transaction.',
    );
  });

  it('warns about a claim still being awaited, and lets an unconfirmed one be dismissed', () => {
    const dismissPendingClaim = jest.fn();
    renderModal({ pendingHash: HASH, canDismissPendingClaim: true, dismissPendingClaim });
    expect(screen.getByText(`pending: ${HASH}`)).toBeInTheDocument();
    act(() => screen.getByRole('button', { name: 'Dismiss' }).click());
    expect(dismissPendingClaim).toHaveBeenCalledTimes(1);
  });

  it('says the transaction is being simulated while it is', () => {
    renderModal({ claimButtonState: 'preparing' });
    expect(screen.getByRole('button', { name: /Simulating the transaction/ })).toHaveClass(
      'ant-btn-loading',
    );
  });

  it('keeps the claim button loading while a sent claim is awaited', () => {
    renderModal({ claimButtonState: 'pending' });
    expect(screen.getByRole('button', { name: CLAIM_BUTTON })).toHaveClass('ant-btn-loading');
  });

  it('reports a late receipt by its hash', () => {
    const { latestProps } = renderModal();
    act(() => latestProps().onLateReceipt({ hash: HASH, claimed: false }));
    expect(notifyError).toHaveBeenCalledWith(
      `Claim transaction ${HASH} failed on-chain`,
      'Claim again to sign a new transaction.',
    );
  });
});

describe('describeTargetPlan', () => {
  it('explains the cursor advances needed to reach later value', () => {
    const [target] = planOf([history({ target: T1 })]).targets;
    expect(describeTargetPlan(target, 1)).toBe(
      'Cursor at epoch 40. Epochs 40–41 have no effect but must be processed to reach epoch 42. 3 transactions of up to 1 epoch.',
    );
  });

  it('names the removal bound of a removed nominee', () => {
    const [target] = planOf([
      history({ target: T1, cursor: 38, bound: 40, removedEpoch: 40, epochs: effects(38, [0, 4]) }),
    ]).targets;
    expect(describeTargetPlan(target, 1)).toContain(
      'Removed in epoch 40; claimable up to epoch 39.',
    );
  });

  it('explains why a wholly zero-effect range is skipped', () => {
    const [target] = planOf([history({ target: T1, epochs: effects(40, [0, 0, 0]) })]).targets;
    expect(describeTargetPlan(target, 1)).toBe(
      'Skipped: epochs 40–42 pay nothing and return nothing.',
    );
  });

  it('formats epoch lists as ranges', () => {
    expect(formatEpochs([40, 41, 43, 45, 46, 47])).toBe('40–41, 43, 45–47');
  });
});
