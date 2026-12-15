/**
 * @jest-environment node
 */
import type { NextApiRequest, NextApiResponse } from 'next';

import handler from '../../../pages/api/zendesk/upload-file';
import { createRes } from '../helpers';

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils/cors'),
  ...jest.requireActual('../../../utils/zendesk'),
}));

const fetchMock = jest.fn();

const call = async (body: Record<string, unknown>) => {
  const res = createRes();
  await handler(
    { method: 'POST', headers: {}, body } as unknown as NextApiRequest,
    res as unknown as NextApiResponse,
  );
  return res;
};

describe('POST /api/zendesk/upload-file', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ upload: { token: 'abc' } }) });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('uploads anonymously, without credentials, and returns the upload token', async () => {
    const res = await call({
      fileName: 'logs.zip',
      fileData: `data:application/zip;base64,${Buffer.from('zip').toString('base64')}`,
      contentType: 'application/zip',
    });

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ upload: { token: 'abc' } });
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
    expect(url).toMatch(/\/api\/v2\/uploads\.json\?filename=logs\.zip$/);
    const headers = init.headers as Headers;
    expect(headers.get('Authorization')).toBeNull();
    expect(headers.get('Content-Type')).toBe('application/zip');
  });
});
