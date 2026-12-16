import { type QueryClient, useQuery, useQueryClient } from '@tanstack/react-query';
import { useCallback } from 'react';

import {
  type ObservedAvailability,
  checkStakingClaimAvailability,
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

/** Keeps a slow poll from overwriting a newer pre-wallet check in the shared cache. */
export const recordAvailability = (queryClient: QueryClient, incoming: ObservedAvailability) =>
  queryClient.setQueryData<ObservedAvailability>(STAKING_CLAIM_AVAILABILITY_QUERY_KEY, (current) =>
    newestOf(current, incoming),
  );

/** Polls staking claim availability and exposes the latest verified or unverified reading. */
export const useStakingClaimAvailability = ({
  enabled = true,
  pollIntervalMs,
}: { enabled?: boolean; pollIntervalMs?: number } = {}) => {
  const queryClient = useQueryClient();
  const { data } = useQuery({
    queryKey: STAKING_CLAIM_AVAILABILITY_QUERY_KEY,
    queryFn: () => checkStakingClaimAvailability(),
    structuralSharing: (current, incoming) =>
      newestOf(current as ObservedAvailability | undefined, incoming as ObservedAvailability),
    enabled,
    refetchInterval: pollIntervalMs ?? false,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });

  const checkNow = useCallback(
    async (blockNumber?: bigint) => {
      const fresh = await checkStakingClaimAvailability(() => readPauseReadings(blockNumber));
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
  return { availability, checkNow, readCachedAvailability };
};
