import { readContract, readContracts } from '@wagmi/core';
import type { Abi, Address } from 'viem';
import { mainnet } from 'viem/chains';

import { DISPENSER, TREASURY } from 'libs/util-contracts/src/lib/abiAndAddresses';

import { wagmiConfig } from 'common-util/config/wagmi';

/**
 * Pause rules of the production Dispenser (`DISPENSER.addresses[1]`, verified source:
 * contracts/Dispenser.sol, Sourcify exact match).
 *
 * `Dispenser.paused()` is the `Pause` enum below. Every incentive action also reverts when the
 * Treasury the Dispenser points to (`Dispenser.treasury()`) reports `paused() == 2`; the Treasury
 * uses 1 for unpaused and 2 for paused.
 *
 * | Action                                                   | Reverts with `Paused()` when                      |
 * | -------------------------------------------------------- | ------------------------------------------------- |
 * | `claimStakingIncentivesBatch` (protocol distribution)    | Dispenser StakingIncentivesPaused or AllPaused, or Treasury paused |
 * | `claimStakingIncentives` (single staking target)         | same as the batch claim                           |
 * | `claimOwnerIncentives` (developer rewards)               | Dispenser DevIncentivesPaused or AllPaused, or Treasury paused     |
 * | `retain`                                                 | never: it has no pause check                      |
 */
export enum DispenserPause {
  Unpaused = 0,
  DevIncentivesPaused = 1,
  StakingIncentivesPaused = 2,
  AllPaused = 3,
}

export const TREASURY_UNPAUSED = 1;
export const TREASURY_PAUSED = 2;

export type DispenserAction = 'claimStakingIncentives' | 'claimOwnerIncentives' | 'retain';

export type PauseReadings = {
  dispenserPaused: number;
  treasuryPaused: number;
};

export type ActionAvailability =
  | { status: 'available' }
  | { status: 'paused'; reason: string }
  | { status: 'unverified'; reason: string };

export const UNVERIFIED_MESSAGE = 'Unable to verify availability';

const PAUSES_BY_ACTION: Record<DispenserAction, readonly DispenserPause[]> = {
  claimStakingIncentives: [DispenserPause.StakingIncentivesPaused, DispenserPause.AllPaused],
  claimOwnerIncentives: [DispenserPause.DevIncentivesPaused, DispenserPause.AllPaused],
  retain: [],
};

const ACTION_LABELS: Record<DispenserAction, string> = {
  claimStakingIncentives: 'Staking incentive claims',
  claimOwnerIncentives: 'Developer reward claims',
  retain: 'Retaining staking incentives',
};

const isKnownDispenserPause = (value: number): value is DispenserPause =>
  Number.isInteger(value) && value >= DispenserPause.Unpaused && value <= DispenserPause.AllPaused;

const isKnownTreasuryPause = (value: number) =>
  value === TREASURY_UNPAUSED || value === TREASURY_PAUSED;

/**
 * Decides whether `action` would pass the Dispenser's pause check. A value outside the known
 * ranges is treated as unverified rather than available.
 */
export const getActionAvailability = (
  action: DispenserAction,
  { dispenserPaused, treasuryPaused }: PauseReadings,
): ActionAvailability => {
  if (action === 'retain') return { status: 'available' };

  if (!isKnownDispenserPause(dispenserPaused) || !isKnownTreasuryPause(treasuryPaused)) {
    return {
      status: 'unverified',
      reason: `${UNVERIFIED_MESSAGE}: unexpected pause state (Dispenser ${dispenserPaused}, Treasury ${treasuryPaused}).`,
    };
  }

  const label = ACTION_LABELS[action];
  if (PAUSES_BY_ACTION[action].includes(dispenserPaused)) {
    const scope =
      dispenserPaused === DispenserPause.AllPaused
        ? 'all incentives'
        : action === 'claimStakingIncentives'
          ? 'staking incentives'
          : 'developer incentives';
    return {
      status: 'paused',
      reason: `${label} are paused: the Dispenser has paused ${scope}. Try again once governance unpauses it.`,
    };
  }
  if (treasuryPaused === TREASURY_PAUSED) {
    return {
      status: 'paused',
      reason: `${label} are paused: the Treasury is paused, and the Dispenser rejects claims while it is. Try again once governance unpauses it.`,
    };
  }
  return { status: 'available' };
};

const MAINNET_CHAIN_ID: number = mainnet.id;
const dispenserParams = {
  address: (DISPENSER.addresses as Record<number, Address>)[mainnet.id],
  abi: DISPENSER.abi as Abi,
  chainId: MAINNET_CHAIN_ID,
} as const;

/**
 * Reads the two pause flags the Dispenser checks. The Treasury is the one the Dispenser points to
 * on chain, not the `TREASURY` constant, so a repointed Treasury is still the one checked.
 */
export const readPauseReadings = async (): Promise<PauseReadings> => {
  const [dispenserPaused, treasury] = await readContracts(wagmiConfig, {
    allowFailure: false,
    contracts: [
      { ...dispenserParams, functionName: 'paused' },
      { ...dispenserParams, functionName: 'treasury' },
    ],
  });
  const treasuryPaused = await readContract(wagmiConfig, {
    address: treasury as Address,
    abi: TREASURY.abi as Abi,
    chainId: MAINNET_CHAIN_ID,
    functionName: 'paused',
  });
  return { dispenserPaused: Number(dispenserPaused), treasuryPaused: Number(treasuryPaused) };
};

/** Reads the pause flags now and decides `action`; any failed read is `unverified`. */
export const checkActionAvailability = async (
  action: DispenserAction,
  read: () => Promise<PauseReadings> = readPauseReadings,
): Promise<ActionAvailability> => {
  try {
    return getActionAvailability(action, await read());
  } catch (error) {
    console.error('Failed to read the Dispenser pause state', error);
    return {
      status: 'unverified',
      reason: `${UNVERIFIED_MESSAGE}: the pause state could not be read. The claim is held until it can be checked.`,
    };
  }
};
