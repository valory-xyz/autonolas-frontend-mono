import { type Address, type Hex, decodeFunctionData, encodeFunctionResult, zeroHash } from 'viem';

import { DISPENSER } from 'libs/util-contracts/src/lib/abiAndAddresses';

import {
  MAX_QUOTED_EPOCHS,
  boundOf,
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

/** A Dispenser that answers calculateStakingIncentives(n) from per-epoch [incentive, return]. */
const dispenserFor = (
  cursor: number,
  perEpoch: [bigint, bigint][],
  options: { revertFrom?: number; zeroWeight?: number[]; checkpointFails?: boolean } = {},
) => {
  mockSimulateContract.mockImplementation(
    async (_config: unknown, { args: [calls] }: { args: [{ callData: Hex }[]] }) => ({
      result: calls.map((call, i) => {
        if (i === 0) return { success: !options.checkpointFails, returnData: '0x' };
        const { args } = decodeFunctionData({ abi: DISPENSER.abi, data: call.callData });
        const n = Number((args as readonly bigint[])[0]);
        if (options.revertFrom !== undefined && n >= options.revertFrom) {
          return { success: false, returnData: '0x' };
        }
        const slice = perEpoch.slice(0, n);
        const zeroWeight = Array.from({ length: n }, (_, j) =>
          options.zeroWeight?.includes(cursor + j) ? BigInt(cursor + j) : BigInt(0),
        );
        return {
          success: true,
          returnData: encodeFunctionResult({
            abi: DISPENSER.abi,
            functionName: 'calculateStakingIncentives',
            result: [
              slice.reduce((s, [inc]) => s + inc, BigInt(0)),
              slice.reduce((s, [, ret]) => s + ret, BigInt(0)),
              BigInt(cursor + n),
              zeroHash,
              zeroWeight,
            ],
          }),
        };
      }),
    }),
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
    const [history] = await readTargetHistories([candidate()], 43, ACCOUNT);

    expect(history).toMatchObject({ target: T1, cursor: 40, bound: 43 });
    expect(history.incompleteReason).toBeUndefined();
    expect(history.epochs.map((e) => [e.epoch, e.incentive, e.returnAmount])).toEqual([
      [40, BigInt(0), BigInt(0)],
      [41, BigInt(0), BigInt(0)],
      [42, BigInt(5) * E, E],
    ]);
    // One simulated call: checkpoint, then calculateStakingIncentives(1..3).
    const [, { args }] = mockSimulateContract.mock.calls[0];
    expect(args[0]).toHaveLength(4);
  });

  it('stops a removed nominee at its removal epoch', async () => {
    dispenserFor(38, [
      [BigInt(0), BigInt(0)],
      [BigInt(4), BigInt(0)],
    ]);
    const [history] = await readTargetHistories(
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
        revertFrom: 3,
      },
    );
    const [history] = await readTargetHistories([candidate()], 43, ACCOUNT);
    expect(history.epochs).toHaveLength(2);
    expect(history.incompleteReason).toMatch(/reverted after 2 of 3/);
  });

  it('returns an unverified empty history when the checkpoint reverts', async () => {
    dispenserFor(40, [[BigInt(1), BigInt(0)]], { checkpointFails: true });
    const [history] = await readTargetHistories([candidate()], 41, ACCOUNT);
    expect(history.epochs).toEqual([]);
    expect(history.incompleteReason).toMatch(/checkpointNominee reverted/);
  });

  it('returns an unverified empty history when the quote call itself fails', async () => {
    mockSimulateContract.mockRejectedValue(new Error('gas limit'));
    const [history] = await readTargetHistories([candidate()], 41, ACCOUNT);
    expect(history.epochs).toEqual([]);
    expect(history.incompleteReason).toMatch(/could not be read: gas limit/);
  });

  it("marks a chain whose deposit processor can't be read as unverified, not as empty", async () => {
    mockReadChainStates.mockRejectedValue(new Error('No deposit processor is registered'));
    const [history] = await readTargetHistories([candidate()], 41, ACCOUNT);
    expect(history.epochs).toEqual([]);
    expect(history.incompleteReason).toMatch(/Chain 100 could not be quoted/);
    expect(mockSimulateContract).not.toHaveBeenCalled();
  });

  it(`quotes at most ${MAX_QUOTED_EPOCHS} epochs and says the rest are not quoted`, async () => {
    const range = MAX_QUOTED_EPOCHS + 4;
    dispenserFor(
      10,
      Array.from({ length: range }, () => [BigInt(1), BigInt(0)] as [bigint, bigint]),
    );
    const [history] = await readTargetHistories([candidate({ cursor: 10 })], 10 + range, ACCOUNT);
    expect(history.epochs).toHaveLength(MAX_QUOTED_EPOCHS);
    expect(history.incompleteReason).toMatch(new RegExp(`first ${MAX_QUOTED_EPOCHS} of ${range}`));
  });

  it('skips candidates with nothing to claim without reading them', async () => {
    const histories = await readTargetHistories([candidate({ cursor: 53 })], 53, ACCOUNT);
    expect(histories).toEqual([]);
    expect(mockSimulateContract).not.toHaveBeenCalled();
  });
});
