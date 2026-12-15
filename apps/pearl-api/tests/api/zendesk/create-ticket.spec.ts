/**
 * @jest-environment node
 */
import type { NextApiRequest, NextApiResponse } from 'next';

import handler from '../../../pages/api/zendesk/create-ticket';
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

const ticket = (overrides: Record<string, unknown> = {}) => ({
  email: 'user@example.com',
  subject: 'Agent will not start',
  description: 'It stops after funding.',
  ...overrides,
});

const sentRequest = () => {
  const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit];
  return { url, headers: init.headers as Headers, body: JSON.parse(init.body as string) };
};

describe('POST /api/zendesk/create-ticket', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ request: { id: 1 } }) });
    global.fetch = fetchMock as unknown as typeof fetch;
  });

  it('files an anonymous request, without credentials, so Zendesk asks the sender to confirm', async () => {
    const res = await call(ticket({ uploadTokens: ['token-1'] }));

    expect(res.statusCode).toBe(200);
    const { url, headers, body } = sentRequest();
    expect(url).toMatch(/\/api\/v2\/requests\.json$/);
    expect(headers.get('Authorization')).toBeNull();
    expect(body).toEqual({
      request: {
        requester: { name: 'user', email: 'user@example.com' },
        subject: 'Agent will not start',
        comment: { body: 'It stops after funding.', uploads: ['token-1'] },
      },
    });
  });

  it('ignores tags and other fields the caller sends', async () => {
    await call(ticket({ tags: ['urgent'], priority: 'urgent', uploadTokens: ['ok', 7] }));

    const { request } = sentRequest().body;
    expect(request).not.toHaveProperty('tags');
    expect(request).not.toHaveProperty('priority');
    expect(request.comment.uploads).toEqual(['ok']);
  });

  it.each([
    ['an accepted request', { request: { id: 42 } }],
    ['a request held for email confirmation', { suspended_ticket: { id: 42 } }],
  ])('answers with ticket.id for %s, which installed Pearl versions read', async (_, data) => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => data });

    const res = await call(ticket());

    expect(res.statusCode).toBe(200);
    expect(res.body).toEqual({ ticket: { id: 42 } });
  });

  it('fails when Zendesk accepts the request but returns no id', async () => {
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({}) });

    const res = await call(ticket());

    expect(res.statusCode).toBe(502);
    expect(res.body).toEqual({ error: 'Failed to create ticket' });
  });

  it('passes on the status of a Zendesk error', async () => {
    fetchMock.mockResolvedValue({
      ok: false,
      status: 429,
      statusText: 'Too Many Requests',
      text: async () => '',
    });

    const res = await call(ticket());

    expect(res.statusCode).toBe(429);
    expect(res.body).toEqual({ error: 'Failed to create ticket' });
  });

  it('refuses a non-string email without calling Zendesk', async () => {
    const res = await call(ticket({ email: ['user@example.com'] }));

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'Bad request', message: 'Email must be text' });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('creates a ticket with a subject of exactly 100 and a description of exactly 2,000 characters', async () => {
    const res = await call(ticket({ subject: 's'.repeat(100), description: 'd'.repeat(2000) }));

    expect(res.statusCode).toBe(200);
    expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('refuses a subject over 100 characters without calling Zendesk', async () => {
    const res = await call(ticket({ subject: 's'.repeat(101) }));

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error: 'Bad request',
      message: 'Subject must be 100 characters or fewer',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('refuses a description over 2,000 characters without calling Zendesk', async () => {
    const res = await call(ticket({ description: 'd'.repeat(2001) }));

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error: 'Bad request',
      message: 'Description must be 2,000 characters or fewer',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports the subject when both are over the limit', async () => {
    const res = await call(ticket({ subject: 's'.repeat(101), description: 'd'.repeat(2001) }));

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error: 'Bad request',
      message: 'Subject must be 100 characters or fewer',
    });
  });

  it.each([
    ['subject', ` ${'s'.repeat(99)} `, 'Subject must be 100 characters or fewer'],
    ['description', ` ${'d'.repeat(1999)} `, 'Description must be 2,000 characters or fewer'],
  ])('measures the raw %s, without trimming', async (field, value, message) => {
    const res = await call(ticket({ [field]: value }));

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({ error: 'Bad request', message });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it.each([
    ['subject', ['s'.repeat(101)]],
    ['description', { text: 'd' }],
  ])('refuses a non-string %s without calling Zendesk', async (field, value) => {
    const res = await call(ticket({ [field]: value }));

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error: 'Bad request',
      message: 'Subject and description must be text',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });

  it('reports a missing field before checking types and lengths', async () => {
    const res = await call(ticket({ subject: undefined, description: 'd'.repeat(2001) }));

    expect(res.statusCode).toBe(400);
    expect(res.body).toEqual({
      error: 'Bad request',
      message: 'One or more of the required fields is missing',
    });
    expect(fetchMock).not.toHaveBeenCalled();
  });
});
