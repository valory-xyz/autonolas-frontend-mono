import { isLocalhostOrigin } from './cors';

// ancestorOrigins, not the referrer: Web3Auth's redirects inside the frame replace the referrer.
export const getPearlParentOrigin = (
  ancestorOrigins: ArrayLike<string> | undefined,
): string | null => {
  const parentOrigin = ancestorOrigins?.[0];
  return isLocalhostOrigin(parentOrigin) ? parentOrigin : null;
};
