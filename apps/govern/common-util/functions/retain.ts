import { readContracts, simulateContract } from '@wagmi/core';
import {
  type Address,
  type Hex,
  type TransactionReceipt,
  decodeFunctionResult,
  encodeFunctionData,
  isAddressEqual,
  multicall3Abi,
  parseAbi,
  parseEventLogs,
} from 'viem';
import { mainnet } from 'viem/chains';

import { DISPENSER, TOKENOMICS, VOTE_WEIGHTING } from 'libs/util-contracts/src/lib/abiAndAddresses';
import { estimateGasWithBuffer } from 'libs/util-functions/src/lib/estimateGasWithBuffer';

import { DISPENSER_ADDRESS, VOTE_WEIGHTING_ADDRESS } from 'common-util/constants/addresses';
import { MAINNET_CHAIN_ID } from 'common-util/constants/chains';
import { wagmiConfig } from 'common-util/config/wagmi';

import { MAX_QUOTED_EPOCHS } from './historical-claim-reads';

/**
 * `Dispenser.retain()` (new Dispenser, verified source) returns the retainer's share of staking
 * inflation for the epochs `[cursor, min(cursor + maxNumClaimingEpochs, epochCounter))`, where
 * `cursor = mapLastClaimedStakingEpochs(retainerHash)`. Per epoch, skipping epochs already refunded
 * for zero total weight: `stakingIncentive * retainerWeight`, or `stakingIncentive * 1e18` when the
 * total weight is zero; the sum is divided by 1e18 once per call and sent to
 * `Tokenomics.refundFromStaking`.
 *
 * It has no pause check. It reverts when the retainer has no cursor (`ZeroValue`), when the cursor
 * is the current epoch (`Overflow`: nothing to retain), when VoteWeighting cannot checkpoint the
 * retainer, and, for a non-zero return, when Tokenomics does not take refunds from this Dispenser
 * (`ManagerOnly`), which is the case until the protocol is activated.
 */

const ONE = BigInt(10) ** BigInt(18);
const ZERO = BigInt(0);
const MULTICALL3_ADDRESS = mainnet.contracts.multicall3.address;
const RETAINER_CHAIN_ID = BigInt(mainnet.id);
const CHECKPOINT_NOMINEE_ABI = parseAbi([
  'function checkpointNominee(bytes32 account, uint256 chainId)',
]);
const dispenserParams = {
  address: DISPENSER_ADDRESS,
  abi: DISPENSER.abi,
  chainId: MAINNET_CHAIN_ID,
} as const;
const tokenomicsParams = {
  address: (TOKENOMICS.addresses as Record<number, Address>)[mainnet.id],
  abi: TOKENOMICS.abi,
  chainId: MAINNET_CHAIN_ID,
} as const;

export type RetainEpoch = {
  epoch: number;
  stakingIncentive: bigint;
  /** `mapZeroWeightEpochRefunded`: already returned, skipped by `retain()`. */
  refunded: boolean;
  weight: bigint;
  totalWeight: bigint;
};

export type RetainState = {
  cursor: number;
  epochCounter: number;
  maxNumClaimingEpochs: number;
  retainer: Hex;
  /** `Tokenomics.dispenser()`: only that Dispenser's refunds are accepted. */
  tokenomicsDispenser: Address;
  /** Epochs from the cursor, quoted up to `MAX_QUOTED_EPOCHS`. */
  epochs: RetainEpoch[];
};

/** The return of one `retain()` over `epochs`, with the contract's rounding. */
export const computeRetainReturn = (epochs: RetainEpoch[]) => {
  let total = ZERO;
  epochs.forEach((e) => {
    if (e.refunded) return;
    total += e.totalWeight === ZERO ? e.stakingIncentive * ONE : e.stakingIncentive * e.weight;
  });
  return total / ONE;
};

export type RetainTransaction = { fromEpoch: number; toEpoch: number; expectedReturn: bigint };

export type RetainPreview = {
  /** Eligible range `[fromEpoch, toEpoch)`. */
  fromEpoch: number;
  toEpoch: number;
  epochsPerTransaction: number;
  transactions: RetainTransaction[];
  totalReturn: bigint;
  /** False when the range is longer than the quoted epochs. */
  isComplete: boolean;
};

export const previewRetain = (state: RetainState): RetainPreview => {
  const fromEpoch = state.cursor;
  const toEpoch = Math.max(state.cursor, state.epochCounter);
  const window = state.maxNumClaimingEpochs;
  const transactions: RetainTransaction[] = [];
  for (let start = fromEpoch; start < toEpoch && window > 0; start += window) {
    const end = Math.min(start + window, toEpoch);
    const epochs = state.epochs.filter((e) => e.epoch >= start && e.epoch < end);
    if (epochs.length < end - start) break;
    transactions.push({
      fromEpoch: start,
      toEpoch: end,
      expectedReturn: computeRetainReturn(epochs),
    });
  }
  const covered = transactions.length ? transactions[transactions.length - 1].toEpoch : fromEpoch;
  return {
    fromEpoch,
    toEpoch,
    epochsPerTransaction: window,
    transactions,
    totalReturn: transactions.reduce((s, t) => s + t.expectedReturn, ZERO),
    isComplete: covered === toEpoch,
  };
};

export const UNVERIFIED_MESSAGE = 'Unable to verify availability';

export type RetainAvailability =
  | { status: 'available' }
  | { status: 'unavailable'; reason: string }
  | { status: 'unverified'; reason: string };

/** `retain()`'s own preconditions; deliberately no pause check, as the contract has none. */
export const getRetainAvailability = (
  state: RetainState | undefined,
  readError: unknown,
): RetainAvailability => {
  if (readError || !state) {
    return {
      status: 'unverified',
      reason: `${UNVERIFIED_MESSAGE}: the retainer's state could not be read.`,
    };
  }
  if (!Number.isInteger(state.maxNumClaimingEpochs) || state.maxNumClaimingEpochs < 1) {
    return { status: 'unverified', reason: `${UNVERIFIED_MESSAGE}: invalid maxNumClaimingEpochs.` };
  }
  if (state.cursor === 0) {
    return {
      status: 'unavailable',
      reason:
        'The retainer has no claim cursor on this Dispenser yet, so retain() would revert. This is expected until the protocol is activated.',
    };
  }
  if (state.cursor >= state.epochCounter) {
    return {
      status: 'unavailable',
      reason: `Nothing to retain: every finished epoch is processed. Epoch ${state.epochCounter} is still running.`,
    };
  }
  const preview = previewRetain(state);
  const next = preview.transactions[0];
  if (!next) {
    return {
      status: 'unverified',
      reason: `${UNVERIFIED_MESSAGE}: the next epochs could not be quoted.`,
    };
  }
  if (next.expectedReturn > ZERO && !isAddressEqual(state.tokenomicsDispenser, DISPENSER_ADDRESS)) {
    return {
      status: 'unavailable',
      reason:
        'Protocol activation pending: Tokenomics does not take returns from this Dispenser yet, so retain() would revert.',
    };
  }
  return { status: 'available' };
};

/** Reads the retainer cursor, the limit, and each unprocessed epoch's data and weights. */
export const readRetainState = async (account: Address): Promise<RetainState> => {
  const [retainerHash, retainer, maxNumClaimingEpochs, epochCounter, tokenomicsDispenser] =
    await readContracts(wagmiConfig, {
      allowFailure: false,
      contracts: [
        { ...dispenserParams, functionName: 'retainerHash' },
        { ...dispenserParams, functionName: 'retainer' },
        { ...dispenserParams, functionName: 'maxNumClaimingEpochs' },
        { ...tokenomicsParams, functionName: 'epochCounter' },
        { ...tokenomicsParams, functionName: 'dispenser' },
      ],
    });
  const [cursorRead] = await readContracts(wagmiConfig, {
    allowFailure: false,
    contracts: [
      {
        ...dispenserParams,
        functionName: 'mapLastClaimedStakingEpochs',
        args: [retainerHash as Hex],
      },
    ],
  });
  const cursor = Number(cursorRead);
  const counter = Number(epochCounter);
  const base = {
    cursor,
    epochCounter: counter,
    maxNumClaimingEpochs: Number(maxNumClaimingEpochs),
    retainer: retainer as Hex,
    tokenomicsDispenser: tokenomicsDispenser as Address,
  };
  if (cursor === 0 || cursor >= counter) return { ...base, epochs: [] };

  const epochNumbers = Array.from(
    { length: Math.min(counter - cursor, MAX_QUOTED_EPOCHS) },
    (_, i) => cursor + i,
  );
  const epochReads = await readContracts(wagmiConfig, {
    allowFailure: false,
    contracts: epochNumbers.flatMap((epoch) => [
      {
        ...tokenomicsParams,
        functionName: 'mapEpochStakingPoints' as const,
        args: [BigInt(epoch)],
      },
      { ...tokenomicsParams, functionName: 'getEpochEndTime' as const, args: [BigInt(epoch)] },
      {
        ...dispenserParams,
        functionName: 'mapZeroWeightEpochRefunded' as const,
        args: [BigInt(epoch)],
      },
    ]),
  });

  // Weights are read after a checkpoint, in one simulated call, as retain() checkpoints first.
  const endTimes = epochNumbers.map((_, i) => epochReads[3 * i + 1] as bigint);
  const { result } = await simulateContract(wagmiConfig, {
    address: MULTICALL3_ADDRESS,
    abi: multicall3Abi,
    chainId: MAINNET_CHAIN_ID,
    functionName: 'aggregate3',
    account,
    args: [
      [
        {
          target: VOTE_WEIGHTING_ADDRESS,
          allowFailure: false,
          callData: encodeFunctionData({
            abi: CHECKPOINT_NOMINEE_ABI,
            functionName: 'checkpointNominee',
            args: [retainer as Hex, RETAINER_CHAIN_ID],
          }),
        },
        ...endTimes.map((endTime) => ({
          target: VOTE_WEIGHTING_ADDRESS,
          allowFailure: false,
          callData: encodeFunctionData({
            abi: VOTE_WEIGHTING.abi,
            functionName: 'nomineeRelativeWeight',
            args: [retainer as Hex, RETAINER_CHAIN_ID, endTime],
          }),
        })),
      ],
    ],
  });
  const calls: readonly { success: boolean; returnData: Hex }[] = result;

  const epochs = epochNumbers.map((epoch, i): RetainEpoch => {
    const point = epochReads[3 * i] as readonly [bigint, ...unknown[]];
    const [weight, totalWeight] = decodeFunctionResult({
      abi: VOTE_WEIGHTING.abi,
      functionName: 'nomineeRelativeWeight',
      data: calls[i + 1].returnData,
    }) as readonly [bigint, bigint];
    return {
      epoch,
      stakingIncentive: BigInt(point[0]),
      refunded: Boolean(epochReads[3 * i + 2]),
      weight,
      totalWeight,
    };
  });
  return { ...base, epochs };
};

/** Simulates `retain()` as `account` and sizes its gas, right before the wallet opens. */
export const prepareRetain = async (account: Address) => {
  const params = { ...dispenserParams, functionName: 'retain' as const, account };
  const { request } = await simulateContract(wagmiConfig, params);
  const gas = await estimateGasWithBuffer(wagmiConfig, params);
  return { ...request, gas };
};

/** The `Retained` amount the Dispenser logged in `receipt`, or null if it logged none. */
export const getRetainedAmount = (receipt: Pick<TransactionReceipt, 'logs'>): bigint | null => {
  const [event] = parseEventLogs({
    abi: DISPENSER.abi,
    eventName: 'Retained',
    logs: receipt.logs.filter((log) => isAddressEqual(log.address, DISPENSER_ADDRESS)),
  });
  return event ? (event.args as { returnAmount: bigint }).returnAmount : null;
};
