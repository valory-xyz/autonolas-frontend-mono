import { getDefaultConfig } from '@rainbow-me/rainbowkit';
import { cookieStorage, createStorage, http } from 'wagmi';
import {
  Chain,
  arbitrum,
  base,
  celo,
  gnosis,
  mainnet,
  optimism,
  polygon,
  mode,
} from 'wagmi/chains';

import { RPC_URLS, robinhood } from 'libs/util-constants/src';

export const SUPPORTED_CHAINS: [Chain, ...Chain[]] = [
  mainnet,
  gnosis,
  polygon,
  optimism,
  base,
  arbitrum,
  celo,
  mode,
  robinhood,
];

export const wagmiConfig = getDefaultConfig({
  appName: 'OLAS Operate',
  projectId: process.env.NEXT_PUBLIC_WALLET_PROJECT_ID || '',
  chains: SUPPORTED_CHAINS,
  storage: createStorage({ storage: cookieStorage }),
  transports: SUPPORTED_CHAINS.reduce(
    (acc, chain) =>
      Object.assign(acc, { [chain.id]: http(RPC_URLS[chain.id] || chain.rpcUrls.default.http[0]) }),
    {},
  ),
  ssr: true,
});
