import { estimateFeesPerGas, getBlock, readContracts, simulateContract } from '@wagmi/core';
import {
  type Address,
  type Hex,
  type ReplacementReason,
  type TransactionReceipt,
  UserRejectedRequestError,
  decodeErrorResult,
  decodeFunctionResult,
  encodeFunctionData,
  multicall3Abi,
  parseAbi,
  zeroAddress,
} from 'viem';
import { mainnet } from 'viem/chains';

import { DISPENSER, TOKENOMICS, VOTE_WEIGHTING } from 'libs/util-contracts/src/lib/abiAndAddresses';
import {
  getErrorMessage,
  findContractRevert,
  findInErrorChain,
  formatRevert,
} from 'libs/util-functions/src';
import { estimateGasWithBuffer } from 'libs/util-functions/src/lib/estimateGasWithBuffer';

import { MAINNET_CHAIN_ID } from 'common-util/constants/chains';
import { DISPENSER_ADDRESS, VOTE_WEIGHTING_ADDRESS } from 'common-util/constants/addresses';
import { wagmiConfig } from 'common-util/config/wagmi';
import { getNomineeHash } from 'common-util/functions/nominee-hash';

import { getArbitrumBridgePayload, isOrbitChainId } from './arbitrum-bridge';

/** `[chainIds, stakingTargets per chain]`; targets are bytes32-padded nominee accounts. */
export type ClaimBatch = [number[], Hex[][]];

export type ChainClaimQuote = {
  chainId: number;
  targets: Hex[];
  /** Checkpoint-aware, rounded to the processor's bridging decimals. */
  incentives: bigint[];
  /** Per target: returned to inflation by its epochs, shared zero-weight refunds counted once. */
  returns: bigint[];
  /** Per target: the cursor at the quote, and where the claim moves it (exclusive). */
  fromEpochs: number[];
  toEpochs: number[];
  /** Withheld OLAS this chain's incentives use, which the Dispenser returns to inflation. */
  withheldUsed: bigint;
} & (
  | { sendsMessage: false; value: 0n; bridgePayload: '0x' }
  | { sendsMessage: true; value: bigint; bridgePayload: Hex }
);

export type ClaimError =
  | { kind: 'claims-changed' }
  | { kind: 'nothing-to-claim' }
  | { kind: 'wallet-rejected' }
  | { kind: 'reverted-after-simulation' }
  | { kind: 'quote-changed' }
  | { kind: 'confirmation-required' }
  | { kind: 'other'; message: string };

const MULTICALL3_ADDRESS = mainnet.contracts.multicall3.address;
const TOKENOMICS_ADDRESS = (TOKENOMICS.addresses as Record<number, Address>)[mainnet.id];
const DEPOSIT_PROCESSOR_ABI = parseAbi(['function getBridgingDecimals() view returns (uint256)']);
const CHECKPOINT_NOMINEE_ABI = parseAbi([
  'function checkpointNominee(bytes32 account, uint256 chainId)',
]);
const dispenserParams = {
  address: DISPENSER_ADDRESS,
  abi: DISPENSER.abi,
  chainId: MAINNET_CHAIN_ID,
} as const;

export type ChainState = { processor: Address; bridgingDecimals: bigint; withheldAmount: bigint };

/**
 * A quote sub-call reverted. Multicall3 would hide the reason behind "Multicall3: call failed",
 * so the call is named with its decoded revert.
 */
export class QuoteCallRevertedError extends Error {
  constructor(
    readonly functionName: 'checkpointNominee' | 'calculateStakingIncentives',
    readonly target: Hex,
    readonly chainId: number,
    readonly reason: string,
  ) {
    super(`${functionName} reverted for staking target ${target} on chain ${chainId}: ${reason}`);
    this.name = 'QuoteCallRevertedError';
  }
}

const decodeCallRevert = (abi: Parameters<typeof decodeErrorResult>[0]['abi'], data: Hex) => {
  if (data === '0x') return 'no revert data';
  try {
    return formatRevert(decodeErrorResult({ abi, data }));
  } catch {
    return data;
  }
};

export const readChainStates = async (
  chainIds: number[],
  blockNumber?: bigint,
): Promise<ChainState[]> => {
  const [processors, withheldAmounts] = await Promise.all([
    readContracts(wagmiConfig, {
      allowFailure: false,
      blockNumber,
      contracts: chainIds.map((chainId) => ({
        ...dispenserParams,
        functionName: 'mapChainIdDepositProcessors' as const,
        args: [BigInt(chainId)] as const,
      })),
    }),
    readContracts(wagmiConfig, {
      allowFailure: false,
      blockNumber,
      contracts: chainIds.map((chainId) => ({
        ...dispenserParams,
        functionName: 'mapChainIdWithheldAmounts' as const,
        args: [BigInt(chainId)] as const,
      })),
    }),
  ]);
  // Reading the zero address returns no data, which would hide that governance has not wired it.
  processors.forEach((processor, i) => {
    if (processor === zeroAddress) {
      throw new Error(
        `No deposit processor is registered on the Dispenser for chain ${chainIds[i]}`,
      );
    }
  });

  const bridgingDecimals = await readContracts(wagmiConfig, {
    allowFailure: false,
    blockNumber,
    contracts: processors.map((processor) => ({
      address: processor,
      abi: DEPOSIT_PROCESSOR_ABI,
      chainId: MAINNET_CHAIN_ID,
      functionName: 'getBridgingDecimals' as const,
    })),
  });

  return chainIds.map((_, i) => ({
    processor: processors[i],
    bridgingDecimals: bridgingDecimals[i],
    withheldAmount: withheldAmounts[i],
  }));
};

type TargetQuote = {
  incentive: bigint;
  returnAmount: bigint;
  fromEpoch: number;
  toEpoch: number;
  zeroWeightEpochs: number[];
};

/**
 * Reads every target exactly as the claim will compute it: one Multicall3 `eth_call` reads each
 * cursor, checkpoints each nominee in VoteWeighting and then calls
 * `Dispenser.calculateStakingIncentives`, in the order the Dispenser does, so the checkpoints are
 * visible to the calculations.
 */
const readTargetQuotes = async (
  [chainIds, stakingTargets]: ClaimBatch,
  states: ChainState[],
  account: Address,
  numClaimedEpochs: bigint,
  blockNumber?: bigint,
): Promise<TargetQuote[][]> => {
  const calls = chainIds.flatMap((chainId, i) =>
    stakingTargets[i].flatMap((target) => [
      {
        target: DISPENSER_ADDRESS,
        allowFailure: true,
        callData: encodeFunctionData({
          abi: DISPENSER.abi,
          functionName: 'mapLastClaimedStakingEpochs',
          args: [getNomineeHash(target, chainId) as Hex],
        }),
      },
      {
        target: VOTE_WEIGHTING_ADDRESS,
        allowFailure: true,
        callData: encodeFunctionData({
          abi: CHECKPOINT_NOMINEE_ABI,
          functionName: 'checkpointNominee',
          args: [target, BigInt(chainId)],
        }),
      },
      {
        target: DISPENSER_ADDRESS,
        allowFailure: true,
        callData: encodeFunctionData({
          abi: DISPENSER.abi,
          functionName: 'calculateStakingIncentives',
          args: [numClaimedEpochs, BigInt(chainId), target, states[i].bridgingDecimals],
        }),
      },
    ]),
  );

  const { result } = await simulateContract(wagmiConfig, {
    address: MULTICALL3_ADDRESS,
    abi: multicall3Abi,
    chainId: MAINNET_CHAIN_ID,
    functionName: 'aggregate3',
    args: [calls],
    account,
    blockNumber,
  });

  const callResults: readonly { success: boolean; returnData: Hex }[] = result;
  let callIndex = 0;
  return stakingTargets.map((targets, i) =>
    targets.map((target) => {
      const [cursorRead, checkpoint, calculation] = callResults.slice(callIndex, callIndex + 3);
      callIndex += 3;
      if (!cursorRead.success) {
        throw new Error(
          `Could not read the cursor of staking target ${target} on chain ${chainIds[i]}`,
        );
      }
      if (!checkpoint.success) {
        const reason = decodeCallRevert(VOTE_WEIGHTING.abi, checkpoint.returnData);
        throw new QuoteCallRevertedError('checkpointNominee', target, chainIds[i], reason);
      }
      if (!calculation.success) {
        const reason = decodeCallRevert(DISPENSER.abi, calculation.returnData);
        throw new QuoteCallRevertedError('calculateStakingIncentives', target, chainIds[i], reason);
      }
      const fromEpoch = Number(
        decodeFunctionResult({
          abi: DISPENSER.abi,
          functionName: 'mapLastClaimedStakingEpochs',
          data: cursorRead.returnData,
        }),
      );
      const [incentive, returnAmount, lastClaimedEpoch, , zeroWeightEpochs] = decodeFunctionResult({
        abi: DISPENSER.abi,
        functionName: 'calculateStakingIncentives',
        data: calculation.returnData,
      });
      return {
        incentive,
        returnAmount,
        fromEpoch,
        toEpoch: Number(lastClaimedEpoch),
        zeroWeightEpochs: zeroWeightEpochs.filter((e) => e !== BigInt(0)).map(Number),
      };
    }),
  );
};

/**
 * A batch claim marks each zero-weight epoch refunded before the next target is calculated, so
 * only the first target (in chain, then target, order) returns it; the view quotes above count it
 * for every target. The duplicates' amounts are read and taken off, as the contract would.
 */
const dedupeZeroWeightReturns = async (quotes: TargetQuote[][], blockNumber?: bigint) => {
  const seen = new Set<number>();
  const duplicates: { chain: number; target: number; epoch: number }[] = [];
  quotes.forEach((chain, c) =>
    chain.forEach((quote, t) =>
      quote.zeroWeightEpochs.forEach((epoch) => {
        if (seen.has(epoch)) duplicates.push({ chain: c, target: t, epoch });
        else seen.add(epoch);
      }),
    ),
  );
  if (duplicates.length === 0) return quotes;
  const points = await readContracts(wagmiConfig, {
    allowFailure: false,
    blockNumber,
    contracts: duplicates.map(({ epoch }) => ({
      address: TOKENOMICS_ADDRESS,
      abi: TOKENOMICS.abi,
      chainId: MAINNET_CHAIN_ID,
      functionName: 'mapEpochStakingPoints' as const,
      args: [BigInt(epoch)] as const,
    })),
  });
  const next = quotes.map((chain) => chain.map((quote) => ({ ...quote })));
  duplicates.forEach(({ chain, target }, i) => {
    const [stakingIncentive] = points[i] as readonly [bigint, ...unknown[]];
    next[chain][target].returnAmount -= BigInt(stakingIncentive);
  });
  return next;
};

/**
 * Quotes each chain of a batch. The Dispenser reverts with `WrongAmount(value, 0)` for a chain
 * that sends no message, so only Orbit chains with a positive incentive attach value: the message
 * cost always, and the token cost only when fresh OLAS is bridged.
 */
export const quoteChainClaims = async (
  batch: ClaimBatch,
  account: Address,
  numClaimedEpochs: bigint,
  blockNumber?: bigint,
): Promise<ChainClaimQuote[]> => {
  const [chainIds, stakingTargets] = batch;
  const states = await readChainStates(chainIds, blockNumber);
  const targetQuotes = await dedupeZeroWeightReturns(
    await readTargetQuotes(batch, states, account, numClaimedEpochs, blockNumber),
    blockNumber,
  );
  const incentives = targetQuotes.map((chain) => chain.map((q) => q.incentive));

  return Promise.all(
    chainIds.map(async (chainId, i): Promise<ChainClaimQuote> => {
      const targets = stakingTargets[i];
      const sending = targets
        .map((target, j) => ({ target, amount: incentives[i][j] }))
        .filter(({ amount }) => amount > BigInt(0));
      const chainIncentive = incentives[i].reduce((sum, incentive) => sum + incentive, BigInt(0));
      const base = {
        chainId,
        targets,
        incentives: incentives[i],
        returns: targetQuotes[i].map((q) => q.returnAmount),
        fromEpochs: targetQuotes[i].map((q) => q.fromEpoch),
        toEpochs: targetQuotes[i].map((q) => q.toEpoch),
        withheldUsed:
          chainIncentive < states[i].withheldAmount ? chainIncentive : states[i].withheldAmount,
      };
      if (sending.length === 0) {
        return { ...base, sendsMessage: false, value: 0n, bridgePayload: '0x' };
      }
      if (!isOrbitChainId(chainId)) {
        return { ...base, sendsMessage: true, value: BigInt(0), bridgePayload: '0x' };
      }

      const { bridgePayload, messageCost, tokenCost } = await getArbitrumBridgePayload(
        sending,
        chainId,
        states[i].processor,
      ).catch((error: unknown) => {
        // The bridge estimate's L1 and L2 RPCs can fail too; name the chain, as the other quote errors do.
        throw new Error(
          `Could not quote the bridge for chain ${chainId}: ${getErrorMessage(error)}`,
          {
            cause: error,
          },
        );
      });
      // The Dispenser bridges fresh OLAS only for what the chain's withheld OLAS does not cover.
      const total = incentives[i].reduce((sum, incentive) => sum + incentive, BigInt(0));
      const sendsTokens = total > states[i].withheldAmount;
      return {
        ...base,
        sendsMessage: true,
        bridgePayload,
        value: messageCost + (sendsTokens ? tokenCost : BigInt(0)),
      };
    }),
  );
};

/**
 * Quotes the batch and simulates the wallet request against the same mainnet block. The
 * signing flow rechecks live cursors after preparation because the contract uses them at execution.
 */
export const prepareClaim = async (
  batch: ClaimBatch,
  account: Address,
  numClaimedEpochs: bigint,
) => {
  const { number: blockNumber } = await getBlock(wagmiConfig, {
    chainId: MAINNET_CHAIN_ID,
    blockTag: 'latest',
  });
  const quotes = await quoteChainClaims(batch, account, numClaimedEpochs, blockNumber);
  const params = {
    ...dispenserParams,
    functionName: 'claimStakingIncentivesBatch' as const,
    args: [
      numClaimedEpochs,
      quotes.map(({ chainId }) => BigInt(chainId)),
      quotes.map(({ targets }) => targets),
      quotes.map(({ bridgePayload }) => bridgePayload),
      quotes.map(({ value }) => value),
    ] as const,
    value: quotes.reduce((sum, { value }) => sum + value, BigInt(0)),
    account,
  };
  const simulation = { ...params, blockNumber };
  await simulateContract(wagmiConfig, simulation);
  const gas = await estimateGasWithBuffer(wagmiConfig, simulation);
  // An upper bound for the gas fee, shown before signing; the wallet sets the final fee.
  const maxFeePerGas = await estimateFeesPerGas(wagmiConfig, { chainId: MAINNET_CHAIN_ID })
    .then((fees) => fees.maxFeePerGas ?? null)
    .catch((error: unknown) => {
      console.error('Could not estimate the gas fee', error);
      return null;
    });
  const fees: PreparedFees = {
    value: params.value,
    gas,
    maxFeePerGas,
    maxGasCost: maxFeePerGas === null ? null : gas * maxFeePerGas,
  };
  return { quotes, batch, numClaimedEpochs, fees, request: { ...params, gas } };
};

/** Fails closed if any target's cursor changed between preparation and wallet dispatch. */
export const areClaimCursorsCurrent = async (
  quotes: ChainClaimQuote[],
  blockNumber?: bigint,
): Promise<boolean> => {
  const targets = quotes.flatMap(({ chainId, targets, fromEpochs }) =>
    targets.map((target, i) => ({
      hash: getNomineeHash(target, chainId) as Hex,
      expectedCursor: BigInt(fromEpochs[i]),
    })),
  );
  if (targets.length === 0) return false;
  const cursors = await readContracts(wagmiConfig, {
    allowFailure: false,
    ...(blockNumber === undefined ? { blockTag: 'latest' } : { blockNumber }),
    contracts: targets.map(({ hash }) => ({
      ...dispenserParams,
      functionName: 'mapLastClaimedStakingEpochs' as const,
      args: [hash] as const,
    })),
  });
  return targets.every(({ expectedCursor }, i) => cursors[i] === expectedCursor);
};

export type PreparedFees = {
  /** ETH attached for Orbit bridge messages (and fresh-OLAS token bridging). */
  value: bigint;
  gas: bigint;
  maxFeePerGas: bigint | null;
  /** `gas × maxFeePerGas`; null when the fee could not be estimated. */
  maxGasCost: bigint | null;
};

/** A contract revert, as opposed to an RPC, network or wallet failure. */
export const isContractRevert = (error: unknown) =>
  error instanceof QuoteCallRevertedError || findContractRevert(error) !== null;

/** The decoded custom revert, e.g. `WrongAmount(1, 0)`, so an unrelated revert says what failed. */
const getRevertReason = (error: unknown) => {
  const revert = findContractRevert(error);
  // viem's shortMessage already carries `reason`, set for an Error(string) or a Panic.
  if (!revert?.data || revert.reason) return null;
  return formatRevert(revert.data);
};

/** A mined claim's outcome: `null` when it claimed, else why it did not. */
export const getUnclaimedReason = (
  receipt: Pick<TransactionReceipt, 'status'>,
  replacedReason?: ReplacementReason,
): ClaimError | null => {
  if (replacedReason === 'cancelled') return { kind: 'wallet-rejected' };
  if (replacedReason === 'replaced' || receipt.status === 'reverted') {
    return { kind: 'reverted-after-simulation' };
  }
  return null;
};

export const toClaimError = (error: unknown): ClaimError => {
  if (findInErrorChain(error, UserRejectedRequestError) !== null)
    return { kind: 'wallet-rejected' };
  const revertReason = getRevertReason(error);
  const message = getErrorMessage(error);
  return { kind: 'other', message: revertReason ? `${message} ${revertReason}` : message };
};
