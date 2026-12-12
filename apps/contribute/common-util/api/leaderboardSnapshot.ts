import { GetStaticProps } from 'next';

import { Campaign } from 'types/moduleDetails';

import { LeaderboardRow } from './leaderboard';

export type LeaderboardSnapshot = {
  users: LeaderboardRow[];
  campaigns: Campaign[];
};

export type LeaderboardPageProps = LeaderboardSnapshot & { snapshotGeneratedAt: string | null };

/** `/` and `/leaderboard` render the same two tables from one set of props. */
export const getLeaderboardStaticProps: GetStaticProps<LeaderboardPageProps> = async () => ({
  props: { users: [], campaigns: [], snapshotGeneratedAt: null },
});
