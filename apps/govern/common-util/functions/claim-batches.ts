import { isEqual } from 'lodash';

import type { PlanEntry } from './historical-claim-plan';
import { type NomineeKey, nomineeKey } from './nominee-key';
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
 * One claim transaction as the user reviewed it: the batch, the epochs it processes per target,
 * and its economic effects. The prepared transaction is compared with this before the wallet
 * opens (see `diffPreparedClaim`).
 */
export type ClaimStep = {
  batch: ClaimBatch;
  numClaimedEpochs: number;
  entries: Pick<
    PlanEntry,
    'target' | 'chainId' | 'fromEpoch' | 'toEpoch' | 'incentive' | 'returnAmount' | 'isUnverified'
  >[];
  /** Withheld OLAS per chain this step uses, returned to staking inflation. */
  withheldReturns: { chainId: number; amount: bigint }[];
};

export type ClaimableBatchesRefresh<Step extends ClaimStep = ClaimStep> = {
  steps: Step[];
  change: CursorChange;
  isComplete: boolean;
};

/** A claim cursor per nominee (chain and address); a nominee that was not read has none. */
export type Cursors = Partial<Record<NomineeKey, number>>;

/**
 * Cursors moved on by this user's own confirmed claims. A read can lag those claims, and a list
 * built from it alone would offer an epoch they already took.
 */
export function getExpectedCursors(
  built: Record<NomineeKey, number>,
  ownClaimedThrough: Cursors,
): Record<NomineeKey, number>;
export function getExpectedCursors(
  built: Record<NomineeKey, number> | null,
  ownClaimedThrough: Cursors,
): Record<NomineeKey, number> | null;
export function getExpectedCursors(
  built: Record<NomineeKey, number> | null,
  ownClaimedThrough: Cursors,
): Record<NomineeKey, number> | null {
  if (!built) return null;
  return Object.fromEntries(
    Object.entries(built).map(([key, cursor]) => [
      key,
      Math.max(cursor, ownClaimedThrough[key as NomineeKey] ?? cursor),
    ]),
  ) as Record<NomineeKey, number>;
}

export const getCursorChange = (
  built: Cursors | null,
  expected: Cursors | null,
  fresh: Record<NomineeKey, number>,
): CursorChange => {
  if (!built || !expected) return 'concurrent';
  const keys = Object.keys(fresh) as NomineeKey[];
  // A cursor only moves forward: one below what own claims explain is a lagging read, not a claim.
  const movedByOthers = keys.some((key) => {
    const expectedCursor = expected[key];
    return expectedCursor === undefined || fresh[key] > expectedCursor;
  });
  if (movedByOthers) return 'concurrent';
  return keys.some((key) => fresh[key] !== built[key]) ? 'own-claims' : 'none';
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

/** A prepared claim, as the user is asked to confirm it before the wallet opens. */
export type PreparedSummary = {
  batch: ClaimBatch;
  numClaimedEpochs: number;
  entries: Pick<
    PlanEntry,
    'target' | 'chainId' | 'fromEpoch' | 'toEpoch' | 'incentive' | 'returnAmount'
  >[];
  withheldReturns: { chainId: number; amount: bigint }[];
  /** ETH attached to the transaction. */
  value: bigint;
  gas: bigint;
  /** Upper bound of the gas fee in wei; null when it could not be estimated. */
  maxGasCost: bigint | null;
};

export type PreparedSource = {
  batch: ClaimBatch;
  numClaimedEpochs: bigint;
  quotes: {
    chainId: number;
    targets: readonly string[];
    incentives: readonly bigint[];
    returns: readonly bigint[];
    fromEpochs: readonly number[];
    toEpochs: readonly number[];
    withheldUsed: bigint;
  }[];
  fees: { value: bigint; gas: bigint; maxGasCost: bigint | null };
};

export const summarizePrepared = ({
  batch,
  numClaimedEpochs,
  quotes,
  fees,
}: PreparedSource): PreparedSummary => ({
  batch,
  numClaimedEpochs: Number(numClaimedEpochs),
  entries: quotes.flatMap((q) =>
    q.targets.map((target, j) => ({
      target: target as PlanEntry['target'],
      chainId: q.chainId,
      fromEpoch: q.fromEpochs[j],
      toEpoch: q.toEpochs[j],
      incentive: q.incentives[j],
      returnAmount: q.returns[j],
    })),
  ),
  withheldReturns: quotes
    .filter((q) => q.withheldUsed > BigInt(0))
    .map((q) => ({ chainId: q.chainId, amount: q.withheldUsed })),
  value: fees.value,
  gas: fees.gas,
  maxGasCost: fees.maxGasCost,
});

export type ClaimDifference =
  | { kind: 'targets'; before: string[]; after: string[] }
  | { kind: 'numClaimedEpochs'; before: number; after: number }
  | {
      kind: 'epochs';
      key: NomineeKey;
      before: [number, number];
      after: [number, number];
    }
  | { kind: 'incentive' | 'returnAmount'; key: NomineeKey; before: bigint; after: bigint }
  | { kind: 'withheldReturn'; chainId: number; before: bigint; after: bigint }
  | { kind: 'value'; before: bigint; after: bigint };

type Comparable = Pick<
  PreparedSummary,
  'batch' | 'numClaimedEpochs' | 'entries' | 'withheldReturns'
> & {
  value?: bigint;
};

const withheldOf = (c: Comparable, chainId: number) =>
  c.withheldReturns.find((w) => w.chainId === chainId)?.amount ?? BigInt(0);

/**
 * Everything that makes `prepared` a different claim from `reviewed`: the targets (and their
 * order), the epochs each one processes, its incentive and return, the withheld credit used per
 * chain, and, when both carry one, a higher ETH value. Any difference needs a new confirmation.
 * A lower ETH value is not a difference: the user pays less for the same claim.
 */
export const diffClaim = (reviewed: Comparable, prepared: Comparable): ClaimDifference[] => {
  const keysOf = (c: Comparable) => c.entries.map((e) => nomineeKey(e.chainId, e.target));
  const before = keysOf(reviewed);
  const after = keysOf(prepared);
  if (!isEqual(before, after)) return [{ kind: 'targets', before, after }];

  const differences: ClaimDifference[] = [];
  if (reviewed.numClaimedEpochs !== prepared.numClaimedEpochs) {
    differences.push({
      kind: 'numClaimedEpochs',
      before: reviewed.numClaimedEpochs,
      after: prepared.numClaimedEpochs,
    });
  }
  reviewed.entries.forEach((r, i) => {
    const p = prepared.entries[i];
    const key = before[i];
    if (r.fromEpoch !== p.fromEpoch || r.toEpoch !== p.toEpoch) {
      differences.push({
        kind: 'epochs',
        key,
        before: [r.fromEpoch, r.toEpoch],
        after: [p.fromEpoch, p.toEpoch],
      });
    }
    if (r.incentive !== p.incentive) {
      differences.push({ kind: 'incentive', key, before: r.incentive, after: p.incentive });
    }
    if (r.returnAmount !== p.returnAmount) {
      differences.push({
        kind: 'returnAmount',
        key,
        before: r.returnAmount,
        after: p.returnAmount,
      });
    }
  });
  const chainIds = [...new Set(reviewed.entries.map((e) => e.chainId))];
  chainIds.forEach((chainId) => {
    const b = withheldOf(reviewed, chainId);
    const a = withheldOf(prepared, chainId);
    if (a !== b) differences.push({ kind: 'withheldReturn', chainId, before: b, after: a });
  });
  if (
    reviewed.value !== undefined &&
    prepared.value !== undefined &&
    prepared.value > reviewed.value
  ) {
    differences.push({ kind: 'value', before: reviewed.value, after: prepared.value });
  }
  return differences;
};

/** The cursor each target of a confirmed claim moves to: the end of its prepared window. */
export const claimedThroughOfPrepared = (prepared: Pick<PreparedSummary, 'entries'>): Cursors =>
  Object.fromEntries(prepared.entries.map((e) => [nomineeKey(e.chainId, e.target), e.toEpoch]));
