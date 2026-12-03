import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';

import { PendingWalletRecovery } from './PendingWalletRecovery';

const mockGetPublicClient = jest.fn();
const mockCheck = jest.fn();
const mockStopTracking = jest.fn();
const mockVerify = jest.fn();
const mockDispatch = jest.fn();

jest.mock('@wagmi/core', () => ({
  getPublicClient: (...args: unknown[]) => mockGetPublicClient(...args),
}));
jest.mock('wagmi', () => ({ useAccount: () => ({ address: '0x' + 'a'.repeat(40) }) }));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));
jest.mock('common-util/functions/shared-wallet-request', () => ({
  checkSharedWalletRequest: (...args: unknown[]) => mockCheck(...args),
  stopTrackingUnseenWalletRequest: (...args: unknown[]) => mockStopTracking(...args),
}));
jest.mock('common-util/functions/pending-transaction', () => ({
  verifySignedTransactionIdentity: (...args: unknown[]) => mockVerify(...args),
}));
jest.mock('libs/util-functions/src', () => ({
  getErrorMessage: (error: Error) => error.message,
  notifySuccess: jest.fn(),
  notifyWarning: jest.fn(),
}));
jest.mock('store/index', () => ({
  useAppDispatch: () => mockDispatch,
  useAppSelector: () => false,
}));

const hash = `0x${'a'.repeat(64)}` as const;
const clickCheck = () => {
  fireEvent.click(screen.getByText('Check a pending transaction'));
  fireEvent.click(screen.getByRole('button', { name: 'Check transaction' }));
};

beforeEach(() => {
  jest.resetAllMocks();
});

it('tells the user when no mainnet client is available', () => {
  render(<PendingWalletRecovery hash={hash} onSettled={jest.fn()} />);
  clickCheck();
  expect(screen.getByRole('status')).toHaveTextContent('A mainnet connection is required');
  expect(mockCheck).not.toHaveBeenCalled();
});

it('checks signed data locally before the receipt lookup and refreshes after a consumed nonce', async () => {
  const account = `0x${'a'.repeat(40)}`;
  const identity = { from: account, nonce: 9 };
  const client = {};
  const onSettled = jest.fn().mockResolvedValue(undefined);
  mockGetPublicClient.mockReturnValue(client);
  mockVerify.mockResolvedValue(identity);
  mockCheck.mockResolvedValue({ kind: 'nonce-consumed' });
  render(<PendingWalletRecovery hash={hash} onSettled={onSettled} />);

  fireEvent.click(screen.getByText('Check a pending transaction'));
  fireEvent.change(screen.getByLabelText('Original signed transaction data'), {
    target: { value: ' 0x1234 ' },
  });
  fireEvent.click(screen.getByRole('button', { name: 'Check transaction' }));

  expect(await screen.findByRole('status')).toHaveTextContent('nonce has already been used');
  expect(mockVerify).toHaveBeenCalledWith(hash, '0x1234');
  expect(mockCheck).toHaveBeenCalledWith(account, hash, client, identity);
  expect(onSettled).toHaveBeenCalledTimes(1);
});

it('requires a wallet acknowledgement before releasing an unseen request and then refreshes', async () => {
  const onSettled = jest.fn().mockResolvedValue(undefined);
  mockGetPublicClient.mockReturnValue({});
  mockCheck.mockResolvedValue({ kind: 'pending', transaction: null });
  mockStopTracking.mockImplementation(async (_account, _hash, _client, clearLocal) => clearLocal());
  render(<PendingWalletRecovery hash={hash} onSettled={onSettled} />);

  clickCheck();
  const stop = await screen.findByRole('button', { name: 'Stop tracking unseen request' });
  expect(stop).toBeDisabled();
  fireEvent.click(screen.getByRole('checkbox', { name: /I checked my wallet/ }));
  fireEvent.click(stop);
  expect(await screen.findByRole('status')).toHaveTextContent('Stopped tracking');
  expect(onSettled).toHaveBeenCalledTimes(1);
  expect(mockDispatch).toHaveBeenCalledWith(
    expect.objectContaining({
      type: 'govern/clearPendingTransaction',
      payload: expect.objectContaining({ hash }),
    }),
  );
});
