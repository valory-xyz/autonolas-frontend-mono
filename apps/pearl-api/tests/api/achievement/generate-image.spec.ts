/**
 * @jest-environment node
 */
import type { NextApiRequest, NextApiResponse } from 'next';

import handler from '../../../pages/api/achievement/generate-image';
import { createRes } from '../helpers';

const mockGenerateAchievementImage = jest.fn();
jest.mock('../../../components/Achievement', () => ({
  generateAchievementImage: (...args: unknown[]) => mockGenerateAchievementImage(...args),
}));
jest.mock('../../../utils/blob', () => ({
  getLookupEntry: jest.fn().mockResolvedValue(null),
  setLookupEntry: jest.fn().mockResolvedValue(undefined),
}));
jest.mock('../../../utils/ipfs', () => ({
  uploadImageToIpfs: jest.fn().mockResolvedValue({ hash: 'hash', url: 'https://ipfs/hash' }),
}));

const QUERY = { agent: 'omenstrat', type: 'payout', id: 'bet_1' };
const PRODUCTION_HOST = 'pearl-api.olas.network';
const PREVIEW_HOST = 'pearl-api-git-branch-autonolas.vercel.app';
const PREVIEW_DEPLOYMENT = 'pearl-api-abc123-autonolas.vercel.app';

const call = async (headers: Record<string, string>) => {
  const res = createRes();
  await handler(
    { method: 'POST', query: QUERY, headers } as unknown as NextApiRequest,
    res as unknown as NextApiResponse,
  );
  return res;
};

describe('POST /api/achievement/generate-image', () => {
  const originalEnv = process.env;

  const setEnv = (env: Record<string, string>) => {
    process.env = { ...originalEnv, ...env } as NodeJS.ProcessEnv;
  };

  beforeEach(() => {
    mockGenerateAchievementImage.mockReset().mockResolvedValue(Buffer.from('image'));
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    process.env = originalEnv;
    jest.restoreAllMocks();
  });

  it.each([
    ['production', { VERCEL_ENV: 'production' }, PRODUCTION_HOST, `https://${PRODUCTION_HOST}`],
    [
      'preview',
      { VERCEL_ENV: 'preview', VERCEL_URL: PREVIEW_DEPLOYMENT },
      PREVIEW_HOST,
      `https://${PREVIEW_DEPLOYMENT}`,
    ],
    [
      'development',
      { NODE_ENV: 'development', PORT: '3010' },
      'localhost:3010',
      'http://localhost:3010',
    ],
  ])('takes the origin from the %s deployment', async (_name, env, host, origin) => {
    setEnv(env);

    const res = await call({ host, 'x-forwarded-proto': 'other' });

    expect(res.statusCode).toBe(201);
    expect(mockGenerateAchievementImage).toHaveBeenCalledWith(QUERY, origin);
  });

  it.each([
    ['production', 'example.org'],
    ['production', PREVIEW_HOST],
    ['production', 'localhost:3010'],
    ['preview', 'example.org'],
  ])('refuses a %s request for host %s', async (vercelEnv, host) => {
    setEnv({ VERCEL_ENV: vercelEnv, VERCEL_URL: PREVIEW_DEPLOYMENT });

    const res = await call({ host });

    expect(res.statusCode).toBe(500);
    expect(mockGenerateAchievementImage).not.toHaveBeenCalled();
  });
});
