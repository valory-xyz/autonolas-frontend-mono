import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { createElement, type ReactNode } from 'react';
import { renderHook, act } from '@testing-library/react';
import type { Address } from 'viem';

import { useClaimStakingIncentivesBatch } from './useClaimStakingIncentivesBatch';
import { STAKING_CLAIM_AVAILABILITY_QUERY_KEY } from './useStakingClaimAvailability';
import { ARBITRUM_CHAIN_ID, ROBINHOOD_CHAIN_ID } from 'common-util/functions/arbitrum-bridge';
import type { ObservedAvailability } from 'common-util/functions/dispenser-availability';

// Mock wagmi hooks
const mockWriteContract = jest.fn();

jest.mock('wagmi', () => ({
  useWriteContract: () => ({
    writeContract: mockWriteContract,
    isPending: false,
  }),
}));

// Mock the dispenser contract
jest.mock('libs/util-contracts/src/lib/abiAndAddresses', () => ({
  DISPENSER: {
    addresses: { 1: '0x5650300fCBab43A0D7D02F8Cb5d0f039402593f0' },
    abi: [],
  },
}));

// The availability module's real read path is not used: each test injects `checkAvailability`.
// @wagmi/core ships untransformed ESM; the real read path is covered in dispenser-availability.spec.
jest.mock('@wagmi/core', () => ({
  readContract: jest.fn(),
  readContracts: jest.fn(),
}));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));

// Mock the Arbitrum bridge payload
const mockGetArbitrumBridgePayload = jest.fn();
jest.mock('common-util/functions/arbitrum-bridge', () => ({
  ARBITRUM_CHAIN_ID: 42161,
  ROBINHOOD_CHAIN_ID: 4663,
  isOrbitChainId: (chainId: number) => chainId === 42161 || chainId === 4663,
  getArbitrumBridgePayload: (...args: unknown[]) => mockGetArbitrumBridgePayload(...args),
}));

describe('useClaimStakingIncentivesBatch', () => {
  const onSuccess = jest.fn();
  const onError = jest.fn();
  const onUnavailable = jest.fn();
  const checkAvailability = jest.fn<Promise<ObservedAvailability>, []>();
  const hookProps = () => ({
    onSuccess,
    onError,
    onUnavailable,
    checkAvailability,
  });

  let queryClient: QueryClient;
  const wrapper = ({ children }: { children: ReactNode }) =>
    createElement(QueryClientProvider, { client: queryClient }, children);

  beforeEach(() => {
    jest.clearAllMocks();
    queryClient = new QueryClient();
    checkAvailability.mockResolvedValue({
      status: 'available',
      observed: { seq: 1, blockNumber: 100n },
    });
  });

  it('should use empty payloads and zero values for non-Arbitrum chains', async () => {
    const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });

    const batch: [number[], Address[][]] = [
      [100, 137],
      [
        ['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
        ['0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
      ],
    ];

    await act(async () => {
      await result.current.claimIncentivesForBatch(batch);
    });

    expect(mockGetArbitrumBridgePayload).not.toHaveBeenCalled();
    expect(mockWriteContract).toHaveBeenCalledTimes(1);

    const callArgs = mockWriteContract.mock.calls[0][0];
    expect(callArgs.args[3]).toEqual(['0x', '0x']); // bridgePayloads
    expect(callArgs.args[4]).toEqual([BigInt(0), BigInt(0)]); // valueAmounts
    expect(callArgs.value).toBe(BigInt(0)); // total value
  });

  it('should compute Arbitrum bridge payload when batch includes Arbitrum', async () => {
    const mockPayload = '0x' + 'ab'.repeat(160);
    const mockValue = BigInt('500000000000000');

    mockGetArbitrumBridgePayload.mockResolvedValue({
      bridgePayload: mockPayload,
      value: mockValue,
    });

    const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });

    const arbTargets: Address[] = ['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'];
    const otherTargets: Address[] = ['0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'];

    const batch: [number[], Address[][]] = [
      [100, ARBITRUM_CHAIN_ID],
      [otherTargets, arbTargets],
    ];

    await act(async () => {
      await result.current.claimIncentivesForBatch(batch);
    });

    expect(mockGetArbitrumBridgePayload).toHaveBeenCalledWith(arbTargets, ARBITRUM_CHAIN_ID);
    expect(mockWriteContract).toHaveBeenCalledTimes(1);

    const callArgs = mockWriteContract.mock.calls[0][0];
    expect(callArgs.args[3]).toEqual(['0x', mockPayload]); // bridgePayloads
    expect(callArgs.args[4]).toEqual([BigInt(0), mockValue]); // valueAmounts
    expect(callArgs.value).toBe(mockValue); // total value = sum
  });

  it('should call onError when Arbitrum gas estimation fails', async () => {
    mockGetArbitrumBridgePayload.mockRejectedValue(new Error('Estimation failed'));

    const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });

    const batch: [number[], Address[][]] = [
      [ARBITRUM_CHAIN_ID],
      [['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']],
    ];

    await act(async () => {
      await result.current.claimIncentivesForBatch(batch);
    });

    expect(onError).toHaveBeenCalledWith(expect.objectContaining({ message: 'Estimation failed' }));
    expect(mockWriteContract).not.toHaveBeenCalled();
  });

  it('should handle mixed chains with correct value sum', async () => {
    const mockPayload = '0x' + 'cd'.repeat(160);
    const mockValue = BigInt('1000000000000000');

    mockGetArbitrumBridgePayload.mockResolvedValue({
      bridgePayload: mockPayload,
      value: mockValue,
    });

    const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });

    const batch: [number[], Address[][]] = [
      [10, ARBITRUM_CHAIN_ID, 137],
      [
        ['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
        ['0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
        ['0xcccccccccccccccccccccccccccccccccccccccc'],
      ],
    ];

    await act(async () => {
      await result.current.claimIncentivesForBatch(batch);
    });

    const callArgs = mockWriteContract.mock.calls[0][0];
    // Chain order: Optimism (0x), Arbitrum (payload), Polygon (0x)
    expect(callArgs.args[3]).toEqual(['0x', mockPayload, '0x']);
    expect(callArgs.args[4]).toEqual([BigInt(0), mockValue, BigInt(0)]);
    expect(callArgs.value).toBe(mockValue); // only Arbitrum contributes value
  });

  it('should estimate a payload per Orbit chain and sum their values', async () => {
    const arbPayload = '0x' + 'ab'.repeat(160);
    const arbValue = BigInt('500000000000000');
    const robinhoodPayload = '0x' + 'ef'.repeat(160);
    const robinhoodValue = BigInt('250000000000000');

    mockGetArbitrumBridgePayload.mockImplementation((_targets: Address[], chainId: number) =>
      Promise.resolve(
        chainId === ROBINHOOD_CHAIN_ID
          ? { bridgePayload: robinhoodPayload, value: robinhoodValue }
          : { bridgePayload: arbPayload, value: arbValue },
      ),
    );

    const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });

    const robinhoodTargets: Address[] = ['0xcccccccccccccccccccccccccccccccccccccccc'];
    const batch: [number[], Address[][]] = [
      [ARBITRUM_CHAIN_ID, 100, ROBINHOOD_CHAIN_ID],
      [
        ['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa'],
        ['0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb'],
        robinhoodTargets,
      ],
    ];

    await act(async () => {
      await result.current.claimIncentivesForBatch(batch);
    });

    expect(mockGetArbitrumBridgePayload).toHaveBeenCalledTimes(2);
    expect(mockGetArbitrumBridgePayload).toHaveBeenCalledWith(robinhoodTargets, ROBINHOOD_CHAIN_ID);

    const callArgs = mockWriteContract.mock.calls[0][0];
    expect(callArgs.args[3]).toEqual([arbPayload, '0x', robinhoodPayload]);
    expect(callArgs.args[4]).toEqual([arbValue, BigInt(0), robinhoodValue]);
    expect(callArgs.value).toBe(arbValue + robinhoodValue);
  });
  describe('pause handling', () => {
    const batch: [number[], Address[][]] = [
      [100],
      [['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']],
    ];
    const arbBatch: [number[], Address[][]] = [
      [ARBITRUM_CHAIN_ID],
      [['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']],
    ];

    it('withholds the wallet when a newer poll observed a pause during the final read', async () => {
      let resolveCheck!: (availability: ObservedAvailability) => void;
      checkAvailability.mockImplementationOnce(
        () =>
          new Promise((resolve) => {
            resolveCheck = resolve;
          }),
      );
      const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });
      const newer = {
        status: 'paused',
        reason: 'Paused at 101',
        observed: { seq: 2, blockNumber: 101n },
      };
      await act(async () => {
        const claim = result.current.claimIncentivesForBatch(batch);
        queryClient.setQueryData(STAKING_CLAIM_AVAILABILITY_QUERY_KEY, newer);
        resolveCheck({
          status: 'available',
          observed: { seq: 1, blockNumber: 100n },
        });
        await claim;
      });
      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(onUnavailable).toHaveBeenCalledWith(newer);
      expect(queryClient.getQueryData(STAKING_CLAIM_AVAILABILITY_QUERY_KEY)).toEqual(newer);
    });

    it('normal flow: checks availability, then opens the wallet', async () => {
      const order: string[] = [];
      checkAvailability.mockImplementation(async () => {
        order.push('check');
        return { status: 'available', observed: { seq: 1, blockNumber: 100n } };
      });
      mockWriteContract.mockImplementation(() => order.push('write'));

      const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });
      await act(async () => {
        await result.current.claimIncentivesForBatch(batch);
      });

      expect(order).toEqual(['check', 'write']);
      expect(onUnavailable).not.toHaveBeenCalled();
    });

    it('active pause: withholds the wallet request and reports the reason', async () => {
      const paused = {
        status: 'paused',
        reason: 'staking paused',
        observed: { seq: 1, blockNumber: 100n },
      } as const;
      checkAvailability.mockResolvedValue(paused);

      const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });
      await act(async () => {
        await result.current.claimIncentivesForBatch(batch);
      });

      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(onUnavailable).toHaveBeenCalledWith(paused);
      expect(onError).not.toHaveBeenCalled();
    });

    it('failed read: withholds the wallet request as unverified', async () => {
      const unverified = {
        status: 'unverified',
        reason: 'Unable to verify availability',
        observed: { seq: 1 },
      } as const;
      checkAvailability.mockResolvedValue(unverified);

      const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });
      await act(async () => {
        await result.current.claimIncentivesForBatch(batch);
      });

      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(onUnavailable).toHaveBeenCalledWith(unverified);
    });

    it('withholds the wallet when the final read fails despite newer cached availability', async () => {
      const newer = {
        status: 'available',
        observed: { seq: 9, blockNumber: 101n },
      };
      const failed: ObservedAvailability = {
        status: 'unverified',
        reason: 'Unable to verify availability',
        observed: { seq: 1 },
      };
      queryClient.setQueryData(STAKING_CLAIM_AVAILABILITY_QUERY_KEY, newer);
      checkAvailability.mockResolvedValue(failed);

      const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });
      await act(async () => {
        await result.current.claimIncentivesForBatch(batch);
      });

      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(onUnavailable).toHaveBeenCalledWith(failed);
      expect(queryClient.getQueryData(STAKING_CLAIM_AVAILABILITY_QUERY_KEY)).toEqual(newer);
    });

    it('a throwing check is unverified, never available', async () => {
      jest.spyOn(console, 'error').mockImplementation(() => undefined);
      checkAvailability.mockRejectedValue(new Error('RPC down'));

      const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });
      await act(async () => {
        await result.current.claimIncentivesForBatch(batch);
      });

      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(onUnavailable).toHaveBeenCalledWith({
        status: 'unverified',
        reason: 'Unable to verify availability',
        observed: { seq: expect.any(Number) },
      });
      expect(result.current.isCheckingAvailability).toBe(false);
    });

    it('pause arriving mid-flow (during the bridge estimate) stops the claim before the wallet', async () => {
      let paused = false;
      checkAvailability.mockImplementation(async () =>
        paused
          ? {
              status: 'paused',
              reason: 'paused mid-flow',
              observed: { seq: 2, blockNumber: 100n },
            }
          : { status: 'available', observed: { seq: 1, blockNumber: 100n } },
      );
      mockGetArbitrumBridgePayload.mockImplementation(async () => {
        // Governance pauses while the estimate is in flight.
        paused = true;
        return { bridgePayload: '0x' + 'ab'.repeat(160), value: BigInt(1) };
      });

      const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });
      await act(async () => {
        await result.current.claimIncentivesForBatch(arbBatch);
      });

      expect(mockGetArbitrumBridgePayload).toHaveBeenCalledTimes(1);
      expect(checkAvailability).toHaveBeenCalledTimes(1);
      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(onUnavailable).toHaveBeenCalledWith({
        status: 'paused',
        reason: 'paused mid-flow',
        observed: { seq: 2, blockNumber: 100n },
      });
    });
  });
  describe('closing before the wallet opens', () => {
    const arbBatch: [number[], Address[][]] = [
      [ARBITRUM_CHAIN_ID],
      [['0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa']],
    ];
    const holdEstimate = () => {
      let finish: (value: unknown) => void = () => undefined;
      mockGetArbitrumBridgePayload.mockReturnValue(
        new Promise((resolve) => {
          finish = resolve;
        }),
      );
      return () => finish({ bridgePayload: '0x', value: BigInt(1) });
    };

    it('unmounting during the bridge estimate does not open the wallet', async () => {
      const finish = holdEstimate();
      const { result, unmount } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), {
        wrapper,
      });
      let claim: Promise<unknown> = Promise.resolve();
      act(() => {
        claim = result.current.claimIncentivesForBatch(arbBatch);
      });

      unmount();
      await act(async () => {
        finish();
        await claim;
      });

      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(checkAvailability).not.toHaveBeenCalled();
    });

    it('records a pause from a cancelled final read without opening the wallet', async () => {
      let resolveCheck: (value: ObservedAvailability) => void = () => undefined;
      checkAvailability.mockReturnValue(
        new Promise((resolve) => {
          resolveCheck = resolve;
        }),
      );
      const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });
      let claim: Promise<unknown> = Promise.resolve();
      act(() => {
        claim = result.current.claimIncentivesForBatch([[100], [arbBatch[1][0]]]);
      });

      const paused = {
        status: 'paused',
        reason: 'Paused during the final read',
        observed: { seq: 2, blockNumber: 101n },
      } as const;
      act(() => result.current.cancelPreparedClaim());
      await act(async () => {
        resolveCheck(paused);
        await claim;
      });

      expect(mockWriteContract).not.toHaveBeenCalled();
      expect(onUnavailable).not.toHaveBeenCalled();
      expect(queryClient.getQueryData(STAKING_CLAIM_AVAILABILITY_QUERY_KEY)).toEqual(paused);
    });

    it('a cancelled claim does not block the next one', async () => {
      const { result } = renderHook(() => useClaimStakingIncentivesBatch(hookProps()), { wrapper });
      act(() => result.current.cancelPreparedClaim());

      await act(async () => {
        await result.current.claimIncentivesForBatch([[100], [arbBatch[1][0]]]);
      });

      expect(mockWriteContract).toHaveBeenCalledTimes(1);
    });
  });
});
