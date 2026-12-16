/**
 * @jest-environment node
 */
import type { NextApiRequest, NextApiResponse } from 'next';

import handler from '../../../pages/api/zendesk/create-ticket';
import { emailDomainReceivesMail } from '../../../utils/emailDomain';
import { createRes } from '../helpers';

jest.mock('../../../utils', () => ({
  ...jest.requireActual('../../../utils/cors'),
  ...jest.requireActual('../../../utils/zendesk'),
  getZendeskRequestHeaders: () => ({ 'Content-Type': 'application/json' }),
}));

jest.mock('../../../utils/emailDomain', () => ({
  ...jest.requireActual('../../../utils/emailDomain'),
  emailDomainReceivesMail: jest.fn(),
}));

const receivesMail = emailDomainReceivesMail as jest.MockedFunction<typeof emailDomainReceivesMail>;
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

describe('POST /api/zendesk/create-ticket', () => {
  beforeEach(() => {
    fetchMock.mockReset();
    fetchMock.mockResolvedValue({ ok: true, json: async () => ({ ticket: { id: 1 } }) });
    global.fetch = fetchMock as unknown as typeof fetch;
    receivesMail.mockReset();
    receivesMail.mockResolvedValue(true);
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

  it('refuses an email whose domain cannot receive mail without calling Zendesk', async () => {
    receivesMail.mockResolvedValue(false);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const res = await call(ticket({ email: 'someone@nope.invalid' }));

      expect(res.statusCode).toBe(400);
      expect(res.body).toEqual({
        error: 'Bad request',
        message: 'Email domain cannot receive mail',
      });
      expect(fetchMock).not.toHaveBeenCalled();
      expect(receivesMail).toHaveBeenCalledWith('someone@nope.invalid');
      expect(warn).toHaveBeenCalledWith(expect.any(String), 'nope.invalid');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('someone@');
    } finally {
      warn.mockRestore();
    }
  });

  it('logs a placeholder, not the address, when the domain is not a hostname', async () => {
    receivesMail.mockResolvedValue(false);
    const warn = jest.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const res = await call(ticket({ email: 'someone@exa mple.com' }));

      expect(res.statusCode).toBe(400);
      expect(warn).toHaveBeenCalledWith(expect.any(String), '(not a hostname)');
      expect(JSON.stringify(warn.mock.calls)).not.toContain('someone');
    } finally {
      warn.mockRestore();
    }
  });

  it('checks the domain only after the field validation', async () => {
    await call(ticket({ subject: 's'.repeat(101) }));

    expect(receivesMail).not.toHaveBeenCalled();
  });

  it.each([[['cs_person_requested']], [undefined]])(
    'sends exactly the fixed tags when the request carries tags %p',
    async (tags) => {
      await call(ticket({ tags }));

      const sent = JSON.parse(fetchMock.mock.calls[0][1].body);
      expect(sent.ticket.tags).toEqual(['pearl', 'support', 'pearl-api']);
    },
  );
});
