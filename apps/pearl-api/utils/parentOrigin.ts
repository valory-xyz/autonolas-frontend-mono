import { isLocalhostOrigin } from './cors';

/**
 * Origin of the window embedding this page, when it is one Pearl's renderer can have (the same
 * localhost allowlist as CORS), else `null`. Read from `ancestorOrigins` rather than the referrer,
 * which Web3Auth's redirects inside the frame replace.
 */
export const getPearlParentOrigin = (
  ancestorOrigins: ArrayLike<string> | undefined,
): string | null => {
  const parentOrigin = ancestorOrigins?.[0];
  return isLocalhostOrigin(parentOrigin) ? parentOrigin : null;
};
