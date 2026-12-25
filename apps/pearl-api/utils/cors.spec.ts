/**
 * @jest-environment node
 */
import type { NextApiRequest, NextApiResponse } from 'next';

import { createRes } from '../tests/api/helpers';
import { setCorsHeaders } from './cors';

const corsHeadersFor = (origin?: string) => {
  const res = createRes();
  setCorsHeaders(
    { headers: origin ? { origin } : {} } as unknown as NextApiRequest,
    res as unknown as NextApiResponse,
  );
  return res.headers;
};

describe('setCorsHeaders', () => {
  it.each(['http://localhost:3000', 'http://127.0.0.1:8716'])('allows the origin %s', (origin) => {
    const headers = corsHeadersFor(origin);

    expect(headers['Access-Control-Allow-Origin']).toBe(origin);
    expect(headers['Vary']).toBe('Origin');
  });

  it('allows no other origin', () => {
    expect(corsHeadersFor('https://example.com')['Access-Control-Allow-Origin']).toBeUndefined();
  });

  it.each(['http://localhost:3000', 'https://example.com', undefined])(
    'does not allow credentialed requests for origin %s',
    (origin) => {
      expect(corsHeadersFor(origin)['Access-Control-Allow-Credentials']).toBeUndefined();
    },
  );
});
