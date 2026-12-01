import { useEffect, useMemo, useCallback, useRef, useState } from 'react';
import { useStore } from 'react-redux';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { useAccount } from 'wagmi';

import { pruneOwnClaims, reconcilePendingClaims } from 'store/govern';
import { type RootState, useAppDispatch } from 'store/index';
import { getErrorMessage } from 'libs/util-functions/src';

import {
  type ClaimableBatchesRefresh,
  type Cursors,
  getCursorChange,
  getExpectedCursors,
  getRefreshChange,
} from 'common-util/functions/claim-batches';
import { type NomineeKey, nomineeKey } from 'common-util/functions/nominee-key';
import {
  buildClaimPlan,
  type ClaimPlan,
  type PlanStep,
  type TargetHistory,
} from 'common-util/functions/historical-claim-plan';
import {
  type ClaimPlanInputs,
  readClaimPlanInputs,
} from 'common-util/functions/historical-claim-reads';

export const CLAIM_PLAN_QUERY_KEY = ['govern', 'historical-claim-plan'] as const;

/** Cursors keyed by chain and address together: one staking address on two chains is two. */
const cursorsOf = (inputs: ClaimPlanInputs): Record<NomineeKey, number> =>
  Object.fromEntries(
    inputs.candidates.map((c) => [nomineeKey(c.chainId, c.target), c.cursor]),
  ) as Record<NomineeKey, number>;

/**
 * Starts each history at the cursor this user's own confirmed claims moved it to. A read can lag
 * those claims, and a plan built from it alone would offer epochs they already processed.
 */
const applyOwnClaims = (histories: TargetHistory[], own: Cursors): TargetHistory[] =>
  histories.map((history) => {
    const ownThrough = own[nomineeKey(history.chainId, history.target)];
    const expected = Math.max(history.cursor, ownThrough ?? history.cursor);
    if (expected === history.cursor) return history;
    return {
      ...history,
      cursor: expected,
      epochs: history.epochs.slice(expected - history.cursor),
    };
  });

export const buildPlanFromInputs = (inputs: ClaimPlanInputs, own: Cursors): ClaimPlan =>
  buildClaimPlan({
    histories: applyOwnClaims(inputs.histories, own),
    maxNumClaimingEpochs: inputs.bounds.maxNumClaimingEpochs,
    maxNumStakingTargets: inputs.bounds.maxNumStakingTargets,
    withheldByChain: inputs.withheldByChain,
  });

/**
 * The default claim plan: every eligible unprocessed epoch of current and removed nominees,
 * quoted historically and ordered by cursor (see `historical-claim-plan.ts`). Its steps are the
 * transactions; the claim hook always sends the first one, and the plan is rebuilt from fresh
 * cursors after each confirmation.
 */
export const useClaimableNomineesBatches = () => {
  const { address: account } = useAccount();
  const queryClient = useQueryClient();
  const queryKey = useMemo(() => [...CLAIM_PLAN_QUERY_KEY, account ?? null] as const, [account]);

  const {
    data: inputs,
    error: inputsError,
    isLoading: isInputsLoading,
  } = useQuery({
    queryKey,
    queryFn: () => {
      if (!account) throw new Error('Connect a wallet to load the claim plan.');
      return readClaimPlanInputs(account);
    },
    enabled: !!account,
    staleTime: Infinity,
    refetchOnWindowFocus: false,
    retry: false,
  });

  const store = useStore<RootState>();
  const dispatch = useAppDispatch();
  // In the store, so a claim confirmed after its modal closed still counts in the next one.
  const readOwnClaims = useCallback(
    (): Cursors => store.getState().govern.ownClaimedThrough,
    [store],
  );

  // Bumped by a refresh, so the shown plan takes up claims recorded since it was built.
  const [refreshCount, setRefreshCount] = useState(0);

  const { plan, buildError, builtWithOwnClaims } = useMemo((): {
    plan: ClaimPlan | null;
    buildError: unknown;
    builtWithOwnClaims: Cursors;
  } => {
    const own = readOwnClaims();
    if (!inputs) return { plan: null, buildError: null, builtWithOwnClaims: own };
    try {
      return { plan: buildPlanFromInputs(inputs, own), buildError: null, builtWithOwnClaims: own };
    } catch (error) {
      return { plan: null, buildError: error, builtWithOwnClaims: own };
    }
    // The body does not read `refreshCount`; it is listed only to force the rebuild.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [inputs, readOwnClaims, refreshCount]);
  const shownOwnClaims = useRef(builtWithOwnClaims);
  shownOwnClaims.current = builtWithOwnClaims;

  const readError = inputsError ?? buildError;
  useEffect(() => {
    if (readError) console.error('Could not build the staking incentives claim plan', readError);
  }, [readError]);
  const claimableBatchesError = readError ? getErrorMessage(readError) : null;

  const isLoading = !readError && (isInputsLoading || (!!account && !inputs));

  const clearClaimableBatches = useCallback(async () => {
    await queryClient.removeQueries({ queryKey: CLAIM_PLAN_QUERY_KEY });
  }, [queryClient]);

  // The inputs the plan was last built from, so a refresh can tell whether any cursor moved.
  const builtFrom = useRef(inputs ?? null);
  builtFrom.current = inputs ?? null;

  // A claim sent before a reload (or whose receipt was never seen) is settled once fresh cursors
  // show its windows processed; until then it keeps further claims refused.
  useEffect(() => {
    if (account && inputs)
      dispatch(reconcilePendingClaims({ account, cursors: cursorsOf(inputs) }));
  }, [account, inputs, dispatch]);

  /**
   * Re-reads the limits, the cursors and the historical quotes, and rebuilds the plan. Throws
   * when a read fails, so a failed refresh never reads as "nothing left to claim".
   */
  const refetchClaimableBatches = useCallback(async (): Promise<
    ClaimableBatchesRefresh<PlanStep>
  > => {
    if (!account) throw new Error('Connect a wallet to refresh the claim plan.');
    const fresh = await readClaimPlanInputs(account);
    const freshCursors = cursorsOf(fresh);
    const previous = builtFrom.current ? cursorsOf(builtFrom.current) : null;
    const own = readOwnClaims();
    const change = getRefreshChange(
      getCursorChange(previous, getExpectedCursors(previous, own), freshCursors),
      getExpectedCursors(previous, shownOwnClaims.current),
      getExpectedCursors(freshCursors, own),
    );
    builtFrom.current = fresh;
    queryClient.setQueryData(queryKey, fresh);
    dispatch(reconcilePendingClaims({ account, cursors: freshCursors }));
    dispatch(pruneOwnClaims(freshCursors));
    setRefreshCount((count) => count + 1);
    return { steps: buildPlanFromInputs(fresh, readOwnClaims()).steps, change };
  }, [account, queryClient, queryKey, readOwnClaims, dispatch]);

  return {
    plan,
    bounds: inputs?.bounds ?? null,
    nomineesToClaimBatches: plan?.steps ?? [],
    claimableBatchesError,
    isLoadingClaimableBatches: isLoading,
    clearClaimableBatches,
    refetchClaimableBatches,
  };
};
