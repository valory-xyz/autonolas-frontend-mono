import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';

import { useStakingClaimAvailability } from './useStakingClaimAvailability';

const mockCheck = jest.fn();
jest.mock('common-util/functions/dispenser-availability', () => ({
  checkActionAvailability: (...args: unknown[]) => mockCheck(...args),
}));

const wrapper = ({ children }: { children: ReactNode }) => (
  <QueryClientProvider client={new QueryClient()}>{children}</QueryClientProvider>
);

describe('useStakingClaimAvailability', () => {
  beforeEach(() => {
    jest.clearAllMocks();
    jest.useRealTimers();
  });

  it('is "checking" until the first read resolves, then reports it', async () => {
    mockCheck.mockResolvedValue({ status: 'available' });
    const { result } = renderHook(() => useStakingClaimAvailability(), { wrapper });

    expect(result.current.availability).toEqual({ status: 'checking' });
    await waitFor(() => expect(result.current.availability).toEqual({ status: 'available' }));
    expect(mockCheck).toHaveBeenCalledWith('claimStakingIncentives');
  });

  it('does not read while disabled', () => {
    renderHook(() => useStakingClaimAvailability({ enabled: false }), { wrapper });
    expect(mockCheck).not.toHaveBeenCalled();
  });

  it('picks up a pause on the next poll', async () => {
    jest.useFakeTimers();
    mockCheck.mockResolvedValueOnce({ status: 'available' });
    mockCheck.mockResolvedValue({ status: 'paused', reason: 'paused' });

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
    mockCheck.mockResolvedValueOnce({ status: 'available' });
    mockCheck.mockResolvedValue({ status: 'unverified', reason: 'read failed' });
    const { result } = renderHook(() => useStakingClaimAvailability(), { wrapper });
    await waitFor(() => expect(result.current.availability.status).toBe('available'));

    let fresh: unknown;
    await act(async () => {
      fresh = await result.current.recheck();
    });
    expect(fresh).toEqual({ status: 'unverified', reason: 'read failed' });
  });
});
