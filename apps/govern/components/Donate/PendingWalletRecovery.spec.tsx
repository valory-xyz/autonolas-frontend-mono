import '@testing-library/jest-dom';
import { fireEvent, render, screen } from '@testing-library/react';

import { PendingWalletRecovery } from './PendingWalletRecovery';

const mockGetPublicClient = jest.fn();
const mockCheck = jest.fn();
const mockVerify = jest.fn();
const mockDispatch = jest.fn();

jest.mock('@wagmi/core', () => ({
  getPublicClient: (...args: unknown[]) => mockGetPublicClient(...args),
}));
jest.mock('wagmi', () => ({ useAccount: () => ({ address: '0x' + 'a'.repeat(40) }) }));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));
jest.mock('common-util/functions/shared-wallet-request', () => ({
  checkSharedWalletRequest: (...args: unknown[]) => mockCheck(...args),
}));
jest.mock('common-util/functions/pending-transaction', () => ({
  verifySignedTransactionIdentity: (...args: unknown[]) => mockVerify(...args),
}));
jest.mock('libs/util-functions/src', () => ({
  getErrorMessage: (error: Error) => error.message,
}));
jest.mock('store/index', () => ({ useAppDispatch: () => mockDispatch }));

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
  fireEvent.change(screen.getByRole('textbox'), { target: { value: ' 0x1234 ' } });
  fireEvent.click(screen.getByRole('button', { name: 'Check transaction' }));

  expect(await screen.findByRole('status')).toHaveTextContent('nonce has already been used');
  expect(mockVerify).toHaveBeenCalledWith(hash, '0x1234');
  expect(mockCheck).toHaveBeenCalledWith(account, hash, client, identity);
  expect(onSettled).toHaveBeenCalledTimes(1);
});
