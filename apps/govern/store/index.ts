import { configureStore } from '@reduxjs/toolkit';
import { createWrapper } from 'next-redux-wrapper';
import { TypedUseSelectorHook, useDispatch, useSelector } from 'react-redux';

import { type GovernPersistedState, governReducer, governSlice } from './govern';
import { loadPersistedClaimState, persistClaimChanges } from './persist';

const persisted = loadPersistedClaimState();

export const store = configureStore({
  reducer: {
    govern: governReducer,
  },
  preloadedState: persisted
    ? { govern: { ...governSlice.getInitialState(), ...persisted } }
    : undefined,
});

export const selectPersistedState = ({
  pendingClaims,
  pendingRetains,
  ownClaimedThrough,
}: GovernPersistedState): GovernPersistedState => ({
  pendingClaims,
  pendingRetains,
  ownClaimedThrough,
});

let previous = selectPersistedState(store.getState().govern);
store.subscribe(() => {
  const next = selectPersistedState(store.getState().govern);
  if (
    next.pendingClaims === previous.pendingClaims &&
    next.pendingRetains === previous.pendingRetains &&
    next.ownClaimedThrough === previous.ownClaimedThrough
  )
    return;
  persistClaimChanges(previous, next);
  previous = next;
});

export const wrapper = createWrapper(() => store);

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;

export const useAppDispatch: () => AppDispatch = useDispatch;
export const useAppSelector: TypedUseSelectorHook<RootState> = useSelector;
