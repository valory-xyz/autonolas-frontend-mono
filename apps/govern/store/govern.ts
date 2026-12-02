import { PayloadAction } from '@reduxjs/toolkit';
import { createSlice } from '@reduxjs/toolkit';
import type { Address, Hex } from 'viem';
import { StakingContract, UserVotes } from 'types';

import { Proposal } from 'common-util/graphql/types';
import type { Cursors } from 'common-util/functions/claim-batches';
import type { NomineeKey } from 'common-util/functions/nominee-key';

export type TransactionIdentity = { from: Address; nonce: number };
type TrackedTransaction = { hash: Hex; transaction?: TransactionIdentity; requestId?: string };

export type PendingClaimStatus =
  | { status: 'preparing' }
  | { status: 'sending'; claimedThrough: Cursors }
  | ({ status: 'waiting'; claimedThrough: Cursors } & TrackedTransaction)
  | ({ status: 'unconfirmed'; claimedThrough: Cursors } & TrackedTransaction);

/**
 * A claim in flight, so a reopened modal cannot send another while one may still mine. `run`
 * identifies the claim that owns the entry.
 */
export type PendingClaim = { run: number } & PendingClaimStatus;

/** What a sent `retain()` was confirmed for, to reconcile its receipt (amount as a decimal string). */
export type RetainExpectation = { fromEpoch: number; toEpoch: number; expectedReturn: string };

/**
 * A `retain()` in flight, kept across modal mounts and page reloads (see `store/persist.ts`) so
 * nothing sends another until it is reconciled.
 */
export type PendingRetain =
  | { status: 'preparing' }
  | { status: 'sending'; expected: RetainExpectation; requestId?: string }
  | ({ status: 'waiting'; expected: RetainExpectation } & TrackedTransaction)
  | ({ status: 'unconfirmed'; expected: RetainExpectation } & TrackedTransaction);

export interface GovernState {
  isStakingContractsLoading: boolean;
  stakingContracts: StakingContract[];
  isUserVotesLoading: boolean;
  userVotes: Record<string, UserVotes>;
  proposalVotes: Record<string, Proposal['voteCasts'][0]>;
  /** The timestamp of the last user vote */
  lastUserVote: number | null;
  pendingClaims: Partial<Record<Address, PendingClaim[]>>;
  /** Claim cursors this user's confirmed claims advanced to, kept across modal mounts. */
  ownClaimedThrough: Cursors;
  pendingRetains: Partial<Record<Address, PendingRetain>>;
}

/** The part of the slice kept across reloads (see `store/persist.ts`). */
export type GovernPersistedState = Pick<
  GovernState,
  'pendingClaims' | 'pendingRetains' | 'ownClaimedThrough'
>;

const initialState: GovernState = {
  isStakingContractsLoading: true,
  stakingContracts: [],
  isUserVotesLoading: true,
  userVotes: {},
  proposalVotes: {},
  lastUserVote: null,
  pendingClaims: {},
  ownClaimedThrough: {},
  pendingRetains: {},
};

export const governSlice = createSlice({
  name: 'govern',
  initialState,
  reducers: {
    setStakingContracts: (state, action: PayloadAction<GovernState['stakingContracts']>) => {
      state.stakingContracts = action.payload;
      state.isStakingContractsLoading = false;
    },
    setUserVotes: (state, action: PayloadAction<GovernState['userVotes']>) => {
      state.userVotes = action.payload;
      state.isUserVotesLoading = false;
    },
    setLastUserVote: (state, action: PayloadAction<GovernState['lastUserVote']>) => {
      state.lastUserVote = action.payload;
    },
    // A sent claim can still mine, so its guard and the cursors it moved outlive a state reset.
    clearState: (state) => ({
      ...initialState,
      pendingClaims: state.pendingClaims,
      ownClaimedThrough: state.ownClaimedThrough,
      pendingRetains: state.pendingRetains,
    }),
    clearUserState: (state) => {
      state.userVotes = initialState.userVotes;
      state.isUserVotesLoading = true;
      state.lastUserVote = initialState.lastUserVote;
    },
    setProposalVotes: (state, action: PayloadAction<GovernState['proposalVotes']>) => {
      state.proposalVotes = { ...state.proposalVotes, ...action.payload };
    },
    // A dismissed run gets an entry back when it writes again: only a claim signed anyway does.
    setPendingClaim: (
      state,
      action: PayloadAction<{
        account: Address;
        run: number;
        pending: PendingClaimStatus | null;
      }>,
    ) => {
      const { account, run, pending } = action.payload;
      const entries = state.pendingClaims[account] ?? [];
      const index = entries.findIndex((entry) => entry.run === run);
      if (pending && index === -1) entries.push({ ...pending, run });
      else if (pending) {
        const previous = entries[index];
        const tracked =
          'hash' in pending && 'hash' in previous && pending.hash === previous.hash
            ? previous.transaction
            : undefined;
        entries[index] = { ...(tracked ? { transaction: tracked } : {}), ...pending, run };
      } else if (index !== -1) entries.splice(index, 1);
      if (entries.length > 0) state.pendingClaims[account] = entries;
      else delete state.pendingClaims[account];
    },
    setPendingRetain: (
      state,
      action: PayloadAction<{ account: Address; pending: PendingRetain | null }>,
    ) => {
      const { account, pending } = action.payload;
      const previous = state.pendingRetains[account];
      if (!pending) {
        delete state.pendingRetains[account];
      } else if (
        'hash' in pending &&
        previous &&
        'hash' in previous &&
        pending.hash === previous.hash &&
        previous.transaction
      ) {
        state.pendingRetains[account] = { transaction: previous.transaction, ...pending };
      } else {
        state.pendingRetains[account] = pending;
      }
    },
    recordTransactionIdentity: (
      state,
      action: PayloadAction<{ account: Address; hash: Hex; transaction: TransactionIdentity }>,
    ) => {
      const { account, hash, transaction } = action.payload;
      const claim = state.pendingClaims[account]?.find(
        (entry): entry is Extract<PendingClaim, TrackedTransaction> =>
          'hash' in entry && entry.hash === hash,
      );
      if (claim) claim.transaction = transaction;
      const retain = state.pendingRetains[account];
      if (retain && 'hash' in retain && retain.hash === hash) retain.transaction = transaction;
    },
    /** Merges a confirmed claim's cursors; recording one twice changes nothing. */
    recordOwnClaims: (state, action: PayloadAction<Cursors>) => {
      Object.entries(action.payload).forEach(([key, through]) => {
        const current = state.ownClaimedThrough[key as NomineeKey];
        if (through !== undefined && (current === undefined || through > current)) {
          state.ownClaimedThrough[key as NomineeKey] = through;
        }
      });
    },
    /** Keeps only the own claims a read lags behind; one it reached, or did not read, is dropped. */
    pruneOwnClaims: (state, action: PayloadAction<Cursors>) => {
      Object.entries(state.ownClaimedThrough).forEach(([key, through]) => {
        const fresh = action.payload[key as NomineeKey];
        if (through === undefined || fresh === undefined || fresh >= through) {
          delete state.ownClaimedThrough[key as NomineeKey];
        }
      });
    },
  },
});

export const {
  setStakingContracts,
  setUserVotes,
  setLastUserVote,
  clearState,
  clearUserState,
  setProposalVotes,
  setPendingClaim,
  setPendingRetain,
  recordOwnClaims,
  recordTransactionIdentity,
  pruneOwnClaims,
} = governSlice.actions;
export const governReducer = governSlice.reducer;
