import { lowerCase, orderBy } from 'lodash';

import { getName } from 'common-util/functions';
import { LeaderboardUser } from 'store/types';

/** Ranks users by points, then name; equal points share a rank. Used by the store. */
export const getRankedUsers = (leaderboard: LeaderboardUser[]): LeaderboardUser[] => {
  // orderBy (sort) 1. points, 2. name
  const users = orderBy(
    leaderboard,
    [(user) => user.points, (user) => lowerCase(getName(user))],
    ['desc', 'asc'],
  );

  const rankedUsers: LeaderboardUser[] = [];
  users.forEach((user, index) => {
    // setting rank for the first index
    if (index === 0) {
      rankedUsers.push({ ...user, rank: 1 });
    } else {
      const previousUser = rankedUsers[index - 1];
      const rank =
        previousUser.points === user.points ? previousUser.rank : (previousUser.rank || 1) + 1;

      rankedUsers.push({
        ...user,
        rank,
      });
    }
  });

  return rankedUsers;
};

/** What the leaderboard table renders. Server-rendered rows carry only this. */
export type LeaderboardRow = Pick<
  LeaderboardUser,
  'id' | 'rank' | 'points' | 'wallet_address' | 'twitter_handle' | 'discord_handle'
>;
