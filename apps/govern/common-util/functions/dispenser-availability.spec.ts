import {
  DispenserPause,
  TREASURY_PAUSED,
  TREASURY_UNPAUSED,
  UNVERIFIED_MESSAGE,
  checkActionAvailability,
  getActionAvailability,
  isNewerObservation,
  readPauseReadings,
} from './dispenser-availability';

const mockReadContracts = jest.fn();
const mockReadContract = jest.fn();
const mockGetBlock = jest.fn();
jest.mock('@wagmi/core', () => ({
  readContracts: (...args: unknown[]) => mockReadContracts(...args),
  readContract: (...args: unknown[]) => mockReadContract(...args),
  getBlock: (...args: unknown[]) => mockGetBlock(...args),
}));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));
jest.mock('common-util/constants/addresses', () => ({
  DISPENSER_ADDRESS: '0x78Bd94F48CAe623CC74828eCbFEBE3bDF428D83D',
}));
jest.mock('libs/util-contracts/src/lib/abiAndAddresses', () => ({
  DISPENSER: {
    addresses: { 1: '0x78Bd94F48CAe623CC74828eCbFEBE3bDF428D83D' },
    abi: [],
  },
  TREASURY: {
    addresses: { 1: '0xa0DA53447C0f6C4987964d8463da7e6628B30f82' },
    abi: [],
  },
}));

const ALL_DISPENSER_STATES = [
  DispenserPause.Unpaused,
  DispenserPause.DevIncentivesPaused,
  DispenserPause.StakingIncentivesPaused,
  DispenserPause.AllPaused,
];

describe('getActionAvailability', () => {
  // Expected statuses transcribed from the verified production Dispenser's pause checks.
  const cases: [string, DispenserPause, number, 'available' | 'paused'][] = [];
  for (const dispenserPaused of ALL_DISPENSER_STATES) {
    for (const treasuryPaused of [TREASURY_UNPAUSED, TREASURY_PAUSED]) {
      const treasuryBlocks = treasuryPaused === TREASURY_PAUSED;
      const stakingBlocked =
        treasuryBlocks ||
        dispenserPaused === DispenserPause.StakingIncentivesPaused ||
        dispenserPaused === DispenserPause.AllPaused;
      const devBlocked =
        treasuryBlocks ||
        dispenserPaused === DispenserPause.DevIncentivesPaused ||
        dispenserPaused === DispenserPause.AllPaused;
      cases.push([
        'claimStakingIncentives',
        dispenserPaused,
        treasuryPaused,
        stakingBlocked ? 'paused' : 'available',
      ]);
      cases.push([
        'claimOwnerIncentives',
        dispenserPaused,
        treasuryPaused,
        devBlocked ? 'paused' : 'available',
      ]);
      cases.push(['retain', dispenserPaused, treasuryPaused, 'available']);
    }
  }

  it.each(cases)('%s with Dispenser=%i Treasury=%i is %s', (action, d, t, expected) => {
    const result = getActionAvailability(action as Parameters<typeof getActionAvailability>[0], {
      dispenserPaused: d,
      treasuryPaused: t,
    });
    expect(result.status).toBe(expected);
  });

  it('keeps staking claims available while only developer incentives are paused', () => {
    expect(
      getActionAvailability('claimStakingIncentives', {
        dispenserPaused: DispenserPause.DevIncentivesPaused,
        treasuryPaused: TREASURY_UNPAUSED,
      }),
    ).toEqual({ status: 'available' });
  });

  it('names the Dispenser as the cause of a staking pause', () => {
    const result = getActionAvailability('claimStakingIncentives', {
      dispenserPaused: DispenserPause.StakingIncentivesPaused,
      treasuryPaused: TREASURY_UNPAUSED,
    });
    expect(result).toMatchObject({ status: 'paused' });
    expect(result.status === 'paused' && result.reason).toMatch(/Dispenser has paused staking/);
  });

  it('names the Treasury as the cause when only the Treasury is paused', () => {
    const result = getActionAvailability('claimStakingIncentives', {
      dispenserPaused: DispenserPause.Unpaused,
      treasuryPaused: TREASURY_PAUSED,
    });
    expect(result.status === 'paused' && result.reason).toMatch(/Treasury is paused/);
  });

  it.each([
    [4, TREASURY_UNPAUSED],
    [DispenserPause.Unpaused, 0],
    [DispenserPause.Unpaused, 3],
  ])('treats unknown pause values (Dispenser=%i Treasury=%i) as unverified', (d, t) => {
    const result = getActionAvailability('claimStakingIncentives', {
      dispenserPaused: d,
      treasuryPaused: t,
    });
    expect(result.status).toBe('unverified');
    expect(result.status === 'unverified' && result.reason).toContain(UNVERIFIED_MESSAGE);
  });
});

describe('readPauseReadings', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    mockGetBlock.mockResolvedValue({ number: BigInt(100) });
  });

  it('reads the Treasury the Dispenser points to, not the TREASURY constant', async () => {
    const repointed = '0x1111111111111111111111111111111111111111';
    mockReadContracts.mockResolvedValue([2, repointed]);
    mockReadContract.mockResolvedValue(1);

    await expect(readPauseReadings()).resolves.toEqual({
      dispenserPaused: 2,
      treasuryPaused: 1,
      treasury: repointed,
      blockNumber: BigInt(100),
    });
    expect(mockReadContract).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        address: repointed,
        functionName: 'paused',
        chainId: 1,
      }),
    );
  });

  // Regression (review A1): the Treasury flag must belong to the Treasury bound at the same block.
  it('reads both pause flags and the Treasury binding at one block', async () => {
    mockReadContracts.mockResolvedValue([0, '0x1111111111111111111111111111111111111111']);
    mockReadContract.mockResolvedValue(1);

    await readPauseReadings();

    expect(mockGetBlock).toHaveBeenCalledWith(expect.anything(), {
      chainId: 1,
      blockTag: 'latest',
    });
    expect(mockReadContracts).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ blockNumber: BigInt(100) }),
    );
    expect(mockReadContract).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ blockNumber: BigInt(100) }),
    );
  });

  it('reads the new head even when another check started just before it', async () => {
    mockGetBlock.mockResolvedValueOnce({ number: 100n }).mockResolvedValueOnce({ number: 101n });
    mockReadContracts
      .mockResolvedValueOnce([0, '0x1111111111111111111111111111111111111111'])
      .mockResolvedValueOnce([2, '0x1111111111111111111111111111111111111111']);
    mockReadContract.mockResolvedValue(1);

    await expect(checkActionAvailability('claimStakingIncentives')).resolves.toMatchObject({
      status: 'available',
      observed: { blockNumber: 100n },
    });
    await expect(checkActionAvailability('claimStakingIncentives')).resolves.toMatchObject({
      status: 'paused',
      observed: { blockNumber: 101n },
    });
    expect(mockGetBlock).toHaveBeenCalledTimes(2);
  });

  it('is unverified when the block number cannot be read, and reads nothing else', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mockGetBlock.mockRejectedValue(new Error('RPC down'));

    const result = await checkActionAvailability('claimStakingIncentives');

    expect(result.status).toBe('unverified');
    expect(mockReadContracts).not.toHaveBeenCalled();
    jest.restoreAllMocks();
  });
});

describe('observation order', () => {
  it('orders by block when both readings have one, else by start order', () => {
    expect(
      isNewerObservation(
        { seq: 1, blockNumber: BigInt(101) },
        { seq: 2, blockNumber: BigInt(100) },
      ),
    ).toBe(true);
    expect(
      isNewerObservation(
        { seq: 2, blockNumber: BigInt(100) },
        { seq: 1, blockNumber: BigInt(101) },
      ),
    ).toBe(false);
    expect(isNewerObservation({ seq: 3 }, { seq: 2, blockNumber: BigInt(100) })).toBe(true);
    expect(isNewerObservation({ seq: 2, blockNumber: BigInt(100) }, { seq: 3 })).toBe(false);
    expect(
      isNewerObservation(
        { seq: 3, blockNumber: BigInt(100) },
        { seq: 2, blockNumber: BigInt(100) },
      ),
    ).toBe(true);
  });

  it('tags a reading with the start order and the block it read', async () => {
    mockGetBlock.mockResolvedValue({ number: BigInt(7) });
    mockReadContracts.mockResolvedValue([0, '0x1111111111111111111111111111111111111111']);
    mockReadContract.mockResolvedValue(1);
    const first = await checkActionAvailability('claimStakingIncentives');
    const second = await checkActionAvailability('claimStakingIncentives');
    expect(first.observed.blockNumber).toBe(BigInt(7));
    expect(second.observed.seq).toBeGreaterThan(first.observed.seq);
  });
});

describe('checkActionAvailability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('is unverified, not available, when the Dispenser read fails', async () => {
    mockGetBlock.mockResolvedValue({ number: BigInt(100) });
    mockReadContracts.mockRejectedValue(new Error('RPC down'));
    const result = await checkActionAvailability('claimStakingIncentives');
    expect(result.status).toBe('unverified');
    expect(result.status === 'unverified' && result.reason).toContain(UNVERIFIED_MESSAGE);
  });

  it('is unverified when the Treasury read fails', async () => {
    mockGetBlock.mockResolvedValue({ number: BigInt(100) });
    mockReadContracts.mockResolvedValue([0, '0xa0DA53447C0f6C4987964d8463da7e6628B30f82']);
    mockReadContract.mockRejectedValue(new Error('execution reverted'));
    const result = await checkActionAvailability('claimStakingIncentives');
    expect(result.status).toBe('unverified');
  });

  it('is available when both flags are unpaused', async () => {
    mockGetBlock.mockResolvedValue({ number: BigInt(100) });
    mockReadContracts.mockResolvedValue([0, '0xa0DA53447C0f6C4987964d8463da7e6628B30f82']);
    mockReadContract.mockResolvedValue(1);
    await expect(checkActionAvailability('claimStakingIncentives')).resolves.toEqual({
      status: 'available',
      observed: { seq: expect.any(Number), blockNumber: BigInt(100) },
    });
  });
});
