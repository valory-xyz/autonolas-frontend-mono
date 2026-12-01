import type { Hex } from 'viem';

import {
  type PreparedSummary,
  claimedThroughOfPrepared,
  diffClaim,
  getCursorChange,
  getExpectedCursors,
  getRefreshChange,
  summarizePrepared,
} from './claim-batches';
import { nomineeKey } from './nominee-key';

const T1 = `0x${'0'.repeat(24)}${'1'.repeat(40)}` as Hex;
const T2 = `0x${'0'.repeat(24)}${'2'.repeat(40)}` as Hex;
// Cursor maps are keyed by nominee: chain and address together.
const A = nomineeKey(100, T1);
const B = nomineeKey(100, T2);
const C = nomineeKey(137, T1);
const E = BigInt(10) ** BigInt(18);

describe('own claims', () => {
  it('expects each cursor at the larger of the built one and the own claim', () => {
    expect(getExpectedCursors({ [A]: 9, [B]: 9 }, { [A]: 11, [B]: 8 })).toEqual({
      [A]: 11,
      [B]: 9,
    });
    expect(getExpectedCursors(null, { [A]: 11 })).toBeNull();
  });

  // Regression (review B5): one address on two chains is two nominees with two cursors.
  it('keeps the cursors of one address on two chains apart', () => {
    expect(getExpectedCursors({ [A]: 9, [C]: 30 }, { [A]: 11 })).toEqual({ [A]: 11, [C]: 30 });
    expect(nomineeKey(100, T1)).not.toBe(nomineeKey(137, T1));
    expect(nomineeKey(100, T1.toUpperCase())).toBe(nomineeKey(100, T1));
  });
});

describe('getRefreshChange', () => {
  it('reports own claims recorded since the list was built, even when no cursor moved', () => {
    expect(getRefreshChange('none', { [A]: 9 }, { [A]: 10 })).toBe('own-claims');
  });

  it('keeps a moved cursor change, and none when the list is the same', () => {
    expect(getRefreshChange('concurrent', { [A]: 9 }, { [A]: 10 })).toBe('concurrent');
    expect(getRefreshChange('none', { [A]: 10 }, { [A]: 10 })).toBe('none');
  });
});

describe('getCursorChange', () => {
  const cursors = { [A]: 9, [B]: 9 };

  it('reports a staking contract the batches were not built from as concurrent', () => {
    // C has no expected cursor to compare against, so its claim cannot be one of the user's.
    expect(getCursorChange(cursors, cursors, { ...cursors, [C]: 3 })).toBe('concurrent');
  });

  it('does not read a move on another chain as a move of the same address here', () => {
    const built = { [A]: 9, [C]: 9 };
    expect(getCursorChange(built, { [A]: 10, [C]: 9 }, { [A]: 10, [C]: 9 })).toBe('own-claims');
    expect(getCursorChange(built, { [A]: 10, [C]: 9 }, { [A]: 10, [C]: 10 })).toBe('concurrent');
  });
});

const reviewed = {
  batch: [[100], [[T1, T2]]] as [number[], Hex[][]],
  numClaimedEpochs: 1,
  entries: [
    { target: T1, chainId: 100, fromEpoch: 40, toEpoch: 41, incentive: E, returnAmount: BigInt(0) },
    { target: T2, chainId: 100, fromEpoch: 42, toEpoch: 43, incentive: E, returnAmount: E },
  ],
  withheldReturns: [{ chainId: 100, amount: BigInt(5) }],
};
const preparedFrom = (overrides: Partial<PreparedSummary> = {}): PreparedSummary => ({
  ...reviewed,
  value: BigInt(100),
  gas: BigInt(21_000),
  maxGasCost: BigInt(1),
  ...overrides,
});

describe('diffClaim (review B1)', () => {
  it('finds nothing when the prepared claim is what was reviewed', () => {
    expect(diffClaim(reviewed, preparedFrom())).toEqual([]);
  });

  it('flags changed targets and stops comparing per target', () => {
    const prepared = preparedFrom({
      batch: [[100], [[T1]]],
      entries: [reviewed.entries[0]],
    });
    expect(diffClaim(reviewed, prepared)).toEqual([
      { kind: 'targets', before: [A, B], after: [A] },
    ]);
  });

  it('flags a changed epoch range', () => {
    const prepared = preparedFrom({
      entries: [{ ...reviewed.entries[0], fromEpoch: 41, toEpoch: 42 }, reviewed.entries[1]],
    });
    expect(diffClaim(reviewed, prepared)).toEqual([
      { kind: 'epochs', key: A, before: [40, 41], after: [41, 42] },
    ]);
  });

  it('flags changed incentives, returns and withheld credit', () => {
    const prepared = preparedFrom({
      entries: [
        { ...reviewed.entries[0], incentive: E + BigInt(1) },
        { ...reviewed.entries[1], returnAmount: BigInt(0) },
      ],
      withheldReturns: [],
    });
    expect(diffClaim(reviewed, prepared).map((d) => d.kind)).toEqual([
      'incentive',
      'returnAmount',
      'withheldReturn',
    ]);
  });

  it('flags a different numClaimedEpochs', () => {
    expect(diffClaim(reviewed, preparedFrom({ numClaimedEpochs: 2 }))).toEqual([
      { kind: 'numClaimedEpochs', before: 1, after: 2 },
    ]);
  });

  it('flags more ETH than confirmed, but not less', () => {
    const confirmed = preparedFrom();
    expect(diffClaim(confirmed, preparedFrom({ value: BigInt(101) }))).toEqual([
      { kind: 'value', before: BigInt(100), after: BigInt(101) },
    ]);
    expect(diffClaim(confirmed, preparedFrom({ value: BigInt(99) }))).toEqual([]);
  });
});

describe('summarizePrepared / claimedThroughOfPrepared', () => {
  it('summarises the simulated quotes and fees, and records each window end by nominee', () => {
    const summary = summarizePrepared({
      batch: [
        [100, 137],
        [[T1], [T1]],
      ],
      numClaimedEpochs: BigInt(2),
      quotes: [
        {
          chainId: 100,
          targets: [T1],
          incentives: [E],
          returns: [BigInt(0)],
          fromEpochs: [40],
          toEpochs: [42],
          withheldUsed: BigInt(3),
        },
        {
          chainId: 137,
          targets: [T1],
          incentives: [BigInt(0)],
          returns: [E],
          fromEpochs: [10],
          toEpochs: [11],
          withheldUsed: BigInt(0),
        },
      ],
      fees: { value: BigInt(7), gas: BigInt(100), maxGasCost: null },
    });
    expect(summary).toMatchObject({
      numClaimedEpochs: 2,
      withheldReturns: [{ chainId: 100, amount: BigInt(3) }],
      value: BigInt(7),
      gas: BigInt(100),
      maxGasCost: null,
    });
    expect(claimedThroughOfPrepared(summary)).toEqual({ [A]: 42, [C]: 11 });
  });
});
