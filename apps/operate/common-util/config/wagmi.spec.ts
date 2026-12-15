import { SUPPORTED_CHAINS } from './wagmi';

jest.mock('@rainbow-me/rainbowkit', () => ({ getDefaultConfig: jest.fn(() => ({})) }));
jest.mock('wagmi', () => ({ cookieStorage: {}, createStorage: jest.fn(), http: jest.fn() }));
// wagmi/chains re-exports viem/chains; use viem's CJS build so Jest can load it.
jest.mock('wagmi/chains', () => jest.requireActual('viem/chains'));

describe('operate wagmi config', () => {
  // Staking nominees on Robinhood are read through wagmi; a chain missing here fails the read.
  it('supports Robinhood (4663)', () => {
    expect(SUPPORTED_CHAINS.map((chain) => chain.id)).toContain(4663);
  });
});
