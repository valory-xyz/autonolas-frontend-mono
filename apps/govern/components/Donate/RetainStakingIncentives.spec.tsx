import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';

import { notifySuccess, notifyWarning } from 'libs/util-functions/src';
import type { useRetain } from 'hooks/useRetain';

import {
  RetainModal,
  RetainStakingIncentives,
  notifyRetainNotice,
} from './RetainStakingIncentives';

jest.mock('libs/util-functions/src', () => ({
  formatWeiNumber: ({ value }: { value: string }) => String(Number(value)),
  notifyError: jest.fn(),
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
}));

// @wagmi/core ships untransformed ESM; the retain reads are covered in retain.spec.
jest.mock('@wagmi/core', () => ({
  readContracts: jest.fn(),
  readContract: jest.fn(),
  simulateContract: jest.fn(),
}));
jest.mock('wagmi', () => ({ useAccount: () => ({ isConnected: true }) }));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));

jest.mock('./PendingWalletRecovery', () => ({ PendingWalletRecovery: () => null }));
jest.mock('./UnreadableWalletRecovery', () => ({ UnreadableWalletRecovery: () => null }));

const E = BigInt(10) ** BigInt(18);
type RetainHook = ReturnType<typeof useRetain>;
const mockHook: { current: Partial<RetainHook> } = { current: {} };
const mockRetain = jest.fn();
const mockUseRetain = jest.fn();
jest.mock('hooks/useRetain', () => ({
  useRetain: (args: unknown) => {
    mockUseRetain(args);
    return {
      availability: { status: 'available' },
      preview: {
        fromEpoch: 50,
        toEpoch: 53,
        epochsPerTransaction: 1,
        transactions: [
          { fromEpoch: 50, toEpoch: 51, expectedReturn: BigInt(25) * E },
          { fromEpoch: 51, toEpoch: 52, expectedReturn: BigInt(25) * E },
          { fromEpoch: 52, toEpoch: 53, expectedReturn: BigInt(25) * E },
        ],
        totalReturn: BigInt(75) * E,
        isComplete: true,
      },
      state: null,
      retain: mockRetain,
      cancelPreparation: jest.fn(),
      refresh: jest.fn(),
      pendingHash: undefined,
      canDismissPendingRetain: false,
      dismissPendingRetain: jest.fn(),
      buttonState: 'idle',
      revision: null,
      ...mockHook.current,
    };
  },
}));

const RETAIN_BUTTON = /Simulate and retain/;

beforeEach(() => {
  jest.clearAllMocks();
  mockHook.current = {};
});

describe('<RetainModal />', () => {
  it('shows the eligible range, the per-transaction limit and the expected return', () => {
    render(<RetainModal onClose={jest.fn()} />);
    expect(screen.getByText('epochs 50–52')).toBeInTheDocument();
    expect(screen.getByText(/Up to 1 epoch \(maxNumClaimingEpochs/)).toBeInTheDocument();
    expect(screen.getByText('epoch 50: returns 25 OLAS')).toBeInTheDocument();
    expect(screen.getByText('75 OLAS over 3 transactions')).toBeInTheDocument();
    expect(mockUseRetain).toHaveBeenCalledWith(expect.objectContaining({ poll: true }));
  });

  it('retains when available', () => {
    render(<RetainModal onClose={jest.fn()} />);
    act(() => screen.getByRole('button', { name: RETAIN_BUTTON }).click());
    expect(mockRetain).toHaveBeenCalledTimes(1);
  });

  it('shows "Unable to verify availability" and disables retain when the read failed', () => {
    mockHook.current = {
      availability: { status: 'unverified', reason: 'the state could not be read' },
    };
    render(<RetainModal onClose={jest.fn()} />);
    expect(screen.getByTestId('retain-unverified')).toHaveTextContent(
      'Unable to verify availability',
    );
    expect(screen.getByRole('button', { name: RETAIN_BUTTON })).toBeDisabled();
  });

  it('explains why retain is unavailable and disables it', () => {
    mockHook.current = {
      availability: { status: 'unavailable', reason: 'Protocol activation pending' },
    };
    render(<RetainModal onClose={jest.fn()} />);
    expect(screen.getByTestId('retain-unavailable')).toHaveTextContent(
      'Protocol activation pending',
    );
    expect(screen.getByRole('button', { name: RETAIN_BUTTON })).toBeDisabled();
  });

  it('shows what changed when the recheck before dispatch revised the preview', () => {
    mockHook.current = {
      revision: {
        before: { fromEpoch: 50, toEpoch: 51, expectedReturn: BigInt(25) * E },
        after: { fromEpoch: 51, toEpoch: 52, expectedReturn: BigInt(10) * E },
      },
    };
    render(<RetainModal onClose={jest.fn()} />);
    expect(screen.getByTestId('retain-revision')).toHaveTextContent(
      'Shown: epoch 50, 25 OLAS. Now: epoch 51, 10 OLAS. Nothing was sent; review the revised preview below.',
    );
  });

  it('offers to clear an unanswered wallet request that has no recorded hash', () => {
    const dismissPendingRetain = jest.fn();
    mockHook.current = {
      buttonState: 'pending',
      canDismissPendingRetain: true,
      dismissPendingRetain,
    };
    render(<RetainModal onClose={jest.fn()} />);
    expect(screen.getByRole('button', { name: RETAIN_BUTTON })).toHaveClass('ant-btn-loading');
    act(() => screen.getByRole('button', { name: 'Clear unanswered request' }).click());
    expect(dismissPendingRetain).toHaveBeenCalledTimes(1);
  });
});

describe('notifyRetainNotice', () => {
  const confirmed = {
    kind: 'confirmed' as const,
    hash: '0x1' as const,
    returned: BigInt(3) * E,
    expected: BigInt(3) * E,
    expectedToEpoch: 52,
    cursorAfter: 52,
    matches: true,
  };

  it('reports a confirmed retain that matched its preview as a success', () => {
    notifyRetainNotice(confirmed);
    expect(notifySuccess).toHaveBeenCalledWith(
      'Retain confirmed',
      '3 OLAS returned to staking inflation, as previewed.',
    );
  });

  it('warns about a confirmed retain that did not match its preview', () => {
    notifyRetainNotice({ ...confirmed, returned: E, cursorAfter: 51, matches: false });
    expect(notifyWarning).toHaveBeenCalledWith(
      'Retain confirmed, but not as previewed',
      'Transaction 0x1: returned 1 OLAS (expected 3 OLAS); the cursor is at 51 (expected at least 52).',
    );
  });

  it('says nothing was sent when the preview changed', () => {
    notifyRetainNotice({ kind: 'preview-changed', before: null, after: null });
    expect(notifyWarning).toHaveBeenCalledWith(
      'The retainer changed while preparing',
      'Nothing was sent. The revised preview is shown; review it and retain again.',
    );
  });
});

it('keeps the retain control hidden unless the deployment explicitly enables it', () => {
  const previous = process.env.NEXT_PUBLIC_ENABLE_GOVERN_RETAIN;
  try {
    delete process.env.NEXT_PUBLIC_ENABLE_GOVERN_RETAIN;
    const { rerender } = render(<RetainStakingIncentives />);
    expect(screen.queryByRole('button', { name: 'Retain Staking Incentives' })).toBeNull();
    process.env.NEXT_PUBLIC_ENABLE_GOVERN_RETAIN = 'true';
    rerender(<RetainStakingIncentives />);
    expect(screen.getByRole('button', { name: 'Retain Staking Incentives' })).toBeEnabled();
  } finally {
    if (previous === undefined) delete process.env.NEXT_PUBLIC_ENABLE_GOVERN_RETAIN;
    else process.env.NEXT_PUBLIC_ENABLE_GOVERN_RETAIN = previous;
  }
});
