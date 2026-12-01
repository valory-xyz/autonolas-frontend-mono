import '@testing-library/jest-dom';
import { act, render, screen } from '@testing-library/react';

import { notifySuccess, notifyWarning } from 'libs/util-functions/src';
import type { useRetain } from 'hooks/useRetain';

import { RetainModal, notifyRetainNotice } from './RetainStakingIncentives';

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
      pendingHash: undefined,
      canDismissPendingRetain: false,
      dismissPendingRetain: jest.fn(),
      buttonState: 'idle',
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

  it('keeps the button loading while a retain is pending, and offers dismissal', () => {
    const dismissPendingRetain = jest.fn();
    mockHook.current = {
      buttonState: 'pending',
      pendingHash: '0xabc',
      canDismissPendingRetain: true,
      dismissPendingRetain,
    };
    render(<RetainModal onClose={jest.fn()} />);
    expect(screen.getByRole('button', { name: RETAIN_BUTTON })).toHaveClass('ant-btn-loading');
    act(() => screen.getByRole('button', { name: 'Dismiss' }).click());
    expect(dismissPendingRetain).toHaveBeenCalledTimes(1);
  });
});

describe('notifyRetainNotice', () => {
  it('reports the returned amount of a confirmed retain', () => {
    notifyRetainNotice({ kind: 'confirmed', hash: '0x1', returned: BigInt(3) * E });
    expect(notifySuccess).toHaveBeenCalledWith(
      'Retain confirmed',
      '3 OLAS returned to staking inflation.',
    );
  });

  it('says nothing was sent when the preview changed', () => {
    notifyRetainNotice({ kind: 'preview-changed' });
    expect(notifyWarning).toHaveBeenCalledWith(
      'The retainer changed while preparing',
      'Nothing was sent. The preview has been refreshed; review it and retain again.',
    );
  });
});
