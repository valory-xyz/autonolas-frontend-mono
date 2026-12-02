import { getBlock, readContract, readContracts } from '@wagmi/core';
import type { Abi, Address } from 'viem';
import { mainnet } from 'viem/chains';

import { DISPENSER, TREASURY } from 'libs/util-contracts/src/lib/abiAndAddresses';

import { wagmiConfig } from 'common-util/config/wagmi';
import { DISPENSER_ADDRESS } from 'common-util/constants/addresses';

/**
 * Pause rules of the Govern Dispenser (`DISPENSER_ADDRESS`, verified source:
 * contracts/Dispenser.sol, Sourcify exact match).
 *
 * `Dispenser.paused()` is the `Pause` enum below. Every incentive claim also reverts when the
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
  /** The Treasury the Dispenser pointed to at `blockNumber`. */
  treasury: Address;
  /** Every value above was read at this block. */
  blockNumber: bigint;
};

export type ActionAvailability =
  | { status: 'available' }
  | { status: 'paused'; reason: string }
  | { status: 'unverified'; reason: string };

export const UNVERIFIED_MESSAGE = 'Unable to verify availability';

/**
 * When a reading was taken: `seq` is assigned when the check starts, `blockNumber` when its reads
 * succeeded. Used so a check that started earlier, or read an older block, never replaces a newer
 * result (e.g. a slow poll overwriting the pause the pre-wallet recheck just found).
 */
export type Observation = { seq: number; blockNumber?: bigint };
export type ObservedAvailability = ActionAvailability & {
  observed: Observation;
};

let lastObservationSeq = 0;
export const nextObservationSeq = () => {
  lastObservationSeq += 1;
  return lastObservationSeq;
};

/** True when `a` was observed after `b`: by block when both have one, else by start order. */
export const isNewerObservation = (a: Observation, b: Observation) =>
  a.blockNumber !== undefined && b.blockNumber !== undefined && a.blockNumber !== b.blockNumber
    ? a.blockNumber > b.blockNumber
    : a.seq > b.seq;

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
  { dispenserPaused, treasuryPaused }: Pick<PauseReadings, 'dispenserPaused' | 'treasuryPaused'>,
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
  address: DISPENSER_ADDRESS,
  abi: DISPENSER.abi as Abi,
  chainId: MAINNET_CHAIN_ID,
} as const;

/**
 * Reads the two pause flags the Dispenser checks, and the Treasury binding, all at one block, so
 * the Treasury flag belongs to the Treasury the Dispenser pointed to at that same block. The
 * Treasury is the one the Dispenser points to on chain, not the `TREASURY` constant.
 */
export const readPauseReadings = async (block?: bigint): Promise<PauseReadings> => {
  // The latest-block request bypasses Viem's block-number cache and pending read deduplication.
  const blockNumber =
    block ??
    (
      await getBlock(wagmiConfig, {
        chainId: MAINNET_CHAIN_ID,
        blockTag: 'latest',
      })
    ).number;
  const [dispenserPaused, treasury] = await readContracts(wagmiConfig, {
    allowFailure: false,
    blockNumber,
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
    blockNumber,
  });
  return {
    dispenserPaused: Number(dispenserPaused),
    treasuryPaused: Number(treasuryPaused),
    treasury: treasury as Address,
    blockNumber,
  };
};

/** Reads the pause flags now and decides `action`; any failed read is `unverified`. */
export const checkActionAvailability = async (
  action: DispenserAction,
  read: () => Promise<PauseReadings> = readPauseReadings,
): Promise<ObservedAvailability> => {
  const seq = nextObservationSeq();
  try {
    const readings = await read();
    return {
      ...getActionAvailability(action, readings),
      observed: { seq, blockNumber: readings.blockNumber },
    };
  } catch (error) {
    console.error('Failed to read the Dispenser pause state', error);
    return {
      status: 'unverified',
      reason: `${UNVERIFIED_MESSAGE}: the pause state could not be read. The claim is held until it can be checked.`,
      observed: { seq },
    };
  }
};
