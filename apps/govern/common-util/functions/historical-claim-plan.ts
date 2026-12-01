import type { Hex } from 'viem';

import type { ClaimBatch } from './staking-incentives-claim';

/**
 * Builds the default claim plan from each staking target's unprocessed epochs.
 *
 * Contract facts this relies on (new Dispenser, verified source `contracts/Dispenser.sol`):
 * - A claim processes the epochs `[cursor, min(cursor + numClaimedEpochs, bound))` of every target
 *   in it, where `cursor = mapLastClaimedStakingEpochs(target)` and `bound` is the current epoch,
 *   or the removal epoch for a removed nominee, whichever is lower. `numClaimedEpochs` may not
 *   exceed `maxNumClaimingEpochs`, so reaching epoch `e` needs every epoch from the cursor to `e`
 *   processed first, in order.
 * - An epoch with zero total vote weight returns its whole staking incentive to inflation, once:
 *   the first claim (or `retain()`) that processes it sets `mapZeroWeightEpochRefunded`, and later
 *   ones skip it.
 * - Every target in a claim must have unprocessed epochs left, or the whole claim reverts.
 *
 * Plan rules:
 * - An epoch has an effect when it pays a staking incentive or returns an amount to inflation.
 * - A target is planned up to its last epoch with an effect. Earlier epochs without one are kept,
 *   because the cursor must pass them; epochs after it are left out (no trailing cleanup).
 * - A target with no effect in any epoch is left out (a wholly zero-effect range).
 * - Steps run in cursor order: step `r` advances every planned target by one window. A target's
 *   final window is shortened to end at its last epoch with an effect, so a claim never advances
 *   a cursor past epochs nobody needs processed; targets that need different final windows go in
 *   different transactions (each transaction has one `numClaimedEpochs`).
 * - A target whose quote does not cover its whole range is unverified: it is shown, with the
 *   reason, but never planned, so no step in the default send path rests on an incomplete quote.
 * - Withheld OLAS a chain holds covers that chain's incentives first; the covered part is
 *   returned to staking inflation (`_calculateStakingIncentivesBatch`), step by step in order.
 */

export type EpochEffect = {
  epoch: number;
  incentive: bigint;
  returnAmount: bigint;
  /** A zero-total-weight epoch whose refund is still pending: only its first processor returns it. */
  zeroWeight: boolean;
};

export type TargetHistory = {
  /** bytes32 nominee account, as the Dispenser takes it. */
  target: Hex;
  chainId: number;
  /** `mapLastClaimedStakingEpochs`: the first unprocessed epoch. */
  cursor: number;
  /** Exclusive upper bound: the current epoch, or the removal epoch if lower. */
  bound: number;
  /** `mapRemovedNomineeEpochs`, 0 when the nominee was not removed. */
  removedEpoch: number;
  /** Quoted effects for the epochs `cursor, cursor + 1, ...`; shorter than the range when incomplete. */
  epochs: EpochEffect[];
  /** Why the quote stops before `bound`, or why there is none. */
  incompleteReason?: string;
};

export type PlanEntry = {
  target: Hex;
  chainId: number;
  fromEpoch: number;
  /** Exclusive. */
  toEpoch: number;
  incentive: bigint;
  returnAmount: bigint;
  /** No payment and no return: processed only to move the cursor on. */
  isCursorAdvanceOnly: boolean;
  /** Part of this window was not quoted. */
  isUnverified: boolean;
};

export type PlanStep = {
  numClaimedEpochs: number;
  batch: ClaimBatch;
  entries: PlanEntry[];
  incentive: bigint;
  /** Returned by the epochs' own calculation (weights below threshold, caps, zero weight). */
  returnAmount: bigint;
  /** Withheld OLAS used per chain, which the Dispenser also returns to staking inflation. */
  withheldReturns: { chainId: number; amount: bigint }[];
  withheldReturn: bigint;
  isUnverified: boolean;
};

export type TargetPlanStatus = 'planned' | 'no-effect' | 'unverified';

export type TargetPlan = {
  target: Hex;
  chainId: number;
  cursor: number;
  bound: number;
  removedEpoch: number;
  status: TargetPlanStatus;
  /** Last epoch with an effect, if any. */
  lastEffectEpoch: number | null;
  /** Epochs before `lastEffectEpoch` that only advance the cursor. */
  advanceOnlyEpochs: number[];
  /** Epochs with a payment or a return. */
  effectEpochs: number[];
  /** A zero-weight refund shared with a target that processes the epoch first. */
  sharedRefundEpochs: number[];
  stepCount: number;
  incentive: bigint;
  returnAmount: bigint;
  unverifiedReason: string | null;
};

export type ClaimPlan = {
  steps: PlanStep[];
  targets: TargetPlan[];
  incentive: bigint;
  returnAmount: bigint;
  withheldReturn: bigint;
  /** False when any planned window or any skipped target rests on an incomplete quote. */
  isComplete: boolean;
  maxNumClaimingEpochs: number;
  maxNumStakingTargets: number;
};

type BuildClaimPlanParams = {
  histories: TargetHistory[];
  maxNumClaimingEpochs: number;
  maxNumStakingTargets: number;
  /** `mapChainIdWithheldAmounts` per chain, read with the cursors. */
  withheldByChain?: Partial<Record<number, bigint>>;
};

const ZERO = BigInt(0);
const MAX_REFUND_ITERATIONS = 16;

const hasEffect = (incentive: bigint, returnAmount: bigint) =>
  incentive > ZERO || returnAmount > ZERO;

/** The Dispenser requires strictly ascending targets; compare them as numbers. */
const compareTargets = (a: Hex, b: Hex) => {
  const x = BigInt(a);
  const y = BigInt(b);
  return x < y ? -1 : x > y ? 1 : 0;
};

const keyOf = (h: Pick<TargetHistory, 'target' | 'chainId'>) => `${h.chainId}:${h.target}`;

/** Effects after removing zero-weight refunds owned by another target. */
const effectiveEpochs = (history: TargetHistory, notOwned: Set<number>) =>
  history.epochs.map((effect) =>
    effect.zeroWeight && notOwned.has(effect.epoch)
      ? { ...effect, incentive: ZERO, returnAmount: ZERO }
      : effect,
  );

const lastEffectIndex = (epochs: EpochEffect[]) => {
  for (let i = epochs.length - 1; i >= 0; i--) {
    if (hasEffect(epochs[i].incentive, epochs[i].returnAmount)) return i;
  }
  return -1;
};

type Draft = {
  history: TargetHistory;
  epochs: EpochEffect[];
  lastIndex: number;
  stepCount: number;
};

type Scheduled = {
  numClaimedEpochs: number;
  drafts: Draft[];
  windows: { fromEpoch: number; toEpoch: number }[];
};

/** Epochs `draft` needs processed in `round`: a full window, or what is left in its last one. */
const needIn = (draft: Draft, round: number, window: number) =>
  Math.min(window, draft.lastIndex + 1 - round * window);

/**
 * Orders active targets into transactions for each round: grouped by the window they need
 * (largest first), then chains ascending and targets ascending, at most `perChain` per chain.
 */
const scheduleSteps = (drafts: Draft[], window: number, perChain: number): Scheduled[] => {
  const maxSteps = Math.max(0, ...drafts.map((d) => d.stepCount));
  const scheduled: Scheduled[] = [];
  for (let round = 0; round < maxSteps; round++) {
    const active = drafts.filter((d) => d.stepCount > round);
    const needs = [...new Set(active.map((d) => needIn(d, round, window)))].sort((a, b) => b - a);
    needs.forEach((need) => {
      const byChain = new Map<number, Draft[]>();
      active
        .filter((d) => needIn(d, round, window) === need)
        .forEach((d) => {
          byChain.set(d.history.chainId, [...(byChain.get(d.history.chainId) ?? []), d]);
        });
      const chainIds = [...byChain.keys()].sort((a, b) => a - b);
      chainIds.forEach((chainId) =>
        byChain.get(chainId)?.sort((a, b) => compareTargets(a.history.target, b.history.target)),
      );
      const chunkCount = Math.max(
        ...chainIds.map((chainId) => Math.ceil((byChain.get(chainId)?.length ?? 0) / perChain)),
      );
      for (let chunk = 0; chunk < chunkCount; chunk++) {
        const inTx = chainIds.flatMap(
          (chainId) => byChain.get(chainId)?.slice(chunk * perChain, (chunk + 1) * perChain) ?? [],
        );
        if (inTx.length === 0) continue;
        scheduled.push({
          numClaimedEpochs: need,
          drafts: inTx,
          // Every earlier round processed a full window, so this one starts `round` windows in.
          windows: inTx.map((d) => {
            const fromEpoch = d.history.cursor + round * window;
            return { fromEpoch, toEpoch: Math.min(fromEpoch + need, d.history.bound) };
          }),
        });
      }
    });
  }
  return scheduled;
};

const draftsFor = (histories: TargetHistory[], owners: Map<number, string>, window: number) =>
  histories.map((history): Draft => {
    const key = keyOf(history);
    const notOwned = new Set(
      history.epochs
        .filter((e) => e.zeroWeight && owners.has(e.epoch) && owners.get(e.epoch) !== key)
        .map((e) => e.epoch),
    );
    const epochs = effectiveEpochs(history, notOwned);
    const lastIndex = lastEffectIndex(epochs);
    return {
      history,
      epochs,
      lastIndex,
      stepCount: lastIndex < 0 ? 0 : Math.floor(lastIndex / window) + 1,
    };
  });

/**
 * Assigns each pending zero-weight refund to the first planned window that processes it. A target
 * whose plan shrinks can hand an epoch to the next one, so this repeats until stable.
 */
const assignZeroWeightOwners = (histories: TargetHistory[], window: number, perChain: number) => {
  let owners = new Map<number, string>();
  for (let iteration = 0; iteration < MAX_REFUND_ITERATIONS; iteration++) {
    const scheduled = scheduleSteps(draftsFor(histories, owners, window), window, perChain);
    const next = new Map<number, string>();
    scheduled.forEach(({ drafts, windows }) =>
      drafts.forEach((draft, i) => {
        draft.history.epochs.forEach((effect) => {
          const inWindow =
            effect.epoch >= windows[i].fromEpoch && effect.epoch < windows[i].toEpoch;
          if (effect.zeroWeight && inWindow && !next.has(effect.epoch)) {
            next.set(effect.epoch, keyOf(draft.history));
          }
        });
      }),
    );
    const stable =
      next.size === owners.size && [...next].every(([epoch, key]) => owners.get(epoch) === key);
    owners = next;
    if (stable) return { owners, converged: true };
  }
  return { owners, converged: false };
};

const sumWindow = (epochs: EpochEffect[], cursor: number, fromEpoch: number, toEpoch: number) => {
  let incentive = ZERO;
  let returnAmount = ZERO;
  for (let epoch = fromEpoch; epoch < toEpoch; epoch++) {
    const effect = epochs[epoch - cursor];
    if (!effect) continue;
    incentive += effect.incentive;
    returnAmount += effect.returnAmount;
  }
  return { incentive, returnAmount };
};

const unverifiedReasonOf = (history: TargetHistory) => {
  const fullRange = history.bound - history.cursor;
  if (history.epochs.length >= fullRange && !history.incompleteReason) return null;
  return (
    history.incompleteReason ??
    `Quoted ${history.epochs.length} of ${fullRange} unprocessed epochs.`
  );
};

export const buildClaimPlan = ({
  histories,
  maxNumClaimingEpochs,
  maxNumStakingTargets,
  withheldByChain = {},
}: BuildClaimPlanParams): ClaimPlan => {
  if (!Number.isInteger(maxNumClaimingEpochs) || maxNumClaimingEpochs < 1) {
    throw new Error(`maxNumClaimingEpochs must be a positive integer, got ${maxNumClaimingEpochs}`);
  }
  if (!Number.isInteger(maxNumStakingTargets) || maxNumStakingTargets < 1) {
    throw new Error(`maxNumStakingTargets must be a positive integer, got ${maxNumStakingTargets}`);
  }
  const window = maxNumClaimingEpochs;
  const claimable = histories.filter((h) => h.cursor > 0 && h.cursor < h.bound);
  const unverified = new Map<TargetHistory, string>();
  claimable.forEach((h) => {
    const reason = unverifiedReasonOf(h);
    if (reason) unverified.set(h, reason);
  });

  let verified = claimable.filter((h) => !unverified.has(h));
  let assignment = assignZeroWeightOwners(verified, window, maxNumStakingTargets);
  if (!assignment.converged) {
    // Which claim returns a shared zero-weight epoch could not be settled: those targets are not
    // planned, so every planned return is one the contract will make.
    verified.forEach((h) => {
      if (h.epochs.some((e) => e.zeroWeight)) {
        unverified.set(h, 'Which claim returns a shared zero-weight epoch could not be settled.');
      }
    });
    verified = verified.filter((h) => !unverified.has(h));
    assignment = assignZeroWeightOwners(verified, window, maxNumStakingTargets);
  }
  const drafts = draftsFor(verified, assignment.owners, window);
  const scheduled = scheduleSteps(drafts, window, maxNumStakingTargets);

  // Withheld OLAS per chain, consumed in step order as the Dispenser does.
  const withheldLeft = new Map<number, bigint>(
    Object.entries(withheldByChain).map(([chainId, amount]) => [Number(chainId), amount ?? ZERO]),
  );

  const steps: PlanStep[] = scheduled.map(({ numClaimedEpochs, drafts: inTx, windows }) => {
    const entries = inTx.map((draft, i): PlanEntry => {
      const { fromEpoch, toEpoch } = windows[i];
      const sum = sumWindow(draft.epochs, draft.history.cursor, fromEpoch, toEpoch);
      return {
        target: draft.history.target,
        chainId: draft.history.chainId,
        fromEpoch,
        toEpoch,
        ...sum,
        isCursorAdvanceOnly: !hasEffect(sum.incentive, sum.returnAmount),
        isUnverified: false,
      };
    });
    const chainIds = [...new Set(entries.map((e) => e.chainId))];
    const batch: ClaimBatch = [
      chainIds,
      chainIds.map((chainId) => entries.filter((e) => e.chainId === chainId).map((e) => e.target)),
    ];
    const withheldReturns = chainIds.flatMap((chainId) => {
      const chainIncentive = entries
        .filter((e) => e.chainId === chainId)
        .reduce((sum, e) => sum + e.incentive, ZERO);
      const left = withheldLeft.get(chainId) ?? ZERO;
      const used = chainIncentive < left ? chainIncentive : left;
      if (used === ZERO) return [];
      withheldLeft.set(chainId, left - used);
      return [{ chainId, amount: used }];
    });
    return {
      numClaimedEpochs,
      batch,
      entries,
      incentive: entries.reduce((s, e) => s + e.incentive, ZERO),
      returnAmount: entries.reduce((s, e) => s + e.returnAmount, ZERO),
      withheldReturns,
      withheldReturn: withheldReturns.reduce((s, w) => s + w.amount, ZERO),
      isUnverified: false,
    };
  });

  const plannedTargets: TargetPlan[] = drafts.map((draft) => {
    const { history, epochs, lastIndex, stepCount } = draft;
    const sharedRefundEpochs = history.epochs
      .filter((e, i) => e.zeroWeight && !hasEffect(epochs[i].incentive, epochs[i].returnAmount))
      .map((e) => e.epoch);
    const planned = epochs.slice(0, lastIndex + 1);
    const plannedEntries = steps.flatMap((s) =>
      s.entries.filter((e) => e.target === history.target && e.chainId === history.chainId),
    );
    return {
      target: history.target,
      chainId: history.chainId,
      cursor: history.cursor,
      bound: history.bound,
      removedEpoch: history.removedEpoch,
      status: lastIndex >= 0 ? 'planned' : 'no-effect',
      lastEffectEpoch: lastIndex >= 0 ? history.cursor + lastIndex : null,
      advanceOnlyEpochs: planned
        .filter((e) => !hasEffect(e.incentive, e.returnAmount))
        .map((e) => e.epoch),
      effectEpochs: planned
        .filter((e) => hasEffect(e.incentive, e.returnAmount))
        .map((e) => e.epoch),
      sharedRefundEpochs,
      stepCount,
      incentive: plannedEntries.reduce((s, e) => s + e.incentive, ZERO),
      returnAmount: plannedEntries.reduce((s, e) => s + e.returnAmount, ZERO),
      unverifiedReason: null,
    };
  });
  const unverifiedTargets: TargetPlan[] = [...unverified].map(([history, reason]) => ({
    target: history.target,
    chainId: history.chainId,
    cursor: history.cursor,
    bound: history.bound,
    removedEpoch: history.removedEpoch,
    status: 'unverified',
    lastEffectEpoch: null,
    advanceOnlyEpochs: [],
    effectEpochs: [],
    sharedRefundEpochs: [],
    stepCount: 0,
    incentive: ZERO,
    returnAmount: ZERO,
    unverifiedReason: reason,
  }));

  return {
    steps,
    targets: [...plannedTargets, ...unverifiedTargets],
    incentive: steps.reduce((s, step) => s + step.incentive, ZERO),
    returnAmount: steps.reduce((s, step) => s + step.returnAmount, ZERO),
    withheldReturn: steps.reduce((s, step) => s + step.withheldReturn, ZERO),
    isComplete: unverifiedTargets.length === 0,
    maxNumClaimingEpochs,
    maxNumStakingTargets,
  };
};
