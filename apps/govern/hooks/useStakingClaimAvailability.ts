import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import {
  type ObservedAvailability,
  checkActionAvailability,
  isNewerObservation,
  readPauseReadings,
} from 'common-util/functions/dispenser-availability';

export const STAKING_CLAIM_AVAILABILITY_QUERY_KEY = [
  'govern',
  'dispenser-availability',
  'claimStakingIncentives',
] as const;

/** How often an open claim view re-reads the pause state, so a pause that lands is shown. */
export const AVAILABILITY_POLL_MS = 15_000;

export type StakingClaimAvailability = ObservedAvailability | { status: 'checking' };

/** `incoming` unless `current` was observed after it (see `isNewerObservation`). */
const newestOf = (current: ObservedAvailability | undefined, incoming: ObservedAvailability) =>
  current?.observed && isNewerObservation(current.observed, incoming.observed) ? current : incoming;

/**
 * Writes a reading into the shared query unless a newer one is already there, so the pre-wallet
 * recheck and the poll can resolve in any order without an older result winning.
 */
export const recordAvailability = (queryClient: QueryClient, incoming: ObservedAvailability) =>
  queryClient.setQueryData<ObservedAvailability>(STAKING_CLAIM_AVAILABILITY_QUERY_KEY, (current) =>
    newestOf(current, incoming),
  );

/**
 * Whether staking incentive claims pass the Dispenser's pause check. `checkActionAvailability`
 * never throws, so a failed read is `unverified`, never `available`.
 */
export const useStakingClaimAvailability = ({
  enabled = true,
  pollIntervalMs,
}: { enabled?: boolean; pollIntervalMs?: number } = {}) => {
  const queryClient = useQueryClient();
  const { data, refetch, isFetching } = useQuery({
    queryKey: STAKING_CLAIM_AVAILABILITY_QUERY_KEY,
    queryFn: () => checkActionAvailability('claimStakingIncentives'),
    // Compare at the cache write so a completed poll cannot overwrite a newer pre-wallet read.
    structuralSharing: (current, incoming) =>
      newestOf(current as ObservedAvailability | undefined, incoming as ObservedAvailability),
    enabled,
    refetchInterval: pollIntervalMs ?? false,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });

  const recheck = useCallback(async () => {
    const result = await refetch();
    return result.data;
  }, [refetch]);

  const checkNow = useCallback(
    async (blockNumber?: bigint) => {
      const fresh = await checkActionAvailability('claimStakingIncentives', () =>
        readPauseReadings(blockNumber),
      );
      const latest = recordAvailability(queryClient, fresh) ?? fresh;
      return latest.status === 'available' ? fresh : latest;
    },
    [queryClient],
  );

  const readCachedAvailability = useCallback(
    () => queryClient.getQueryData<ObservedAvailability>(STAKING_CLAIM_AVAILABILITY_QUERY_KEY),
    [queryClient],
  );

  const availability: StakingClaimAvailability = data ?? { status: 'checking' };
  return { availability, isFetching, recheck, checkNow, readCachedAvailability };
};
