import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

import type { ObservedAvailability } from 'common-util/functions/dispenser-availability';

import {
  STAKING_CLAIM_AVAILABILITY_QUERY_KEY,
  recordAvailability,
  useStakingClaimAvailability,
} from './useStakingClaimAvailability';

// @wagmi/core ships untransformed ESM; only the pure ordering helper is used from the real module.
jest.mock('@wagmi/core', () => ({
  getBlockNumber: jest.fn(),
  readContract: jest.fn(),
  readContracts: jest.fn(),
}));
jest.mock('common-util/config/wagmi', () => ({ wagmiConfig: {} }));

const mockCheck = jest.fn();
jest.mock('common-util/functions/dispenser-availability', () => ({
  isNewerObservation: jest.requireActual('common-util/functions/dispenser-availability')
    .isNewerObservation,
  checkActionAvailability: (...args: unknown[]) => mockCheck(...args),
}));

let client = new QueryClient();
const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={client}>{children}</QueryClientProvider>
);
const at = (seq: number, blockNumber?: bigint) => ({ observed: { seq, blockNumber } });

describe('useStakingClaimAvailability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
    client = new QueryClient();
  });

  it('is "checking" until the first read resolves, then reports it', async () => {
    mockCheck.mockResolvedValue({ status: 'available', ...at(1) });
    const { result } = renderHook(() => useStakingClaimAvailability(), { wrapper });

    expect(result.current.availability).toEqual({ status: 'checking' });
    await waitFor(() => expect(result.current.availability.status).toBe('available'));
    expect(mockCheck).toHaveBeenCalledWith('claimStakingIncentives');
  });

  it('does not read while disabled', () => {
    renderHook(() => useStakingClaimAvailability({ enabled: false }), { wrapper });
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it('picks up a pause on the next poll', async () => {
    jest.useFakeTimers();
    mockCheck.mockResolvedValueOnce({ status: 'available', ...at(1) });
    mockCheck.mockResolvedValue({ status: 'paused', reason: 'paused', ...at(2) });

    const { result } = renderHook(() => useStakingClaimAvailability({ pollIntervalMs: 1000 }), {
      wrapper,
    });
    await waitFor(() => expect(result.current.availability.status).toBe('available'));

    await act(async () => {
      jest.advanceTimersByTime(1000);
    });
    await waitFor(() => expect(result.current.availability.status).toBe('paused'));
    jest.useRealTimers();
  });

  it('recheck() returns the fresh reading', async () => {
    mockCheck.mockResolvedValueOnce({ status: 'available', ...at(1) });
    mockCheck.mockResolvedValue({ status: 'unverified', reason: 'read failed', ...at(2) });
    const { result } = renderHook(() => useStakingClaimAvailability(), { wrapper });
    await waitFor(() => expect(result.current.availability.status).toBe('available'));

    let fresh: unknown;
    await act(async () => {
      fresh = await result.current.recheck();
    });
    expect(fresh).toEqual({ status: 'unverified', reason: 'read failed', ...at(2) });
  });

  describe('ordering (review A3)', () => {
    const holdCheck = () => {
      let resolve: (value: unknown) => void = () => undefined;
      mockCheck.mockReturnValueOnce(
        new Promise((r) => {
          resolve = r;
        }),
      );
      return resolve;
    };

    it.each([
      ['paused', { status: 'paused', reason: 'found before the wallet', ...at(5) }],
      ['unverified', { status: 'unverified', reason: 'read failed', ...at(5) }],
    ])('an older poll does not overwrite a newer %s result', async (_, newer) => {
      const finishPoll = holdCheck();
      const { result } = renderHook(() => useStakingClaimAvailability(), { wrapper });

      act(() => {
        recordAvailability(client, newer as ObservedAvailability);
      });
      await act(async () => {
        finishPoll({ status: 'available', ...at(4) });
      });
      await waitFor(() => expect(client.isFetching()).toBe(0));

      expect(result.current.availability).toEqual(newer);
    });

    it('preserves a pause recorded as an older poll is completing', async () => {
      const finishPoll = holdCheck();
      renderHook(() => useStakingClaimAvailability(), { wrapper });
      const pause = { status: 'paused', reason: 'block 101', ...at(2, 101n) } as const;

      await act(async () => {
        finishPoll({ status: 'available', ...at(1, 100n) });
        await Promise.resolve();
        recordAvailability(client, pause);
      });
      await waitFor(() => expect(client.isFetching()).toBe(0));

      expect(client.getQueryData(STAKING_CLAIM_AVAILABILITY_QUERY_KEY)).toEqual(pause);
    });

    it('a reading of an older block loses even when it finished later', () => {
      recordAvailability(client, { status: 'paused', reason: 'block 101', ...at(1, BigInt(101)) });
      recordAvailability(client, { status: 'available', ...at(2, BigInt(100)) });
      expect(client.getQueryData(STAKING_CLAIM_AVAILABILITY_QUERY_KEY)).toMatchObject({
        status: 'paused',
      });
    });

    it('a newer poll still replaces an older pause once governance unpauses', async () => {
      recordAvailability(client, { status: 'paused', reason: 'paused', ...at(1, BigInt(100)) });
      mockCheck.mockResolvedValue({ status: 'available', ...at(2, BigInt(101)) });
      const { result } = renderHook(() => useStakingClaimAvailability(), { wrapper });
      await waitFor(() => expect(result.current.availability.status).toBe('available'));
    });
  });
});
