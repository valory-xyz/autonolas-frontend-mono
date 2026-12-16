import type { Hex } from 'viem';

/**
 * Identifies a nominee as the Dispenser does (`Nominee(account, chainId)`): the same staking
 * contract address on two chains is two nominees, with two cursors. Every cursor, bound and
 * confirmation map is keyed by this, never by the address alone.
 */
export type NomineeKey = `${number}:${Lowercase<Hex>}`;

export const nomineeKey = (chainId: number, target: string): NomineeKey =>
  `${chainId}:${target.toLowerCase() as Lowercase<Hex>}`;
