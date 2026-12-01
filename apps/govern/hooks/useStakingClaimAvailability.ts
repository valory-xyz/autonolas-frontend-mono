import { useQuery } from '@tanstack/react-query';
import { useCallback } from 'react';

import {
  type ActionAvailability,
  checkActionAvailability,
} from 'common-util/functions/dispenser-availability';

export const STAKING_CLAIM_AVAILABILITY_QUERY_KEY = [
  'govern',
  'dispenser-availability',
  'claimStakingIncentives',
] as const;

/** How often an open claim view re-reads the pause state, so a pause that lands is shown. */
export const AVAILABILITY_POLL_MS = 15_000;

export type StakingClaimAvailability = ActionAvailability | { status: 'checking' };

/**
 * Whether staking incentive claims pass the Dispenser's pause check. `checkActionAvailability`
 * never throws, so a failed read is `unverified`, never `available`.
 */
export const useStakingClaimAvailability = ({
  enabled = true,
  pollIntervalMs,
}: { enabled?: boolean; pollIntervalMs?: number } = {}) => {
  const { data, refetch, isFetching } = useQuery({
    queryKey: STAKING_CLAIM_AVAILABILITY_QUERY_KEY,
    queryFn: () => checkActionAvailability('claimStakingIncentives'),
    enabled,
    refetchInterval: pollIntervalMs ?? false,
    refetchOnWindowFocus: true,
    staleTime: 0,
  });

  const recheck = useCallback(async () => {
    const result = await refetch();
    return result.data;
  }, [refetch]);

  const availability: StakingClaimAvailability = data ?? { status: 'checking' };
  return { availability, isFetching, recheck };
};
