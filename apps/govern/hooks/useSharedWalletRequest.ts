import { useSyncExternalStore } from 'react';
import type { Address } from 'viem';

import {
  UnreadableWalletRequest,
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
    return { request: parseWalletRequest(snapshot), unreadableSnapshot: null };
  } catch (error) {
    if (!(error instanceof UnreadableWalletRequest)) throw error;
    return { request: null, unreadableSnapshot: snapshot };
  }
};
