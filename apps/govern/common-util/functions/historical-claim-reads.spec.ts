import {
  type Address,
  type Hex,
  decodeFunctionData,
  encodeAbiParameters,
  encodeFunctionResult,
  keccak256,
  zeroHash,
} from 'viem';

import { DISPENSER } from 'libs/util-contracts/src/lib/abiAndAddresses';

import { getNomineeHash } from 'common-util/functions/nominee-hash';

import {
  CURSOR_MAPPING_SLOT,
  QUOTE_CHUNK_EPOCHS,
  boundOf,
  cursorSlotOf,
  effectsFromPrefixes,
  isClaimable,
  readClaimCandidates,
  readTargetHistories,
  type ClaimCandidate,
} from './historical-claim-reads';

const mockReadContracts = jest.fn();
const mockSimulateContract = jest.fn();
jest.mock('@wagmi/core', () => ({
  readContract: jest.fn(),
  readContracts: (...args: unknown[]) => mockReadContracts(...args),
  simulateContract: (...args: unknown[]) => mockSimulateContract(...args),
}));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));
const mockReadChainStates = jest.fn();
jest.mock('./staking-incentives-claim', () => ({
  readChainStates: (...args: unknown[]) => mockReadChainStates(...args),
}));

const ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const T1 = `0x${'0'.repeat(24)}${'1'.repeat(40)}` as Hex;
const T2 = `0x${'0'.repeat(24)}${'2'.repeat(40)}` as Hex;
const RETAINER = `0x${'0'.repeat(60)}dead` as Hex;
const E = BigInt(10) ** BigInt(18);

const candidate = (overrides: Partial<ClaimCandidate> = {}): ClaimCandidate => ({
  target: T1,
  chainId: 100,
  cursor: 40,
  removedEpoch: 0,
  isRemoved: false,
  ...overrides,
});

type Override = { stateDiff: { slot: Hex; value: Hex }[] }[] | undefined;

/**
 * A Dispenser that answers the cursor read and calculateStakingIncentives(n) from per-epoch
 * [incentive, return], starting at the stored cursor or, when the call overrides the cursor
 * slot (and `ignoreOverride` is not set), at the overridden epoch.
 */
const dispenserFor = (
  cursor: number,
  perEpoch: [bigint, bigint][],
  options: {
    revertAt?: number;
    zeroWeight?: number[];
    checkpointFails?: boolean;
    ignoreOverride?: boolean;
  } = {},
) => {
  mockSimulateContract.mockImplementation(
    async (
      _config: unknown,
      { args: [calls], stateOverride }: { args: [{ callData: Hex }[]]; stateOverride: Override },
    ) => {
      const overridden = stateOverride?.[0]?.stateDiff?.[0]?.value;
      const start =
        overridden !== undefined && !options.ignoreOverride ? Number(BigInt(overridden)) : cursor;
      return {
        result: calls.map((call, i) => {
          if (i === 0) {
            return {
              success: true,
              returnData: encodeFunctionResult({
                abi: DISPENSER.abi,
                functionName: 'mapLastClaimedStakingEpochs',
                result: BigInt(start),
              }),
            };
          }
          if (i === 1) return { success: !options.checkpointFails, returnData: '0x' };
          const { args } = decodeFunctionData({ abi: DISPENSER.abi, data: call.callData });
          const n = Number((args as readonly bigint[])[0]);
          if (options.revertAt !== undefined && start + n > options.revertAt) {
            return { success: false, returnData: '0x' };
          }
          const slice = perEpoch.slice(start - cursor, start - cursor + n);
          const zeroWeight = Array.from({ length: n }, (_, j) =>
            options.zeroWeight?.includes(start + j) ? BigInt(start + j) : BigInt(0),
          );
          return {
            success: true,
            returnData: encodeFunctionResult({
              abi: DISPENSER.abi,
              functionName: 'calculateStakingIncentives',
              result: [
                slice.reduce((sum, [inc]) => sum + inc, BigInt(0)),
                slice.reduce((sum, [, ret]) => sum + ret, BigInt(0)),
                BigInt(start + n),
                zeroHash,
                zeroWeight,
              ],
            }),
          };
        }),
      };
    },
  );
};

beforeEach(() => {
  jest.clearAllMocks();
  mockReadChainStates.mockResolvedValue([
    { processor: '0x1', bridgingDecimals: BigInt(18), withheldAmount: BigInt(0) },
  ]);
});

describe('bounds', () => {
  it('bounds a removed nominee by its removal epoch, others by the current epoch', () => {
    expect(boundOf({ removedEpoch: 0 }, 53)).toBe(53);
    expect(boundOf({ removedEpoch: 45 }, 53)).toBe(45);
    // Removed in the ongoing epoch: still bounded by the current epoch.
    expect(boundOf({ removedEpoch: 60 }, 53)).toBe(53);
  });

  it('treats cursor 0 and a cursor at the bound as not claimable', () => {
    expect(isClaimable(candidate({ cursor: 0 }), 53)).toBe(false);
    expect(isClaimable(candidate({ cursor: 53 }), 53)).toBe(false);
    expect(isClaimable(candidate({ cursor: 45, removedEpoch: 45 }), 53)).toBe(false);
    expect(isClaimable(candidate({ cursor: 44, removedEpoch: 45 }), 53)).toBe(true);
  });
});

describe('effectsFromPrefixes', () => {
  it('turns cumulative quotes into per-epoch effects and flags zero-weight epochs', () => {
    const effects = effectsFromPrefixes(40, [
      { incentive: BigInt(0), returnAmount: BigInt(0), zeroWeightEpochs: [BigInt(0)] },
      { incentive: BigInt(0), returnAmount: BigInt(9), zeroWeightEpochs: [BigInt(0), BigInt(41)] },
      {
        incentive: BigInt(5),
        returnAmount: BigInt(10),
        zeroWeightEpochs: [BigInt(0), BigInt(41), BigInt(0)],
      },
    ]);
    expect(effects).toEqual([
      { epoch: 40, incentive: BigInt(0), returnAmount: BigInt(0), zeroWeight: false },
      { epoch: 41, incentive: BigInt(0), returnAmount: BigInt(9), zeroWeight: true },
      { epoch: 42, incentive: BigInt(5), returnAmount: BigInt(1), zeroWeight: false },
    ]);
  });
});

describe('readClaimCandidates', () => {
  it('includes removed nominees, skips the retainer and the zero placeholder, reads cursors', async () => {
    mockReadContracts
      .mockResolvedValueOnce([
        [
          { account: RETAINER, chainId: BigInt(1) },
          { account: T1, chainId: BigInt(100) },
        ],
        [
          { account: zeroHash, chainId: BigInt(0) },
          { account: T2, chainId: BigInt(137) },
        ],
        RETAINER,
      ])
      .mockResolvedValueOnce([BigInt(40), BigInt(0), BigInt(38), BigInt(45)]);

    await expect(readClaimCandidates()).resolves.toEqual([
      { target: T1, chainId: 100, cursor: 40, removedEpoch: 0, isRemoved: false },
      { target: T2, chainId: 137, cursor: 38, removedEpoch: 45, isRemoved: true },
    ]);
  });

  it('propagates a failed read instead of returning an empty list', async () => {
    mockReadContracts.mockRejectedValueOnce(new Error('RPC down'));
    await expect(readClaimCandidates()).rejects.toThrow('RPC down');
  });
});

describe('readTargetHistories', () => {
  it('quotes each epoch from the cursor to the bound with historical prefixes', async () => {
    dispenserFor(40, [
      [BigInt(0), BigInt(0)],
      [BigInt(0), BigInt(0)],
      [BigInt(5) * E, E],
    ]);
    const {
      histories: [history],
    } = await readTargetHistories([candidate()], 43, ACCOUNT);

    expect(history).toMatchObject({ target: T1, cursor: 40, bound: 43 });
    expect(history.incompleteReason).toBeUndefined();
    expect(history.epochs.map((e) => [e.epoch, e.incentive, e.returnAmount])).toEqual([
      [40, BigInt(0), BigInt(0)],
      [41, BigInt(0), BigInt(0)],
      [42, BigInt(5) * E, E],
    ]);
    // One simulated call: cursor read, checkpoint, then calculateStakingIncentives(1..3).
    const [, { args }] = mockSimulateContract.mock.calls[0];
    expect(args[0]).toHaveLength(5);
  });

  it('reuses an unchanged historical quote across refreshes and re-quotes moved cursors', async () => {
    dispenserFor(40, [
      [1n, 0n],
      [2n, 0n],
    ]);
    const initial = await readTargetHistories([candidate()], 42, ACCOUNT);
    const start = mockSimulateContract.mock.calls.length;

    const reused = await readTargetHistories([candidate()], 42, ACCOUNT, initial.histories);
    expect(reused.histories[0]).toBe(initial.histories[0]);
    expect(mockSimulateContract).toHaveBeenCalledTimes(start);

    dispenserFor(41, [[2n, 0n]]);
    const moved = await readTargetHistories(
      [candidate({ cursor: 41 })],
      42,
      ACCOUNT,
      initial.histories,
    );
    expect(moved.histories[0]).toMatchObject({ cursor: 41 });
    expect(mockSimulateContract).toHaveBeenCalledTimes(start + 1);
  });

  it('re-quotes zero-weight refunds because another nominee can process them', async () => {
    dispenserFor(40, [[0n, 3n]], { zeroWeight: [40] });
    const before = await readTargetHistories([candidate()], 41, ACCOUNT);
    dispenserFor(40, [[0n, 0n]]);
    const after = await readTargetHistories([candidate()], 41, ACCOUNT, before.histories);
    expect(mockSimulateContract).toHaveBeenCalledTimes(2);
    expect(after.histories[0].epochs[0].returnAmount).toBe(0n);
  });

  it('stops a removed nominee at its removal epoch', async () => {
    dispenserFor(38, [
      [BigInt(0), BigInt(0)],
      [BigInt(4), BigInt(0)],
    ]);
    const {
      histories: [history],
    } = await readTargetHistories(
      [candidate({ cursor: 38, removedEpoch: 40, isRemoved: true })],
      53,
      ACCOUNT,
    );
    expect(history.bound).toBe(40);
    expect(history.epochs).toHaveLength(2);
    expect(history.incompleteReason).toBeUndefined();
  });

  it('keeps the quoted epochs and marks the rest unverified when a later quote reverts', async () => {
    dispenserFor(
      40,
      [
        [BigInt(1), BigInt(0)],
        [BigInt(2), BigInt(0)],
        [BigInt(3), BigInt(0)],
      ],
      {
        revertAt: 42,
      },
    );
    const {
      histories: [history],
    } = await readTargetHistories([candidate()], 43, ACCOUNT);
    expect(history.epochs).toHaveLength(2);
    expect(history.incompleteReason).toMatch(/reverted at epoch 42\. Quoted 2 of 3/);
  });

  it('returns an unverified empty history when the checkpoint reverts', async () => {
    dispenserFor(40, [[BigInt(1), BigInt(0)]], { checkpointFails: true });
    const {
      histories: [history],
    } = await readTargetHistories([candidate()], 41, ACCOUNT);
    expect(history.epochs).toEqual([]);
    expect(history.incompleteReason).toMatch(/checkpointNominee reverted/);
  });

  it('returns an unverified empty history when the quote call itself fails', async () => {
    mockSimulateContract.mockRejectedValue(new Error('gas limit'));
    const {
      histories: [history],
    } = await readTargetHistories([candidate()], 41, ACCOUNT);
    expect(history.epochs).toEqual([]);
    expect(history.incompleteReason).toMatch(/could not be read: gas limit/);
  });

  it("marks a chain whose deposit processor can't be read as unverified, not as empty", async () => {
    mockReadChainStates.mockRejectedValue(new Error('No deposit processor is registered'));
    const {
      histories: [history],
    } = await readTargetHistories([candidate()], 41, ACCOUNT);
    expect(history.epochs).toEqual([]);
    expect(history.incompleteReason).toMatch(/Chain 100 could not be quoted/);
    expect(mockSimulateContract).not.toHaveBeenCalled();
  });

  it('quotes a long history in full, overriding the cursor for each later chunk', async () => {
    const range = 2 * QUOTE_CHUNK_EPOCHS + 5;
    const perEpoch = Array.from(
      { length: range },
      (_, i) => [BigInt(i % 7 === 0 ? 1 : 0), BigInt(0)] as [bigint, bigint],
    );
    dispenserFor(10, perEpoch);

    const {
      histories: [history],
    } = await readTargetHistories([candidate({ cursor: 10 })], 10 + range, ACCOUNT);

    expect(history.incompleteReason).toBeUndefined();
    expect(history.epochs).toHaveLength(range);
    expect(history.epochs.map((e) => e.incentive)).toEqual(perEpoch.map(([inc]) => inc));
    const calls = mockSimulateContract.mock.calls.map(([, params]) => params);
    expect(calls).toHaveLength(3);
    expect(calls[0].stateOverride).toBeUndefined();
    const slot = cursorSlotOf(getNomineeHash(T1, 100) as Hex);
    expect(calls[1].stateOverride).toEqual([
      expect.objectContaining({ stateDiff: [{ slot, value: expect.any(String) }] }),
    ]);
    expect(Number(BigInt(calls[1].stateOverride[0].stateDiff[0].value))).toBe(
      10 + QUOTE_CHUNK_EPOCHS,
    );
    expect(Number(BigInt(calls[2].stateOverride[0].stateDiff[0].value))).toBe(
      10 + 2 * QUOTE_CHUNK_EPOCHS,
    );
  });

  it('marks a target unverified when the RPC ignores the cursor override', async () => {
    const range = QUOTE_CHUNK_EPOCHS + 3;
    dispenserFor(
      10,
      Array.from({ length: range }, () => [BigInt(1), BigInt(0)] as [bigint, bigint]),
      { ignoreOverride: true },
    );
    const {
      histories: [history],
    } = await readTargetHistories([candidate({ cursor: 10 })], 10 + range, ACCOUNT);
    expect(history.epochs).toHaveLength(QUOTE_CHUNK_EPOCHS);
    expect(history.incompleteReason).toMatch(/did not apply the cursor override/);
  });

  it('derives the cursor slot of the verified storage layout (mapping at slot 5)', () => {
    const hash = getNomineeHash(T1, 100) as Hex;
    expect(CURSOR_MAPPING_SLOT).toBe(BigInt(5));
    expect(cursorSlotOf(hash)).toBe(
      keccak256(encodeAbiParameters([{ type: 'bytes32' }, { type: 'uint256' }], [hash, BigInt(5)])),
    );
  });

  it('returns the withheld OLAS of each quoted chain', async () => {
    mockReadChainStates.mockResolvedValue([
      { processor: '0x1', bridgingDecimals: BigInt(18), withheldAmount: BigInt(9) },
    ]);
    dispenserFor(40, [[BigInt(1), BigInt(0)]]);
    const { withheldByChain } = await readTargetHistories([candidate()], 41, ACCOUNT);
    expect(withheldByChain).toEqual({ 100: BigInt(9) });
  });

  it('skips candidates with nothing to claim without reading them', async () => {
    const { histories } = await readTargetHistories([candidate({ cursor: 53 })], 53, ACCOUNT);
    expect(histories).toEqual([]);
    expect(mockSimulateContract).not.toHaveBeenCalled();
  });
});
