import { useSyncExternalStore } from 'react';
import type { Address } from 'viem';

import {
  parseWalletRequest,
  subscribeWalletRequests,
  walletRequestSnapshot,
} from 'common-util/functions/shared-wallet-request';

const emptySnapshot = () => null;

export const useSharedWalletRequest = (account?: Address) => {
  const snapshot = useSyncExternalStore(
    subscribeWalletRequests,
    () => walletRequestSnapshot(account),
    emptySnapshot,
  );
  try {
    return parseWalletRequest(snapshot);
  } catch {
    // The signing check will report invalid persisted state and withhold the wallet request.
    return null;
  }
};
