import { configureStore } from '@reduxjs/toolkit';
import { createWrapper } from 'next-redux-wrapper';
import { TypedUseSelectorHook, useDispatch, useSelector } from 'react-redux';

import { governReducer, governSlice } from './govern';
import { loadPersistedClaimState, savePersistedClaimState } from './persist';

const persisted = loadPersistedClaimState();

export const store = configureStore({
  reducer: {
    govern: governReducer,
  },
  preloadedState: persisted
    ? { govern: { ...governSlice.getInitialState(), ...persisted } }
    : undefined,
});

// Save the in-flight transactions and own-claim cursors whenever they change.
let lastSaved: unknown[] = [];
store.subscribe(() => {
  const { pendingClaims, pendingRetains, ownClaimedThrough } = store.getState().govern;
  const next = [pendingClaims, pendingRetains, ownClaimedThrough];
  if (next.every((value, i) => value === lastSaved[i])) return;
  lastSaved = next;
  savePersistedClaimState({ pendingClaims, pendingRetains, ownClaimedThrough });
});

export const wrapper = createWrapper(() => store);

export type RootState = ReturnType<typeof store.getState>;
export type AppDispatch = typeof store.dispatch;

export const useAppDispatch: () => AppDispatch = useDispatch;
export const useAppSelector: TypedUseSelectorHook<RootState> = useSelector;
