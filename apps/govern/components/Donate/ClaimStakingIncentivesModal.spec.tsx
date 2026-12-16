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
import type { StakingClaimAvailability } from 'hooks/useStakingClaimAvailability';
import { nomineeKey } from 'common-util/functions/nominee-key';
import {
  type ClaimNotice,
  type PreparedClaim,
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

jest.mock('./PendingWalletRecovery', () => ({ PendingWalletRecovery: () => null }));
jest.mock('./UnreadableWalletRecovery', () => ({ UnreadableWalletRecovery: () => null }));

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
const AVAILABLE = { status: 'available', observed: { seq: 1, blockNumber: 100n } } as const;
const mockAvailability: { current: StakingClaimAvailability } = { current: AVAILABLE };
const mockUseAvailability = jest.fn();
jest.mock('hooks/useStakingClaimAvailability', () => ({
  AVAILABILITY_POLL_MS: 15000,
  useStakingClaimAvailability: (args: unknown) => {
    mockUseAvailability(args);
    return {
      availability: mockAvailability.current,
      checkNow: jest.fn(),
      readCachedAvailability: jest.fn(),
    };
  },
}));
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
const CLAIM_BUTTON = /Simulate the next transaction/;

const renderModal = (claimState: Partial<ClaimState> = {}) => {
  const renders: ClaimProps[] = [];
  const prepareClaimForStep = jest.fn();
  const confirmPreparedClaim = jest.fn();
  const discardPreparedClaim = jest.fn();
  jest.mocked(useClaimStakingIncentivesBatch).mockImplementation((props) => {
    renders.push(props);
    return {
      prepareClaimForStep,
      confirmPreparedClaim,
      discardPreparedClaim,
      prepared: null,
      dismissPendingClaim: jest.fn(),
      claimButtonState: 'idle',
      pendingHash: undefined,
      unreadableSnapshot: null,
      canDismissPendingClaim: false,
      ...claimState,
    };
  });
  const onClose = jest.fn();
  const { rerender } = render(<ClaimStakingIncentivesModal onClose={onClose} />);
  const latestProps = () => renders[renders.length - 1];
  const rerenderModal = () => rerender(<ClaimStakingIncentivesModal onClose={onClose} />);
  return {
    latestProps,
    prepareClaimForStep,
    confirmPreparedClaim,
    discardPreparedClaim,
    onClose,
    rerenderModal,
  };
};

beforeEach(() => {
  jest.clearAllMocks();
  mockPlan.current = planOf([history({ target: T1 })]);
  mockLoadError.current = null;
  mockAvailability.current = AVAILABLE;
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

  it('names a known staking contract from its bytes32 nominee account', () => {
    // Plan targets and stored staking contract addresses are both bytes32 nominee accounts.
    mockPlan.current = planOf([history({ target: T1 }), history({ target: T2 })]);
    renderModal();

    expect(screen.getAllByText('Pool One').length).toBeGreaterThan(0);
    // A target with no stored contract falls back to its shortened address.
    expect(screen.getAllByText('0x2222…2222').length).toBeGreaterThan(0);
    expect(screen.queryByText('0x1111…1111')).toBeNull();
  });

  it('shows the next transaction as a cursor advance and explains why it is needed', () => {
    renderModal();

    expect(screen.getByText('Next: transaction 1 of 3')).toBeInTheDocument();
    expect(screen.getByText('Cursor advance only')).toBeInTheDocument();
    expect(
      screen.getByText(/Epochs 40–41 have no effect but must be processed to reach epoch 42/),
    ).toBeInTheDocument();
  });

  it('prepares the first step of the plan, without sending it', () => {
    const { prepareClaimForStep, confirmPreparedClaim } = renderModal();
    act(() => screen.getByRole('button', { name: CLAIM_BUTTON }).click());
    expect(prepareClaimForStep).toHaveBeenCalledWith(mockPlan.current?.steps[0]);
    expect(confirmPreparedClaim).not.toHaveBeenCalled();
  });

  it('polls availability while the modal is open', () => {
    renderModal();
    expect(mockUseAvailability).toHaveBeenCalledWith({ pollIntervalMs: 15000 });
  });

  it('explains an active pause and disables simulation', () => {
    mockAvailability.current = {
      status: 'paused',
      reason: 'The Dispenser has paused staking incentives.',
      observed: { seq: 1, blockNumber: 100n },
    };
    renderModal();
    expect(screen.getByTestId('claim-availability-paused')).toHaveTextContent(
      'The Dispenser has paused staking incentives.',
    );
    expect(screen.getByRole('button', { name: CLAIM_BUTTON })).toBeDisabled();
  });

  it('disables simulation when a pause arrives while the modal is open', () => {
    const { rerenderModal } = renderModal();
    expect(screen.getByRole('button', { name: CLAIM_BUTTON })).toBeEnabled();

    mockAvailability.current = {
      status: 'paused',
      reason: 'Paused mid-flow.',
      observed: { seq: 2, blockNumber: 101n },
    };
    rerenderModal();

    expect(screen.getByRole('button', { name: CLAIM_BUTTON })).toBeDisabled();
    expect(screen.getByTestId('claim-availability-paused')).toHaveTextContent('Paused mid-flow.');
  });

  it('explains an unverified pause read and disables simulation', () => {
    mockAvailability.current = {
      status: 'unverified',
      reason: 'The pause state could not be read.',
      observed: { seq: 1 },
    };
    renderModal();
    expect(screen.getByText('Unable to verify availability')).toBeInTheDocument();
    expect(screen.getByText('The pause state could not be read.')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: CLAIM_BUTTON })).toBeDisabled();
  });

  it('includes withheld credit in the returns it previews', () => {
    mockPlan.current = buildClaimPlan({
      histories: [history({ target: T1 })],
      maxNumClaimingEpochs: 1,
      maxNumStakingTargets: 10,
      withheldByChain: { 100: BigInt(2) * E },
    });
    renderModal();
    expect(screen.getByText(/incl\. 2 OLAS of withheld credit/)).toBeInTheDocument();
  });

  it('labels an unverified plan', () => {
    mockPlan.current = planOf([
      history({ target: T1, bound: 45, incompleteReason: 'Quoted 3 of 5 epochs.' }),
    ]);
    renderModal();
    expect(screen.getByTestId('plan-unverified')).toBeInTheDocument();
    expect(screen.getAllByText('Unverified').length).toBeGreaterThan(0);
    expect(screen.queryByTestId('nothing-to-claim')).toBeNull();
    expect(
      screen.getByText('No verified claim is ready. Some epochs could not be quoted.'),
    ).toBeInTheDocument();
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

describe('<ClaimStakingIncentivesModal /> prepared claim', () => {
  const summary = {
    batch: [[100], [[T1]]] as [number[], Hex[][]],
    numClaimedEpochs: 1,
    entries: [
      {
        target: T1,
        chainId: 100,
        fromEpoch: 42,
        toEpoch: 43,
        incentive: BigInt(5) * E,
        returnAmount: E,
      },
    ],
    withheldReturns: [{ chainId: 100, amount: E }],
    value: BigInt(3) * BigInt(10) ** BigInt(15),
    gas: BigInt(210_000),
    maxGasCost: BigInt(4) * BigInt(10) ** BigInt(15),
  };
  const preparedClaim = (differences: PreparedClaim['differences'] = []): PreparedClaim => ({
    step: mockPlan.current?.steps[2] as PreparedClaim['step'],
    summary,
    differences,
    reviewedAgainst: differences.length ? 'previous-preparation' : 'plan',
  });

  it('shows the prepared ETH, gas and returns before the wallet opens', () => {
    renderModal({ prepared: preparedClaim() });
    expect(screen.getByTestId('prepared-claim')).toBeInTheDocument();
    expect(screen.getByText('0.003 ETH')).toBeInTheDocument();
    expect(screen.getByText('210000 gas, up to 0.004 ETH')).toBeInTheDocument();
    expect(
      screen.getByText(/2 OLAS \(incl\. withheld credit: 1 OLAS on chain 100\)/),
    ).toBeInTheDocument();
    expect(screen.queryByTestId('prepared-differences')).toBeNull();
  });

  it('confirms or goes back on request', () => {
    const { confirmPreparedClaim, discardPreparedClaim } = renderModal({
      prepared: preparedClaim(),
    });
    act(() => screen.getByRole('button', { name: 'Confirm and open wallet' }).click());
    expect(confirmPreparedClaim).toHaveBeenCalledTimes(1);
    act(() => screen.getByRole('button', { name: 'Back to the plan' }).click());
    expect(discardPreparedClaim).toHaveBeenCalledTimes(1);
  });

  it('names every change and asks for a renewed confirmation', () => {
    renderModal({
      prepared: preparedClaim([
        { kind: 'epochs', key: nomineeKey(100, T1), before: [41, 42], after: [42, 43] },
        { kind: 'value', before: BigInt(1), after: BigInt(2) },
      ]),
    });
    expect(screen.getByTestId('prepared-differences')).toHaveTextContent(
      'This transaction changed since you confirmed it',
    );
    expect(screen.getByText('Pool One (chain 100): epoch 41 → epoch 42.')).toBeInTheDocument();
    expect(
      screen.getByText(/ETH attached: 0\.000000000000000001 ETH → 0\.000000000000000002 ETH\./),
    ).toBeInTheDocument();
    expect(
      screen.getByRole('button', { name: 'Confirm the changed transaction' }),
    ).toBeInTheDocument();
  });

  it('says when the fee could not be estimated', () => {
    renderModal({ prepared: { ...preparedClaim(), summary: { ...summary, maxGasCost: null } } });
    expect(screen.getByText('210000 gas (fee could not be estimated)')).toBeInTheDocument();
  });

  it('drops the prepared claim when the modal closes', () => {
    const { discardPreparedClaim, onClose } = renderModal({ prepared: preparedClaim() });
    act(() => screen.getByRole('button', { name: 'Close' }).click());
    expect(discardPreparedClaim).toHaveBeenCalledTimes(1);
    expect(onClose).toHaveBeenCalledTimes(1);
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
      { kind: 'unavailable', reason: 'Found just before the wallet.' },
      notifyWarning,
      ['Claim held', 'Found just before the wallet.'],
    ],
    [
      { kind: 'confirmation-required' },
      notifyWarning,
      [
        'The transaction changed before the wallet opened',
        'Nothing was sent. Review the changes and confirm again.',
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

  it('warns about a pending hash and offers to clear only an unanswered wallet request', () => {
    const dismissPendingClaim = jest.fn();
    renderModal({ pendingHash: HASH });
    expect(screen.getByText(`pending: ${HASH}`)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear unanswered request' })).toBeNull();

    renderModal({ canDismissPendingClaim: true, dismissPendingClaim });
    act(() => screen.getByRole('button', { name: 'Clear unanswered request' }).click());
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
