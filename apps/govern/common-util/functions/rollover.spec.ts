import { UserVotes } from 'types';

import { RETAINER_ADDRESS } from 'libs/util-constants/src';
import { getBytes32FromAddress } from 'libs/util-functions/src/lib/ethers';

import { getRolloverVotes } from './rollover';

const retainer = getBytes32FromAddress(RETAINER_ADDRESS);
const programme = getBytes32FromAddress('0x0000000000000000000000000000000000000001');
const vote = (current: number, next = current, chainId = 1): UserVotes => ({
  current: { power: current, slope: 0, end: 0 },
  next: { power: next, slope: 0, end: 0 },
  chainId,
});

describe('getRolloverVotes', () => {
  it('clears the last programme before allocating 100% to a new retainer vote', () => {
    expect(getRolloverVotes({ [programme]: vote(100, 100, 8453) })).toEqual([
      { address: programme, chainId: 8453, weight: '0' },
      { address: retainer, chainId: 1, weight: '10000' },
    ]);
  });

  it('releases programme power before increasing an existing retainer without exceeding 100%', () => {
    const userVotes = {
      [retainer]: vote(87.93),
      [programme]: vote(12.07),
    };
    const votes = getRolloverVotes(userVotes);
    let usedPower = 10000;
    for (const update of votes) {
      usedPower += Number(update.weight) - Math.round(userVotes[update.address].next.power * 100);
      expect(usedPower).toBeLessThanOrEqual(10000);
    }
    expect(usedPower).toBe(10000);
    expect(votes[votes.length - 1]).toEqual({ address: retainer, chainId: 1, weight: '10000' });
  });

  it('uses latest allocations and leaves already scheduled zero/100% votes untouched', () => {
    expect(getRolloverVotes({ [programme]: vote(100, 0), [retainer]: vote(0, 100) })).toEqual([]);
  });

  it('clears a programme scheduled for next week even when its current weight is zero', () => {
    expect(getRolloverVotes({ [programme]: vote(0, 100), [retainer]: vote(100, 0) })).toEqual([
      { address: programme, chainId: 1, weight: '0' },
      { address: retainer, chainId: 1, weight: '10000' },
    ]);
  });

  it('recognizes the existing retainer regardless of address case and includes it only once', () => {
    const votes = getRolloverVotes({
      [retainer.toUpperCase()]: vote(50),
      [programme]: vote(50),
    });
    expect(votes).toHaveLength(2);
    expect(votes[1]).toEqual({ address: retainer, chainId: 1, weight: '10000' });
  });
});
