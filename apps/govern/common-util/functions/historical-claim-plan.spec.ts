import type { Hex } from 'viem';

import {
  buildClaimPlan,
  cursorAfterStep,
  type EpochEffect,
  type TargetHistory,
} from './historical-claim-plan';

const T1 = `0x${'0'.repeat(24)}${'1'.repeat(40)}` as Hex;
const T2 = `0x${'0'.repeat(24)}${'2'.repeat(40)}` as Hex;
const T3 = `0x${'0'.repeat(24)}${'3'.repeat(40)}` as Hex;
const OLAS = BigInt(10) ** BigInt(18);

/** Effects for epochs `from, from + 1, ...`: [incentive, return] in OLAS, or 'zw:<amount>'. */
const effects = (from: number, values: ([number, number] | `zw:${number}`)[]): EpochEffect[] =>
  values.map((v, i) =>
    typeof v === 'string'
      ? {
          epoch: from + i,
          incentive: BigInt(0),
          returnAmount: BigInt(v.slice(3)) * OLAS,
          zeroWeight: true,
        }
      : {
          epoch: from + i,
          incentive: BigInt(v[0]) * OLAS,
          returnAmount: BigInt(v[1]) * OLAS,
          zeroWeight: false,
        },
  );

const history = (overrides: Partial<TargetHistory> & Pick<TargetHistory, 'target'>) => {
  const h: TargetHistory = {
    chainId: 100,
    cursor: 40,
    bound: 43,
    removedEpoch: 0,
    epochs: [],
    ...overrides,
  };
  return h;
};

const plan = (histories: TargetHistory[], maxNumClaimingEpochs = 1, maxNumStakingTargets = 10) =>
  buildClaimPlan({ histories, maxNumClaimingEpochs, maxNumStakingTargets });

describe('buildClaimPlan', () => {
  it('one-epoch limit, cursor 40, value at 42: processes 40, 41 and 42 in order', () => {
    const result = plan([
      history({
        target: T1,
        epochs: effects(40, [
          [0, 0],
          [0, 0],
          [5, 1],
        ]),
      }),
    ]);

    expect(result.steps.map((s) => s.entries.map((e) => [e.fromEpoch, e.toEpoch]))).toEqual([
      [[40, 41]],
      [[41, 42]],
      [[42, 43]],
    ]);
    expect(result.steps.map((s) => s.entries[0].isCursorAdvanceOnly)).toEqual([true, true, false]);
    expect(result.steps.every((s) => s.numClaimedEpochs === 1)).toBe(true);
    expect(result.steps[2].incentive).toBe(BigInt(5) * OLAS);
    expect(result.steps[2].returnAmount).toBe(OLAS);
    expect(result.targets[0]).toMatchObject({
      status: 'planned',
      lastEffectEpoch: 42,
      advanceOnlyEpochs: [40, 41],
      effectEpochs: [42],
      stepCount: 3,
    });
    expect(result.isComplete).toBe(true);
  });

  it('omits trailing zero-effect epochs after the last value', () => {
    const result = plan([
      history({
        target: T1,
        bound: 45,
        epochs: effects(40, [
          [3, 0],
          [0, 0],
          [0, 0],
          [0, 0],
          [0, 0],
        ]),
      }),
    ]);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].entries[0]).toMatchObject({ fromEpoch: 40, toEpoch: 41 });
  });

  it('keeps an accounting-only return as an effect worth reaching', () => {
    const result = plan([
      history({
        target: T1,
        epochs: effects(40, [
          [0, 0],
          [0, 2],
          [0, 0],
        ]),
      }),
    ]);
    expect(result.steps).toHaveLength(2);
    expect(result.steps[1].entries[0]).toMatchObject({
      fromEpoch: 41,
      incentive: BigInt(0),
      returnAmount: BigInt(2) * OLAS,
      isCursorAdvanceOnly: false,
    });
  });

  it('leaves out a wholly zero-effect range', () => {
    const result = plan([
      history({
        target: T1,
        epochs: effects(40, [
          [0, 0],
          [0, 0],
          [0, 0],
        ]),
      }),
      history({
        target: T2,
        epochs: effects(40, [
          [1, 0],
          [0, 0],
          [0, 0],
        ]),
      }),
    ]);
    expect(result.targets.find((t) => t.target === T1)).toMatchObject({
      status: 'no-effect',
      stepCount: 0,
    });
    expect(result.steps.flatMap((s) => s.entries.map((e) => e.target))).toEqual([T2]);
  });

  it('does not let current weight hide earlier value', () => {
    // Value only in the oldest epoch; nothing since (e.g. the nominee lost its votes).
    const result = plan([
      history({
        target: T1,
        epochs: effects(40, [
          [7, 0],
          [0, 0],
          [0, 0],
        ]),
      }),
    ]);
    expect(result.steps).toHaveLength(1);
    expect(result.incentive).toBe(BigInt(7) * OLAS);
  });

  it('respects the removal epoch as the bound of a removed nominee', () => {
    const result = plan([
      history({
        target: T1,
        cursor: 38,
        bound: 40,
        removedEpoch: 40,
        epochs: effects(38, [
          [0, 0],
          [4, 0],
        ]),
      }),
    ]);
    expect(result.steps.map((s) => s.entries[0].fromEpoch)).toEqual([38, 39]);
    expect(result.targets[0]).toMatchObject({ removedEpoch: 40, lastEffectEpoch: 39 });
  });

  it('skips targets that cannot be claimed (cursor 0, or nothing before the bound)', () => {
    const result = plan([
      history({ target: T1, cursor: 0, epochs: [] }),
      history({ target: T2, cursor: 43, bound: 43, epochs: [] }),
    ]);
    expect(result.steps).toEqual([]);
    expect(result.targets).toEqual([]);
  });

  it('builds windows of maxNumClaimingEpochs and plans through the window holding the value', () => {
    const result = plan(
      [
        history({
          target: T1,
          bound: 46,
          epochs: effects(40, [
            [0, 0],
            [0, 0],
            [0, 0],
            [2, 0],
            [0, 0],
            [0, 0],
          ]),
        }),
      ],
      2,
    );
    expect(result.steps.map((s) => [s.entries[0].fromEpoch, s.entries[0].toEpoch])).toEqual([
      [40, 42],
      [42, 44],
    ]);
    expect(result.steps.map((s) => s.numClaimedEpochs)).toEqual([2, 2]);
  });

  it('groups targets of a step by ascending chain and ascending target', () => {
    const result = plan([
      history({ target: T2, chainId: 137, epochs: effects(40, [[1, 0]]), bound: 41 }),
      history({ target: T3, chainId: 100, epochs: effects(40, [[1, 0]]), bound: 41 }),
      history({ target: T1, chainId: 100, epochs: effects(40, [[1, 0]]), bound: 41 }),
    ]);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].batch).toEqual([
      [100, 137],
      [[T1, T3], [T2]],
    ]);
  });

  it('splits a step into transactions of at most maxNumStakingTargets per chain', () => {
    const result = plan(
      [T1, T2, T3].map((target) => history({ target, epochs: effects(40, [[1, 0]]), bound: 41 })),
      1,
      2,
    );
    expect(result.steps.map((s) => s.batch[1])).toEqual([[[T1, T2]], [[T3]]]);
  });

  it('plans targets with different cursors in cursor order', () => {
    const result = plan([
      history({
        target: T1,
        cursor: 40,
        bound: 43,
        epochs: effects(40, [
          [0, 0],
          [0, 0],
          [1, 0],
        ]),
      }),
      history({ target: T2, cursor: 42, bound: 43, epochs: effects(42, [[1, 0]]) }),
    ]);
    // Step 1 advances both targets by one epoch; T2 is done after its one value epoch.
    expect(result.steps.map((s) => s.entries.map((e) => [e.target, e.fromEpoch]))).toEqual([
      [
        [T1, 40],
        [T2, 42],
      ],
      [[T1, 41]],
      [[T1, 42]],
    ]);
  });

  it('counts a shared zero-weight refund once, for the first window that processes it', () => {
    const result = plan([
      history({ target: T1, epochs: effects(40, ['zw:9', [0, 0], [0, 0]]) }),
      history({ target: T2, epochs: effects(40, ['zw:9', [0, 0], [0, 0]]) }),
    ]);
    // Both process epoch 40 in the same transaction; T1 is first in order and returns it.
    expect(result.returnAmount).toBe(BigInt(9) * OLAS);
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].entries.map((e) => [e.target, e.returnAmount])).toEqual([
      [T1, BigInt(9) * OLAS],
    ]);
    expect(result.targets.find((t) => t.target === T2)).toMatchObject({
      status: 'no-effect',
      sharedRefundEpochs: [40],
    });
  });

  it('gives a shared refund to the target whose cursor reaches the epoch first', () => {
    const result = plan([
      history({ target: T1, cursor: 40, epochs: effects(40, [[0, 0], [0, 0], 'zw:3']) }),
      history({ target: T2, cursor: 42, epochs: effects(42, ['zw:3']) }),
    ]);
    // T2 processes epoch 42 in step 1; T1 would only reach it in step 3, so T1 is not planned.
    expect(result.steps).toHaveLength(1);
    expect(result.steps[0].entries).toEqual([
      expect.objectContaining({ target: T2, fromEpoch: 42, returnAmount: BigInt(3) * OLAS }),
    ]);
  });

  it('marks an incomplete quote unverified and keeps the quoted value', () => {
    const result = plan([
      history({
        target: T1,
        bound: 45,
        epochs: effects(40, [
          [0, 0],
          [2, 0],
        ]),
        incompleteReason: 'calculateStakingIncentives reverted for 3 epochs',
      }),
    ]);
    expect(result.isComplete).toBe(false);
    expect(result.targets[0]).toMatchObject({
      status: 'planned',
      unverifiedReason: 'calculateStakingIncentives reverted for 3 epochs',
    });
    expect(result.steps).toHaveLength(2);
  });

  it('reports a target with no quote at all as unverified, not as zero-effect', () => {
    const result = plan([history({ target: T1, epochs: [], incompleteReason: 'read failed' })]);
    expect(result.targets[0]).toMatchObject({
      status: 'unverified',
      unverifiedReason: 'read failed',
    });
    expect(result.steps).toEqual([]);
    expect(result.isComplete).toBe(false);
  });

  it('marks a window that runs past the quoted epochs as unverified', () => {
    const result = plan(
      [history({ target: T1, bound: 44, epochs: effects(40, [[1, 0]]), incompleteReason: 'cut' })],
      2,
    );
    expect(result.steps[0].entries[0]).toMatchObject({
      fromEpoch: 40,
      toEpoch: 42,
      isUnverified: true,
    });
    expect(result.steps[0].isUnverified).toBe(true);
  });

  it.each([0, 1.5, Number.NaN])('rejects an invalid maxNumClaimingEpochs (%p)', (limit) => {
    expect(() => plan([], limit)).toThrow(/maxNumClaimingEpochs/);
  });
});

describe('cursorAfterStep', () => {
  it('moves the cursor by the window, bounded by the epoch bound', () => {
    expect(cursorAfterStep(40, 43, 1)).toBe(41);
    expect(cursorAfterStep(42, 43, 2)).toBe(43);
  });
});
