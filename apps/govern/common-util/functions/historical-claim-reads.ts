import { readContracts, simulateContract } from '@wagmi/core';
import {
  type Address,
  type Hex,
  decodeFunctionResult,
  encodeFunctionData,
  multicall3Abi,
  parseAbi,
  zeroHash,
} from 'viem';
import { mainnet } from 'viem/chains';

import { DISPENSER, TOKENOMICS, VOTE_WEIGHTING } from 'libs/util-contracts/src/lib/abiAndAddresses';
import { getErrorMessage } from 'libs/util-functions/src';

import { DISPENSER_ADDRESS, VOTE_WEIGHTING_ADDRESS } from 'common-util/constants/addresses';
import { MAINNET_CHAIN_ID } from 'common-util/constants/chains';
import { wagmiConfig } from 'common-util/config/wagmi';
import { getNomineeHash } from 'common-util/functions/nominee-hash';

import type { EpochEffect, TargetHistory } from './historical-claim-plan';
import { readChainStates } from './staking-incentives-claim';

/**
 * Epochs quoted per target. The prefix quotes below cost about n²/2 epoch iterations in one
 * `eth_call`; a longer range is quoted in part and shown as unverified.
 */
export const MAX_QUOTED_EPOCHS = 26;

const MULTICALL3_ADDRESS = mainnet.contracts.multicall3.address;
const CHECKPOINT_NOMINEE_ABI = parseAbi([
  'function checkpointNominee(bytes32 account, uint256 chainId)',
]);
const dispenserParams = {
  address: DISPENSER_ADDRESS,
  abi: DISPENSER.abi,
  chainId: MAINNET_CHAIN_ID,
} as const;
const voteWeightingParams = {
  address: VOTE_WEIGHTING_ADDRESS,
  abi: VOTE_WEIGHTING.abi,
  chainId: MAINNET_CHAIN_ID,
} as const;
const tokenomicsParams = {
  address: (TOKENOMICS.addresses as Record<number, Address>)[mainnet.id],
  abi: TOKENOMICS.abi,
  chainId: MAINNET_CHAIN_ID,
} as const;

export type ClaimBounds = {
  epochCounter: number;
  maxNumClaimingEpochs: number;
  maxNumStakingTargets: number;
};

/** Read live on every load: the Dispenser owner can change both limits. */
export const readClaimBounds = async (): Promise<ClaimBounds> => {
  const [epochCounter, maxNumClaimingEpochs, maxNumStakingTargets] = await readContracts(
    wagmiConfig,
    {
      allowFailure: false,
      contracts: [
        { ...tokenomicsParams, functionName: 'epochCounter' },
        { ...dispenserParams, functionName: 'maxNumClaimingEpochs' },
        { ...dispenserParams, functionName: 'maxNumStakingTargets' },
      ],
    },
  );
  return {
    epochCounter: Number(epochCounter),
    maxNumClaimingEpochs: Number(maxNumClaimingEpochs),
    maxNumStakingTargets: Number(maxNumStakingTargets),
  };
};

export type ClaimCandidate = {
  target: Hex;
  chainId: number;
  cursor: number;
  removedEpoch: number;
  isRemoved: boolean;
};

type NomineeStruct = { account: Hex; chainId: bigint };

/**
 * Every nominee the Dispenser could still pay: current and removed VoteWeighting nominees, minus
 * the retainer (claims revert with `WrongAccount` for it; `retain()` handles it) and the zero
 * placeholder at index 0. Cursors and removal epochs are read in the same call.
 */
export const readClaimCandidates = async (): Promise<ClaimCandidate[]> => {
  const [current, removed, retainer] = await readContracts(wagmiConfig, {
    allowFailure: false,
    contracts: [
      { ...voteWeightingParams, functionName: 'getAllNominees' },
      { ...voteWeightingParams, functionName: 'getAllRemovedNominees' },
      { ...dispenserParams, functionName: 'retainer' },
    ],
  });
  const seen = new Set<string>();
  const nominees = [
    ...(current as readonly NomineeStruct[]).map((n) => ({ ...n, isRemoved: false })),
    ...(removed as readonly NomineeStruct[]).map((n) => ({ ...n, isRemoved: true })),
  ].filter(({ account, chainId }) => {
    const key = `${chainId}:${account.toLowerCase()}`;
    if (account === zeroHash || account.toLowerCase() === String(retainer).toLowerCase()) {
      return false;
    }
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (nominees.length === 0) return [];

  const hashes = nominees.map((n) => getNomineeHash(n.account, Number(n.chainId)) as Hex);
  const reads = await readContracts(wagmiConfig, {
    allowFailure: false,
    contracts: hashes.flatMap((hash) => [
      { ...dispenserParams, functionName: 'mapLastClaimedStakingEpochs' as const, args: [hash] },
      { ...dispenserParams, functionName: 'mapRemovedNomineeEpochs' as const, args: [hash] },
    ]),
  });
  return nominees.map((n, i) => ({
    target: n.account,
    chainId: Number(n.chainId),
    cursor: Number(reads[2 * i]),
    removedEpoch: Number(reads[2 * i + 1]),
    isRemoved: n.isRemoved,
  }));
};

/** Exclusive bound of a candidate's claimable epochs, as `_getClaimedEpochCounters` limits it. */
export const boundOf = (candidate: Pick<ClaimCandidate, 'removedEpoch'>, epochCounter: number) =>
  candidate.removedEpoch > 0 ? Math.min(candidate.removedEpoch, epochCounter) : epochCounter;

export const isClaimable = (candidate: ClaimCandidate, epochCounter: number) =>
  candidate.cursor > 0 && candidate.cursor < boundOf(candidate, epochCounter);

type Prefix = { incentive: bigint; returnAmount: bigint; zeroWeightEpochs: readonly bigint[] };

/** Per-epoch effects from the quotes of the first 1, 2, ..., n epochs. */
export const effectsFromPrefixes = (cursor: number, prefixes: Prefix[]): EpochEffect[] => {
  const last = prefixes[prefixes.length - 1];
  const zeroWeight = new Set(
    (last?.zeroWeightEpochs ?? []).filter((e) => e !== BigInt(0)).map((e) => Number(e)),
  );
  return prefixes.map((prefix, i) => {
    const previous = i === 0 ? { incentive: BigInt(0), returnAmount: BigInt(0) } : prefixes[i - 1];
    const epoch = cursor + i;
    return {
      epoch,
      incentive: prefix.incentive - previous.incentive,
      returnAmount: prefix.returnAmount - previous.returnAmount,
      zeroWeight: zeroWeight.has(epoch),
    };
  });
};

/**
 * Quotes one target with the Dispenser's own historical calculation: in one simulated Multicall3
 * call it checkpoints the nominee, then calls `calculateStakingIncentives(n, ...)` for n = 1..K.
 * Each epoch is weighted by the votes at that epoch's end, so current weight plays no part.
 * Differences between consecutive quotes give each epoch's incentive and return.
 */
const quoteTarget = async (
  candidate: ClaimCandidate,
  bound: number,
  bridgingDecimals: bigint,
  account: Address,
): Promise<TargetHistory> => {
  const range = bound - candidate.cursor;
  const quoted = Math.min(range, MAX_QUOTED_EPOCHS);
  const base: TargetHistory = {
    target: candidate.target,
    chainId: candidate.chainId,
    cursor: candidate.cursor,
    bound,
    removedEpoch: candidate.removedEpoch,
    epochs: [],
  };
  const calls = [
    {
      target: VOTE_WEIGHTING_ADDRESS,
      allowFailure: true,
      callData: encodeFunctionData({
        abi: CHECKPOINT_NOMINEE_ABI,
        functionName: 'checkpointNominee',
        args: [candidate.target, BigInt(candidate.chainId)],
      }),
    },
    ...Array.from({ length: quoted }, (_, i) => ({
      target: DISPENSER_ADDRESS,
      allowFailure: true,
      callData: encodeFunctionData({
        abi: DISPENSER.abi,
        functionName: 'calculateStakingIncentives',
        args: [BigInt(i + 1), BigInt(candidate.chainId), candidate.target, bridgingDecimals],
      }),
    })),
  ];

  let results: readonly { success: boolean; returnData: Hex }[];
  try {
    ({ result: results } = await simulateContract(wagmiConfig, {
      address: MULTICALL3_ADDRESS,
      abi: multicall3Abi,
      chainId: MAINNET_CHAIN_ID,
      functionName: 'aggregate3',
      args: [calls],
      account,
    }));
  } catch (error) {
    return { ...base, incompleteReason: `The quote could not be read: ${getErrorMessage(error)}` };
  }
  if (!results[0]?.success) {
    return {
      ...base,
      incompleteReason: 'checkpointNominee reverted, so no epoch could be quoted.',
    };
  }

  const prefixes: Prefix[] = [];
  for (const call of results.slice(1)) {
    if (!call.success) break;
    const [incentive, returnAmount, , , zeroWeightEpochs] = decodeFunctionResult({
      abi: DISPENSER.abi,
      functionName: 'calculateStakingIncentives',
      data: call.returnData,
    });
    prefixes.push({ incentive, returnAmount, zeroWeightEpochs });
  }
  const epochs = effectsFromPrefixes(candidate.cursor, prefixes);
  if (epochs.length === range) return { ...base, epochs };
  const incompleteReason =
    epochs.length < quoted
      ? `calculateStakingIncentives reverted after ${epochs.length} of ${range} epochs.`
      : `Quoted the first ${quoted} of ${range} unprocessed epochs; later epochs are not quoted.`;
  return { ...base, epochs, incompleteReason };
};

/**
 * Historical quotes for every claimable candidate. A chain whose deposit processor cannot be
 * read, or a target whose quote fails, is returned as an unverified history, never dropped.
 */
export const readTargetHistories = async (
  candidates: ClaimCandidate[],
  epochCounter: number,
  account: Address,
): Promise<TargetHistory[]> => {
  const claimable = candidates.filter((c) => isClaimable(c, epochCounter));
  const chainIds = [...new Set(claimable.map((c) => c.chainId))];
  const chainStates = await Promise.allSettled(chainIds.map((id) => readChainStates([id])));
  const decimalsByChain = new Map<number, bigint | Error>();
  chainIds.forEach((chainId, i) => {
    const state = chainStates[i];
    decimalsByChain.set(
      chainId,
      state.status === 'fulfilled'
        ? state.value[0].bridgingDecimals
        : new Error(getErrorMessage(state.reason)),
    );
  });

  return Promise.all(
    claimable.map((candidate) => {
      const bound = boundOf(candidate, epochCounter);
      const decimals = decimalsByChain.get(candidate.chainId);
      if (decimals === undefined || decimals instanceof Error) {
        return {
          target: candidate.target,
          chainId: candidate.chainId,
          cursor: candidate.cursor,
          bound,
          removedEpoch: candidate.removedEpoch,
          epochs: [],
          incompleteReason: `Chain ${candidate.chainId} could not be quoted: ${
            decimals instanceof Error ? decimals.message : 'no deposit processor state'
          }`,
        };
      }
      return quoteTarget(candidate, bound, decimals, account);
    }),
  );
};

export type ClaimPlanInputs = {
  bounds: ClaimBounds;
  candidates: ClaimCandidate[];
  histories: TargetHistory[];
};

/** Everything the plan is built from, read fresh. */
export const readClaimPlanInputs = async (account: Address): Promise<ClaimPlanInputs> => {
  const [bounds, candidates] = await Promise.all([readClaimBounds(), readClaimCandidates()]);
  const histories = await readTargetHistories(candidates, bounds.epochCounter, account);
  return { bounds, candidates, histories };
};
