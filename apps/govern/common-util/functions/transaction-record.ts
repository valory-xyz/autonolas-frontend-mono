import type { Address, Hex } from 'viem';

import type { TransactionIdentity } from 'store/govern';

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export const isAccountAddress = (value: unknown): value is Address =>
  typeof value === 'string' && /^0x[0-9a-f]{40}$/i.test(value);

export const isTransactionHash = (value: unknown): value is Hex =>
  typeof value === 'string' && /^0x[0-9a-f]{64}$/i.test(value);

export const isNonNegativeInteger = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export const isTransactionIdentity = (value: unknown): value is TransactionIdentity =>
  isRecord(value) && isAccountAddress(value.from) && isNonNegativeInteger(value.nonce);
