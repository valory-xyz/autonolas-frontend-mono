import { PayloadAction, createSlice } from '@reduxjs/toolkit';
import { TypedUseSelectorHook, useSelector } from 'react-redux';

import { store } from '.';

type SetupState = {
  account: string | null;
  balance: number | string | null;
  chainId: number | null;
  errorMessage: string | null;
  /** If the user is verified. */
  isVerified: boolean;
  // TODO: below to be removed
  nftDetails: { tokenId: string } | null;
};

const initialState: SetupState = {
  account: null,
  balance: null,
  chainId: null,
  errorMessage: null,
  /**
   * initially set to true to avoid glitch
   * (util the API is completed)
   */
  isVerified: true,

  // nft details
  nftDetails: null,
};

export const setupSlice = createSlice({
  name: 'setup',
  initialState,
  reducers: {
    setUserAccount: (state, action: PayloadAction<SetupState['account']>) => {
      state.account = action.payload;
    },
    setUserBalance: (state, action: PayloadAction<SetupState['balance']>) => {
      state.balance = action.payload;
    },
    setChainId: (state, action: PayloadAction<SetupState['chainId']>) => {
      state.chainId = action.payload;
    },
    setErrorMessage: (state, action: PayloadAction<SetupState['errorMessage']>) => {
      state.errorMessage = action.payload;
    },
    setIsVerified: (state, action: PayloadAction<SetupState['isVerified']>) => {
      state.isVerified = action.payload;
    },
    setNftDetails: (state, action: PayloadAction<SetupState['nftDetails']>) => {
      state.nftDetails = action.payload;
    },
    setLogout: (state) => {
      state.account = null;
      state.balance = null;
      state.errorMessage = null;
      state.isVerified = false;
    },
  },
});

export const {
  setUserAccount,
  setUserBalance,
  setChainId,
  setErrorMessage,
  setIsVerified,
  setNftDetails,
  setLogout,
} = setupSlice.actions;
export const setupReducer = setupSlice.reducer;

export type RootState = ReturnType<typeof store.getState>;

export const useAppSelector: TypedUseSelectorHook<RootState> = useSelector;
