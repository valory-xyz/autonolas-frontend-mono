import { LeaderboardUser } from 'store/types';

/** What the leaderboard table renders. Server-rendered rows carry only this. */
export type LeaderboardRow = Pick<
  LeaderboardUser,
  'id' | 'rank' | 'points' | 'wallet_address' | 'twitter_handle' | 'discord_handle'
>;
