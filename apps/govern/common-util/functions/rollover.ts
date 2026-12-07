import { UserVotes } from 'types';
import { Address } from 'viem';

import { RETAINER_ADDRESS } from 'libs/util-constants/src';
import { getBytes32FromAddress } from 'libs/util-functions/src/lib/ethers';

/** Clear staking allocations before moving all voting power to the rollover pool. */
export const getRolloverVotes = (userVotes: Record<string, UserVotes>) => {
  const retainer = getBytes32FromAddress(RETAINER_ADDRESS);
  const entries = Object.entries(userVotes);
  const retainerVote = entries.find(
    ([address]) => address.toLowerCase() === retainer.toLowerCase(),
  );

  // `next.power` is the latest on-chain allocation, expressed as a percentage.
  const votes = entries
    .filter(
      ([address, vote]) => address.toLowerCase() !== retainer.toLowerCase() && vote.next.power > 0,
    )
    .map(([address, vote]) => ({
      address: address as Address,
      chainId: vote.chainId,
      weight: '0',
    }));

  // Release existing allocations first: raising the retainer first can exceed 10,000 bps.
  if (retainerVote?.[1].next.power !== 100) {
    votes.push({ address: retainer, chainId: 1, weight: '10000' });
  }

  return votes;
};
