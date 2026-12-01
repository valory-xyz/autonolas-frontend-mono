import {
  DispenserPause,
  TREASURY_PAUSED,
  TREASURY_UNPAUSED,
  UNVERIFIED_MESSAGE,
  checkActionAvailability,
  getActionAvailability,
  readPauseReadings,
} from './dispenser-availability';

const mockReadContracts = jest.fn();
const mockReadContract = jest.fn();
jest.mock('@wagmi/core', () => ({
  readContracts: (...args: unknown[]) => mockReadContracts(...args),
  readContract: (...args: unknown[]) => mockReadContract(...args),
}));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));
jest.mock('libs/util-contracts/src/lib/abiAndAddresses', () => ({
  DISPENSER: { addresses: { 1: '0x5650300fCBab43A0D7D02F8Cb5d0f039402593f0' }, abi: [] },
  TREASURY: { addresses: { 1: '0xa0DA53447C0f6C4987964d8463da7e6628B30f82' }, abi: [] },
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
  beforeEach(() => jest.clearAllMocks());

  it('reads the Treasury the Dispenser points to, not the TREASURY constant', async () => {
    const repointed = '0x1111111111111111111111111111111111111111';
    mockReadContracts.mockResolvedValue([2, repointed]);
    mockReadContract.mockResolvedValue(1);

    await expect(readPauseReadings()).resolves.toEqual({
      dispenserPaused: 2,
      treasuryPaused: 1,
    });
    expect(mockReadContract).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ address: repointed, functionName: 'paused', chainId: 1 }),
    );
  });
});

describe('checkActionAvailability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => jest.restoreAllMocks());

  it('is unverified, not available, when the Dispenser read fails', async () => {
    mockReadContracts.mockRejectedValue(new Error('RPC down'));
    const result = await checkActionAvailability('claimStakingIncentives');
    expect(result.status).toBe('unverified');
    expect(result.status === 'unverified' && result.reason).toContain(UNVERIFIED_MESSAGE);
  });

  it('is unverified when the Treasury read fails', async () => {
    mockReadContracts.mockResolvedValue([0, '0xa0DA53447C0f6C4987964d8463da7e6628B30f82']);
    mockReadContract.mockRejectedValue(new Error('execution reverted'));
    const result = await checkActionAvailability('claimStakingIncentives');
    expect(result.status).toBe('unverified');
  });

  it('is available when both flags are unpaused', async () => {
    mockReadContracts.mockResolvedValue([0, '0xa0DA53447C0f6C4987964d8463da7e6628B30f82']);
    mockReadContract.mockResolvedValue(1);
    await expect(checkActionAvailability('claimStakingIncentives')).resolves.toEqual({
      status: 'available',
    });
  });
});
