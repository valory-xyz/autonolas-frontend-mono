import { useEffect, useRef, useState } from 'react';
import type { Address } from 'viem';
import { mainnet } from 'viem/chains';
import { useWriteContract } from 'wagmi';

import { DISPENSER } from 'libs/util-contracts/src/lib/abiAndAddresses';

import { getArbitrumBridgePayload, isOrbitChainId } from 'common-util/functions/arbitrum-bridge';
import {
  type ActionAvailability,
  UNVERIFIED_MESSAGE,
  checkActionAvailability,
} from 'common-util/functions/dispenser-availability';

type ClaimStakingIncentivesBatchProps = {
  onSuccess: () => void;
  onError: (error: Error) => void;
  /** Called instead of opening the wallet when the claim would fail the pause check. */
  onUnavailable: (availability: Exclude<ActionAvailability, { status: 'available' }>) => void;
  /** Reads the pause state now; injectable for tests. */
  checkAvailability?: () => Promise<ActionAvailability>;
};

const checkStakingClaimAvailability = () => checkActionAvailability('claimStakingIncentives');

export const useClaimStakingIncentivesBatch = ({
  onSuccess,
  onError,
  onUnavailable,
  checkAvailability = checkStakingClaimAvailability,
}: ClaimStakingIncentivesBatchProps) => {
  const { writeContract, isPending: isWritePending } = useWriteContract();
  const [isEstimating, setIsEstimating] = useState(false);
  const [isCheckingAvailability, setIsCheckingAvailability] = useState(false);
  const mountedRef = useRef(true);

  useEffect(() => {
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const claimIncentivesForBatch = async (batch: [number[], Address[][]]) => {
    const [chainIds, stakingTargets] = batch;

    const bridgePayloads: `0x${string}`[] = chainIds.map(() => '0x');
    const valueAmounts: bigint[] = chainIds.map(() => BigInt(0));

    // Orbit chains (Arbitrum One, Robinhood Chain) bridge through retryable tickets and need
    // a gas-priced payload plus ETH; every other chain claims with `0x` and zero value.
    const orbitClaims = chainIds.flatMap((chainId, index) =>
      isOrbitChainId(chainId) ? [{ chainId, index }] : [],
    );

    if (orbitClaims.length > 0) {
      if (mountedRef.current) setIsEstimating(true);
      try {
        // Each estimate is several RPC round-trips, so run the chains concurrently.
        const estimates = await Promise.all(
          orbitClaims.map(({ chainId, index }) =>
            getArbitrumBridgePayload(stakingTargets[index], chainId).then((result) => ({
              ...result,
              index,
            })),
          ),
        );
        for (const { index, bridgePayload, value } of estimates) {
          bridgePayloads[index] = bridgePayload;
          valueAmounts[index] = value;
        }
      } catch (error) {
        onError(error instanceof Error ? error : new Error('Failed to estimate bridge gas'));
        return;
      } finally {
        if (mountedRef.current) setIsEstimating(false);
      }
    }

    const totalValue = valueAmounts.reduce((sum, v) => sum + v, BigInt(0));

    // Re-read the pause state as the last step before the wallet opens: a pause can land while the
    // modal is open or while the bridge estimate runs, and the wallet must not be asked to sign a
    // claim the Dispenser will reject or whose availability could not be read.
    if (mountedRef.current) setIsCheckingAvailability(true);
    let availability: ActionAvailability;
    try {
      availability = await checkAvailability();
    } catch (error) {
      console.error('Failed to check staking claim availability', error);
      availability = { status: 'unverified', reason: UNVERIFIED_MESSAGE };
    } finally {
      if (mountedRef.current) setIsCheckingAvailability(false);
    }
    if (availability.status !== 'available') {
      onUnavailable(availability);
      return;
    }

    return writeContract(
      {
        address: DISPENSER.addresses[mainnet.id],
        abi: DISPENSER.abi,
        chainId: mainnet.id,
        functionName: 'claimStakingIncentivesBatch',
        args: [
          BigInt(1), // numClaimedEpochs
          chainIds.map((id) => BigInt(id)),
          stakingTargets,
          bridgePayloads,
          valueAmounts,
        ],
        value: totalValue,
      },
      { onSuccess, onError },
    );
  };

  return {
    claimIncentivesForBatch,
    isPending: isWritePending || isEstimating || isCheckingAvailability,
    isEstimating,
    isCheckingAvailability,
  };
};
