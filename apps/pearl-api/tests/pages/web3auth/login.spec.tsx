import { render, waitFor } from '@testing-library/react';

import LoginPage from '../../../pages/web3auth/login';

const ADDRESS = '0x1111111111111111111111111111111111111111';

jest.mock('../../../context/Web3AuthProvider', () => ({
  Web3AuthProvider: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

jest.mock('@web3auth/modal', () => ({}));
const mockRequest = jest.fn();
jest.mock('@web3auth/modal/react', () => ({
  useWeb3Auth: () => ({
    isInitialized: true,
    initError: null,
    provider: { request: mockRequest },
    web3Auth: null,
  }),
  useWeb3AuthConnect: () => ({ connect: jest.fn(), isConnected: true }),
  useWeb3AuthDisconnect: () => ({ disconnect: jest.fn() }),
}));
jest.mock('../../../hooks/useReconnectWeb3Auth', () => ({ useReconnectWeb3Auth: () => jest.fn() }));
// The page only needs the web3auth components; the barrel also pulls viem, which jsdom cannot load.
jest.mock('../../../utils', () => ({}));

const setAncestorOrigins = (origins: string[] | undefined) => {
  Object.defineProperty(window.location, 'ancestorOrigins', {
    value: origins,
    configurable: true,
  });
};

const authSuccessCalls = (postMessage: jest.SpyInstance) =>
  postMessage.mock.calls.filter(([data]) => data?.event_id === 'WEB3AUTH_AUTH_SUCCESS');

describe('/web3auth/login', () => {
  let postMessage: jest.SpyInstance;

  beforeEach(() => {
    mockRequest.mockReset().mockResolvedValue([ADDRESS]);
    postMessage = jest.spyOn(window.parent, 'postMessage').mockImplementation(() => undefined);
  });

  afterEach(() => {
    postMessage.mockRestore();
    setAncestorOrigins(undefined);
  });

  it.each(['http://localhost:3000', 'http://127.0.0.1:3000'])(
    'posts the address only to the origin of the Pearl window that embeds it (%s)',
    async (origin) => {
      setAncestorOrigins([origin]);
      render(<LoginPage web3AuthEnabled />);

      await waitFor(() => expect(authSuccessCalls(postMessage)).toHaveLength(1));
      expect(authSuccessCalls(postMessage)[0]).toEqual([
        { event_id: 'WEB3AUTH_AUTH_SUCCESS', address: ADDRESS },
        origin,
      ]);
    },
  );

  it.each([
    ['a non-localhost parent', ['https://example.com']],
    ['an https localhost parent', ['https://localhost:3000']],
    ['a parent whose host is not exactly localhost', ['http://localhost.example.com']],
    ['a parent whose host is not exactly 127.0.0.1', ['http://127.0.0.1.example.com']],
    [
      'a non-localhost parent inside a localhost window',
      ['https://example.com', 'http://localhost:3000'],
    ],
    ['no parent origin', undefined],
  ])('does not post the address to %s', async (_, origins) => {
    const consoleError = jest.spyOn(console, 'error').mockImplementation(() => undefined);
    setAncestorOrigins(origins);
    render(<LoginPage web3AuthEnabled />);

    await waitFor(() =>
      expect(consoleError).toHaveBeenCalledWith(
        'Not posting the address: embedding origin not allowed',
        origins?.[0] ?? '(none)',
      ),
    );
    expect(authSuccessCalls(postMessage)).toHaveLength(0);
    consoleError.mockRestore();
  });
});
