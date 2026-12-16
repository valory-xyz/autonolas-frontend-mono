import {
  type Address,
  type Hex,
  encodeAbiParameters,
  encodeEventTopics,
  encodeFunctionResult,
} from 'viem';

import { DISPENSER, VOTE_WEIGHTING } from 'libs/util-contracts/src/lib/abiAndAddresses';

import { DISPENSER_ADDRESS } from 'common-util/constants/addresses';

import {
  type RetainEpoch,
  type RetainState,
  computeRetainReturn,
  getRetainAvailability,
  getRetainedAmount,
  prepareRetain,
  previewRetain,
  readRetainState,
} from './retain';

const mockReadContracts = jest.fn();
const mockSimulateContract = jest.fn();
jest.mock('@wagmi/core', () => ({
  readContracts: (...args: unknown[]) => mockReadContracts(...args),
  readContract: jest.fn(),
  simulateContract: (...args: unknown[]) => mockSimulateContract(...args),
}));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));
const mockEstimateGas = jest.fn();
jest.mock('libs/util-functions/src/lib/estimateGasWithBuffer', () => ({
  estimateGasWithBuffer: (...args: unknown[]) => mockEstimateGas(...args),
}));

const E = BigInt(10) ** BigInt(18);
const ACCOUNT: Address = '0x00000000000000000000000000000000000000aa';
const OTHER_DISPENSER: Address = '0x5650300fCBab43A0D7D02F8Cb5d0f039402593f0';
const RETAINER_HASH = `0x${'d'.repeat(64)}` as const;
const RETAINER = `0x${'0'.repeat(60)}dead` as Hex;

const epoch = (overrides: Partial<RetainEpoch> & Pick<RetainEpoch, 'epoch'>): RetainEpoch => ({
  stakingIncentive: BigInt(100) * E,
  refunded: false,
  weight: E / BigInt(4),
  totalWeight: BigInt(1000),
  ...overrides,
});

const state = (overrides: Partial<RetainState> = {}): RetainState => ({
  cursor: 50,
  epochCounter: 53,
  maxNumClaimingEpochs: 1,
  retainer: RETAINER,
  tokenomicsDispenser: DISPENSER_ADDRESS,
  epochs: [epoch({ epoch: 50 }), epoch({ epoch: 51 }), epoch({ epoch: 52 })],
  ...overrides,
});

beforeEach(() => jest.clearAllMocks());

describe('computeRetainReturn (mirrors Dispenser.retain)', () => {
  it('returns incentive × retainer weight per epoch, divided by 1e18 once', () => {
    expect(computeRetainReturn([epoch({ epoch: 50 })])).toBe(BigInt(25) * E);
  });

  it('returns the whole incentive of a zero-total-weight epoch', () => {
    expect(
      computeRetainReturn([epoch({ epoch: 50, totalWeight: BigInt(0), weight: BigInt(0) })]),
    ).toBe(BigInt(100) * E);
  });

  it('skips an epoch already refunded for zero weight', () => {
    expect(computeRetainReturn([epoch({ epoch: 50, refunded: true })])).toBe(BigInt(0));
  });

  it('rounds once over the whole call, not per epoch', () => {
    const tiny = { stakingIncentive: BigInt(1), weight: E / BigInt(2) };
    // 0.5 + 0.5 rounds to 1 over the call; per epoch it would be 0 + 0.
    expect(
      computeRetainReturn([epoch({ epoch: 50, ...tiny }), epoch({ epoch: 51, ...tiny })]),
    ).toBe(BigInt(1));
  });
});

describe('previewRetain', () => {
  it('shows the eligible range and one transaction per maxNumClaimingEpochs window', () => {
    const preview = previewRetain(state());
    expect(preview).toMatchObject({ fromEpoch: 50, toEpoch: 53, epochsPerTransaction: 1 });
    expect(preview.transactions.map((t) => [t.fromEpoch, t.toEpoch])).toEqual([
      [50, 51],
      [51, 52],
      [52, 53],
    ]);
    expect(preview.totalReturn).toBe(BigInt(75) * E);
    expect(preview.isComplete).toBe(true);
  });

  it('groups epochs by a larger live limit', () => {
    const preview = previewRetain(state({ maxNumClaimingEpochs: 2 }));
    expect(preview.transactions.map((t) => [t.fromEpoch, t.toEpoch, t.expectedReturn])).toEqual([
      [50, 52, BigInt(50) * E],
      [52, 53, BigInt(25) * E],
    ]);
  });

  it('is incomplete when the range runs past the quoted epochs', () => {
    const preview = previewRetain(state({ epochs: [epoch({ epoch: 50 })] }));
    expect(preview.transactions).toHaveLength(1);
    expect(preview.isComplete).toBe(false);
  });
});

describe('getRetainAvailability', () => {
  it('is unverified when the state could not be read', () => {
    expect(getRetainAvailability(undefined, new Error('RPC down'))).toEqual({
      status: 'unverified',
      reason: expect.stringContaining('Unable to verify availability'),
    });
  });

  it('is unverified when a later read fails, even with older state still cached', () => {
    expect(getRetainAvailability(state(), new Error('RPC down'))).toMatchObject({
      status: 'unverified',
    });
  });

  it('is unavailable while the retainer has no cursor on this Dispenser', () => {
    expect(getRetainAvailability(state({ cursor: 0, epochs: [] }), null)).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('no claim cursor'),
    });
  });

  it('is unavailable when every finished epoch is processed', () => {
    expect(getRetainAvailability(state({ cursor: 53, epochs: [] }), null)).toMatchObject({
      status: 'unavailable',
      reason: expect.stringContaining('Nothing to retain'),
    });
  });

  it('is unavailable before activation when the next retain returns a non-zero amount', () => {
    expect(
      getRetainAvailability(state({ tokenomicsDispenser: OTHER_DISPENSER }), null),
    ).toMatchObject({ status: 'unavailable', reason: expect.stringContaining('activation') });
  });

  it('is available before activation when the next retain returns nothing (no refund call)', () => {
    const zero = state({
      tokenomicsDispenser: OTHER_DISPENSER,
      epochs: [epoch({ epoch: 50, weight: BigInt(0) })],
    });
    expect(getRetainAvailability(zero, null)).toEqual({ status: 'available' });
  });

  it('is available otherwise, with no pause check (retain() has none)', () => {
    expect(getRetainAvailability(state(), null)).toEqual({ status: 'available' });
  });

  it('is unverified when the next window was not quoted', () => {
    expect(getRetainAvailability(state({ epochs: [] }), null)).toMatchObject({
      status: 'unverified',
    });
  });
});

describe('getRetainedAmount', () => {
  const retainedLog = (address: Address, amount: bigint) => ({
    address,
    topics: encodeEventTopics({
      abi: DISPENSER.abi,
      eventName: 'Retained',
      args: { account: ACCOUNT },
    }) as [Hex, ...Hex[]],
    data: encodeAbiParameters([{ type: 'uint256' }], [amount]),
    blockHash: `0x${'1'.repeat(64)}` as Hex,
    blockNumber: BigInt(1),
    logIndex: 0,
    transactionHash: `0x${'2'.repeat(64)}` as Hex,
    transactionIndex: 0,
    removed: false,
  });

  it("reads the Dispenser's Retained amount from the receipt", () => {
    expect(getRetainedAmount({ logs: [retainedLog(DISPENSER_ADDRESS, BigInt(7))] })).toBe(
      BigInt(7),
    );
  });

  it('ignores a Retained log from another contract', () => {
    expect(getRetainedAmount({ logs: [retainedLog(OTHER_DISPENSER, BigInt(7))] })).toBeNull();
  });
});

describe('readRetainState', () => {
  it('reads the cursor, epoch data and checkpointed weights', async () => {
    mockReadContracts
      .mockResolvedValueOnce([RETAINER_HASH, RETAINER, BigInt(1), 52, DISPENSER_ADDRESS])
      .mockResolvedValueOnce([BigInt(51)])
      .mockResolvedValueOnce([[BigInt(100) * E, BigInt(0)], BigInt(1700000000), false]);
    mockSimulateContract.mockResolvedValue({
      result: [
        { success: true, returnData: '0x' },
        {
          success: true,
          returnData: encodeFunctionResult({
            abi: VOTE_WEIGHTING.abi,
            functionName: 'nomineeRelativeWeight',
            result: [E / BigInt(2), BigInt(10)],
          }),
        },
      ],
    });

    const read = await readRetainState(ACCOUNT);

    expect(read).toMatchObject({ cursor: 51, epochCounter: 52, maxNumClaimingEpochs: 1 });
    expect(read.epochs).toEqual([
      {
        epoch: 51,
        stakingIncentive: BigInt(100) * E,
        refunded: false,
        weight: E / BigInt(2),
        totalWeight: BigInt(10),
      },
    ]);
    // The weights call checkpoints the retainer first, as retain() does.
    const [, { args }] = mockSimulateContract.mock.calls[0];
    expect(args[0]).toHaveLength(2);
  });

  it('skips the epoch reads when there is nothing to retain', async () => {
    mockReadContracts
      .mockResolvedValueOnce([RETAINER_HASH, RETAINER, BigInt(1), 53, DISPENSER_ADDRESS])
      .mockResolvedValueOnce([BigInt(53)]);
    await expect(readRetainState(ACCOUNT)).resolves.toMatchObject({ cursor: 53, epochs: [] });
    expect(mockSimulateContract).not.toHaveBeenCalled();
  });

  it('propagates a failed read', async () => {
    mockReadContracts.mockRejectedValueOnce(new Error('RPC down'));
    await expect(readRetainState(ACCOUNT)).rejects.toThrow('RPC down');
  });
});

describe('prepareRetain', () => {
  it('simulates retain() as the account and adds the gas estimate', async () => {
    mockSimulateContract.mockResolvedValue({ request: { functionName: 'retain' } });
    mockEstimateGas.mockResolvedValue(BigInt(123));

    await expect(prepareRetain(ACCOUNT)).resolves.toEqual({
      functionName: 'retain',
      gas: BigInt(123),
    });
    expect(mockSimulateContract).toHaveBeenCalledWith(
      {},
      expect.objectContaining({ functionName: 'retain', account: ACCOUNT }),
    );
  });

  it('propagates a simulation revert, so the wallet never opens', async () => {
    mockSimulateContract.mockRejectedValue(new Error('Overflow(53, 52)'));
    await expect(prepareRetain(ACCOUNT)).rejects.toThrow('Overflow');
    expect(mockEstimateGas).not.toHaveBeenCalled();
  });
});
