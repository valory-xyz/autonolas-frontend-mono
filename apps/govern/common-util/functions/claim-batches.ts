import type { Address, Hex } from 'viem';
import { isEqual } from 'lodash';

import { cursorAfterStep, type PlanEntry } from './historical-claim-plan';
import type { ClaimBatch } from './staking-incentives-claim';

/**
 * How a refresh changes the shown list:
 * - `none`: not at all;
 * - `own-claims`: only as this user's recorded claims explain (cursors moved by them, or claims
 *   recorded since the list was built while the read lags them), so the list re-indexes;
 * - `concurrent`: past what those claims explain (someone else claimed meanwhile), or with no
 *   earlier cursors to compare against.
 */
export type CursorChange = 'none' | 'own-claims' | 'concurrent';

/**
 * One claim transaction: the batch, the epochs it processes per target, and the per-target
 * incentive the plan expects (checked against the simulation before the wallet opens).
 */
export type ClaimStep = {
  batch: ClaimBatch;
  numClaimedEpochs: number;
  entries: Pick<PlanEntry, 'target' | 'chainId' | 'incentive' | 'isUnverified'>[];
};

export type ClaimableBatchesRefresh<Step extends ClaimStep = ClaimStep> = {
  steps: Step[];
  change: CursorChange;
};

/** A claim cursor per staking contract; a contract that was not read has none. */
export type Cursors = Partial<Record<Address, number>>;

/**
 * Cursors moved on by this user's own confirmed claims. A read can lag those claims, and a list
 * built from it alone would offer an epoch they already took.
 */
export function getExpectedCursors(
  built: Record<Address, number>,
  ownClaimedThrough: Cursors,
): Record<Address, number>;
export function getExpectedCursors(
  built: Record<Address, number> | null,
  ownClaimedThrough: Cursors,
): Record<Address, number> | null;
export function getExpectedCursors(
  built: Record<Address, number> | null,
  ownClaimedThrough: Cursors,
): Record<Address, number> | null {
  if (!built) return null;
  return Object.fromEntries(
    Object.entries(built).map(([address, cursor]) => [
      address,
      Math.max(cursor, ownClaimedThrough[address as Address] ?? cursor),
    ]),
  );
}

/**
 * The cursors a confirmed claim of `step` moves its targets to: `numClaimedEpochs` past what was
 * expected, capped at each target's bound. A target with no expected cursor or bound is left out,
 * so the next refresh reads its move as concurrent.
 */
export const claimedThroughOf = (
  expected: Cursors,
  bounds: Partial<Record<Hex, number>>,
  { batch: [, stakingTargets], numClaimedEpochs }: Pick<ClaimStep, 'batch' | 'numClaimedEpochs'>,
): Cursors => {
  const claimedThrough: Cursors = {};
  stakingTargets.flat().forEach((address) => {
    const cursor = expected[address as Address];
    const bound = bounds[address];
    if (cursor !== undefined && bound !== undefined) {
      claimedThrough[address as Address] = cursorAfterStep(cursor, bound, numClaimedEpochs);
    }
  });
  return claimedThrough;
};

export const getCursorChange = (
  built: Cursors | null,
  expected: Cursors | null,
  fresh: Record<Address, number>,
): CursorChange => {
  if (!built || !expected) return 'concurrent';
  const addresses = Object.keys(fresh) as Address[];
  // A cursor only moves forward: one below what own claims explain is a lagging read, not a claim.
  const movedByOthers = addresses.some((address) => {
    const expectedCursor = expected[address];
    return expectedCursor === undefined || fresh[address] > expectedCursor;
  });
  if (movedByOthers) return 'concurrent';
  return addresses.some((address) => fresh[address] !== built[address]) ? 'own-claims' : 'none';
};

/**
 * A refresh whose cursors did not move still changes the shown list when own claims recorded
 * since it was built apply to it: `shown` and `refreshed` are the cursors each list is built from.
 */
export const getRefreshChange = (
  cursorChange: CursorChange,
  shown: Cursors | null,
  refreshed: Cursors,
): CursorChange =>
  cursorChange === 'none' && !isEqual(shown, refreshed) ? 'own-claims' : cursorChange;
