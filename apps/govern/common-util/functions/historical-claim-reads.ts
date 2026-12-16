import { readContracts, simulateContract } from '@wagmi/core';
import {
  type Address,
  type Hex,
  decodeFunctionResult,
  encodeAbiParameters,
  encodeFunctionData,
  keccak256,
  multicall3Abi,
  numberToHex,
  pad,
  parseAbi,
  zeroHash,
} from 'viem';
import { mainnet } from 'viem/chains';

import { DISPENSER, TOKENOMICS, VOTE_WEIGHTING } from 'libs/util-contracts/src/lib/abiAndAddresses';
import { getErrorMessage } from 'libs/util-functions/src';

import { DISPENSER_ADDRESS, VOTE_WEIGHTING_ADDRESS } from 'common-util/constants/addresses';
import { dispenserParams } from 'common-util/config/dispenser';
import { MAINNET_CHAIN_ID } from 'common-util/constants/chains';
import { wagmiConfig } from 'common-util/config/wagmi';
import { nomineeKey } from 'common-util/functions/nominee-key';
import { getNomineeHash } from 'common-util/functions/nominee-hash';

import type { EpochEffect, TargetHistory } from './historical-claim-plan';
import { readChainStates } from './staking-incentives-claim';

/** Limits each historical quote because work increases quadratically with chunk size. */
export const QUOTE_CHUNK_EPOCHS = 16;
/** Targets quoted at once, to stay within public RPC rate limits. */
const QUOTE_CONCURRENCY = 4;
/** The cursor is in slot 5 after both limits, packed owner and pause flags, Treasury and VoteWeighting. */
export const CURSOR_MAPPING_SLOT = BigInt(5);

export const cursorSlotOf = (nomineeHash: Hex) =>
  keccak256(
    encodeAbiParameters(
      [{ type: 'bytes32' }, { type: 'uint256' }],
      [nomineeHash, CURSOR_MAPPING_SLOT],
    ),
  );

const MULTICALL3_ADDRESS = mainnet.contracts.multicall3.address;
const CHECKPOINT_NOMINEE_ABI = parseAbi([
  'function checkpointNominee(bytes32 account, uint256 chainId)',
]);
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

/** Reads current and removed nominees. Staking claims revert with WrongAccount for the retainer. */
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

/** Runs `fn` over `items`, at most `limit` at a time, keeping the order. */
const mapWithConcurrency = async <T, R>(items: T[], limit: number, fn: (item: T) => Promise<R>) => {
  const results: R[] = new Array(items.length);
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      results[index] = await fn(items[index]);
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker));
  return results;
};

class QuoteChunkError extends Error {
  constructor(
    message: string,
    readonly effects: EpochEffect[] = [],
  ) {
    super(message);
  }
}

/** Quotes cumulative epoch effects in one multicall and checks that any cursor override took effect. */
const quoteChunk = async (
  candidate: ClaimCandidate,
  nomineeHash: Hex,
  bridgingDecimals: bigint,
  account: Address,
  start: number,
  length: number,
): Promise<EpochEffect[]> => {
  const calls = [
    {
      target: DISPENSER_ADDRESS,
      allowFailure: false,
      callData: encodeFunctionData({
        abi: DISPENSER.abi,
        functionName: 'mapLastClaimedStakingEpochs',
        args: [nomineeHash],
      }),
    },
    {
      target: VOTE_WEIGHTING_ADDRESS,
      allowFailure: true,
      callData: encodeFunctionData({
        abi: CHECKPOINT_NOMINEE_ABI,
        functionName: 'checkpointNominee',
        args: [candidate.target, BigInt(candidate.chainId)],
      }),
    },
    ...Array.from({ length }, (_, i) => ({
      target: DISPENSER_ADDRESS,
      allowFailure: true,
      callData: encodeFunctionData({
        abi: DISPENSER.abi,
        functionName: 'calculateStakingIncentives',
        args: [BigInt(i + 1), BigInt(candidate.chainId), candidate.target, bridgingDecimals],
      }),
    })),
  ];
  const stateOverride =
    start === candidate.cursor
      ? undefined
      : [
          {
            address: DISPENSER_ADDRESS,
            stateDiff: [{ slot: cursorSlotOf(nomineeHash), value: pad(numberToHex(start)) }],
          },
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
      stateOverride,
    }));
  } catch (error) {
    throw new QuoteChunkError(`The quote could not be read: ${getErrorMessage(error)}`);
  }
  const cursorRead = Number(
    decodeFunctionResult({
      abi: DISPENSER.abi,
      functionName: 'mapLastClaimedStakingEpochs',
      data: results[0].returnData,
    }),
  );
  if (cursorRead !== start) {
    throw new QuoteChunkError(
      `The RPC did not apply the cursor override for epoch ${start}, so it cannot be quoted.`,
    );
  }
  if (!results[1]?.success) {
    throw new QuoteChunkError('checkpointNominee reverted, so no epoch could be quoted.');
  }
  const prefixes: Prefix[] = [];
  for (const call of results.slice(2)) {
    if (!call.success) break;
    const [incentive, returnAmount, , , zeroWeightEpochs] = decodeFunctionResult({
      abi: DISPENSER.abi,
      functionName: 'calculateStakingIncentives',
      data: call.returnData,
    });
    prefixes.push({ incentive, returnAmount, zeroWeightEpochs });
  }
  const effects = effectsFromPrefixes(start, prefixes);
  if (effects.length < length) {
    throw new QuoteChunkError(
      `calculateStakingIncentives reverted at epoch ${start + effects.length}.`,
      effects,
    );
  }
  return effects;
};

/** Quotes the whole claimable range in chunks and marks the result unverified on an incomplete read. */
const quoteTarget = async (
  candidate: ClaimCandidate,
  bound: number,
  bridgingDecimals: bigint,
  account: Address,
): Promise<TargetHistory> => {
  const nomineeHash = getNomineeHash(candidate.target, candidate.chainId) as Hex;
  const history: TargetHistory = {
    target: candidate.target,
    chainId: candidate.chainId,
    cursor: candidate.cursor,
    bound,
    removedEpoch: candidate.removedEpoch,
    epochs: [],
  };
  for (let start = candidate.cursor; start < bound; start += QUOTE_CHUNK_EPOCHS) {
    const length = Math.min(QUOTE_CHUNK_EPOCHS, bound - start);
    try {
      history.epochs.push(
        ...(await quoteChunk(candidate, nomineeHash, bridgingDecimals, account, start, length)),
      );
    } catch (error) {
      if (error instanceof QuoteChunkError) history.epochs.push(...error.effects);
      return {
        ...history,
        incompleteReason: `${getErrorMessage(error)} Quoted ${history.epochs.length} of ${
          bound - candidate.cursor
        } unprocessed epochs.`,
      };
    }
  }
  return history;
};

const PREVIEW_QUOTE_MAX_AGE_MS = 60_000;
const historySources = new WeakMap<
  TargetHistory,
  { processor: Address; account: Address; decimals: bigint; quotedAt: number }
>();

/** Quotes each candidate and keeps failed reads visible as unverified histories. */
export const readTargetHistories = async (
  candidates: ClaimCandidate[],
  epochCounter: number,
  account: Address,
  previous: TargetHistory[] = [],
): Promise<{ histories: TargetHistory[]; withheldByChain: Partial<Record<number, bigint>> }> => {
  const claimable = candidates.filter((c) => isClaimable(c, epochCounter));
  const chainIds = [...new Set(claimable.map((c) => c.chainId))];
  const chainStates = await Promise.allSettled(chainIds.map((id) => readChainStates([id])));
  const chainStateById = new Map<
    number,
    Awaited<ReturnType<typeof readChainStates>>[number] | Error
  >();
  const previousByNominee = new Map(
    previous.map((history) => [nomineeKey(history.chainId, history.target), history]),
  );
  const now = Date.now();
  const withheldByChain: Partial<Record<number, bigint>> = {};
  chainIds.forEach((chainId, i) => {
    const state = chainStates[i];
    chainStateById.set(
      chainId,
      state.status === 'fulfilled' ? state.value[0] : new Error(getErrorMessage(state.reason)),
    );
    if (state.status === 'fulfilled') withheldByChain[chainId] = state.value[0].withheldAmount;
  });

  const histories = await mapWithConcurrency(claimable, QUOTE_CONCURRENCY, async (candidate) => {
    const bound = boundOf(candidate, epochCounter);
    const chain = chainStateById.get(candidate.chainId);
    if (chain === undefined || chain instanceof Error) {
      return {
        target: candidate.target,
        chainId: candidate.chainId,
        cursor: candidate.cursor,
        bound,
        removedEpoch: candidate.removedEpoch,
        epochs: [],
        incompleteReason: `Chain ${candidate.chainId} could not be quoted: ${
          chain instanceof Error ? chain.message : 'no deposit processor state'
        }`,
      };
    }
    const earlier = previousByNominee.get(nomineeKey(candidate.chainId, candidate.target));
    const source = earlier && historySources.get(earlier);
    // Zero-weight refunds are shared across nominees and can change without a local cursor move.
    if (
      earlier &&
      source &&
      !earlier.incompleteReason &&
      !earlier.epochs.some((epoch) => epoch.zeroWeight) &&
      earlier.cursor === candidate.cursor &&
      earlier.bound === bound &&
      earlier.removedEpoch === candidate.removedEpoch &&
      source.processor === chain.processor &&
      source.account === account &&
      source.decimals === chain.bridgingDecimals &&
      now - source.quotedAt < PREVIEW_QUOTE_MAX_AGE_MS
    ) {
      return earlier;
    }
    const history = await quoteTarget(candidate, bound, chain.bridgingDecimals, account);
    historySources.set(history, {
      processor: chain.processor,
      account,
      decimals: chain.bridgingDecimals,
      quotedAt: now,
    });
    return history;
  });
  return { histories, withheldByChain };
};

export type ClaimPlanInputs = {
  bounds: ClaimBounds;
  candidates: ClaimCandidate[];
  histories: TargetHistory[];
  withheldByChain: Partial<Record<number, bigint>>;
};

/** Everything the plan is built from, read fresh. */
export const readClaimPlanInputs = async (
  account: Address,
  previous?: ClaimPlanInputs,
): Promise<ClaimPlanInputs> => {
  const [bounds, candidates] = await Promise.all([readClaimBounds(), readClaimCandidates()]);
  const { histories, withheldByChain } = await readTargetHistories(
    candidates,
    bounds.epochCounter,
    account,
    previous?.histories,
  );
  return { bounds, candidates, histories, withheldByChain };
};
