import type { Address } from 'viem';

import {
  getCursorChange,
  claimedThroughOf,
  getExpectedCursors,
  getRefreshChange,
} from './claim-batches';

const A: Address = '0x000000000000000000000000000000000000000a';
const B: Address = '0x000000000000000000000000000000000000000b';
const C: Address = '0x000000000000000000000000000000000000000c';

describe('own claims', () => {
  it('expects each cursor at the larger of the built one and the own claim', () => {
    expect(getExpectedCursors({ [A]: 9, [B]: 9 }, { [A]: 11, [B]: 8 })).toEqual({
      [A]: 11,
      [B]: 9,
    });
    expect(getExpectedCursors(null, { [A]: 11 })).toBeNull();
  });

  it('moves each claimed target one window past what was expected, skipping unknown ones', () => {
    const step = { batch: [[100], [[A, C]]] as [number[], Address[][]], numClaimedEpochs: 1 };
    expect(claimedThroughOf({ [A]: 9, [B]: 9 }, { [A]: 20, [C]: 20 }, step)).toEqual({ [A]: 10 });
  });

  it('moves by numClaimedEpochs, capped at the bound (current or removal epoch)', () => {
    const step = { batch: [[100], [[A, B]]] as [number[], Address[][]], numClaimedEpochs: 3 };
    expect(claimedThroughOf({ [A]: 9, [B]: 9 }, { [A]: 20, [B]: 10 }, step)).toEqual({
      [A]: 12,
      [B]: 10,
    });
  });

  it('leaves out a target whose bound is unknown, so its move reads as concurrent', () => {
    const step = { batch: [[100], [[A]]] as [number[], Address[][]], numClaimedEpochs: 1 };
    expect(claimedThroughOf({ [A]: 9 }, {}, step)).toEqual({});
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
});
