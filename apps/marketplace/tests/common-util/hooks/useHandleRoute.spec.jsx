import { renderHook } from '@testing-library/react';
import { useRouter } from 'next/router';

import { useHelpers } from 'common-util/hooks';
import { useHandleRoute } from 'common-util/hooks/useHandleRoute';

jest.mock('next/router', () => ({ useRouter: jest.fn() }));
jest.mock('react-redux', () => ({ useDispatch: () => jest.fn() }));
jest.mock('common-util/hooks', () => ({ useHelpers: jest.fn() }));
jest.mock('common-util/Login/config', () => {
  const evm = [
    { id: 1, networkName: 'ethereum' },
    { id: 100, networkName: 'gnosis' },
  ];
  const svm = [{ id: null, networkName: 'solana' }];
  return {
    EVM_SUPPORTED_CHAINS: evm,
    SVM_SUPPORTED_CHAINS: svm,
    SUPPORTED_CHAINS: [],
    ALL_SUPPORTED_CHAINS: [...evm, ...svm],
  };
});

// A page that loads without a network, so the hook itself never redirects.
const PATH_WITHOUT_NETWORK = '/not-legal';

const clickHome = (network, isL1Network) => {
  const push = jest.fn();
  useRouter.mockReturnValue({
    pathname: PATH_WITHOUT_NETWORK,
    asPath: PATH_WITHOUT_NETWORK,
    query: { network },
    push,
  });
  useHelpers.mockReturnValue({ isL1Network });

  const { result } = renderHook(() => useHandleRoute());
  result.current.onHomeClick();
  return push;
};

describe('useHandleRoute onHomeClick', () => {
  it.each([
    ['ethereum', true, '/ethereum/components'],
    ['Ethereum', true, '/ethereum/components'],
    ['gnosis', false, '/gnosis/ai-agents'],
    ['solana', true, '/solana/ai-agents'],
  ])('opens the listing of the supported network %s', (network, isL1Network, expected) => {
    const push = clickHome(network, isL1Network);

    expect(push).toHaveBeenCalledTimes(1);
    expect(push).toHaveBeenCalledWith(expected);
  });

  it.each([undefined, '', 'unknown', '/example.org'])(
    'opens the default listing when the network is not supported: %j',
    (network) => {
      const push = clickHome(network, false);

      expect(push).toHaveBeenCalledTimes(1);
      expect(push).toHaveBeenCalledWith('/ethereum/components');
    },
  );
});
