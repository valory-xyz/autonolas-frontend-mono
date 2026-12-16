/**
 * @jest-environment node
 */
import { resolve4, resolve6, resolveMx } from 'node:dns/promises';

import { emailDomain, emailDomainReceivesMail } from './emailDomain';

jest.mock('node:dns/promises', () => ({
  resolveMx: jest.fn(),
  resolve4: jest.fn(),
  resolve6: jest.fn(),
}));

const mx = resolveMx as jest.MockedFunction<typeof resolveMx>;
const a = resolve4 as jest.MockedFunction<typeof resolve4>;
const aaaa = resolve6 as jest.MockedFunction<typeof resolve6>;

const dnsError = (code: string) => Object.assign(new Error(code), { code });

describe('emailDomainReceivesMail', () => {
  beforeEach(() => {
    jest.resetAllMocks();
    jest.spyOn(console, 'error').mockImplementation(() => undefined);
    mx.mockRejectedValue(dnsError('ENODATA'));
    a.mockRejectedValue(dnsError('ENODATA'));
    aaaa.mockRejectedValue(dnsError('ENODATA'));
  });

  it('accepts a domain with an MX record, without the fallback', async () => {
    mx.mockResolvedValue([{ exchange: 'mx.example.com', priority: 10 }]);

    await expect(emailDomainReceivesMail('user@Example.com')).resolves.toBe(true);
    expect(mx).toHaveBeenCalledWith('example.com');
    expect(a).not.toHaveBeenCalled();
  });

  it.each([
    ['A', () => a.mockResolvedValue(['192.0.2.1'])],
    ['AAAA', () => aaaa.mockResolvedValue(['2001:db8::1'])],
  ])('falls back to an %s record when there is no MX', async (_, setUp) => {
    setUp();

    await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(true);
  });

  it('refuses a domain that does not exist (NXDOMAIN)', async () => {
    mx.mockRejectedValue(dnsError('ENOTFOUND'));
    a.mockRejectedValue(dnsError('ENOTFOUND'));
    aaaa.mockRejectedValue(dnsError('ENOTFOUND'));

    await expect(emailDomainReceivesMail('user@nope.invalid')).resolves.toBe(false);
  });

  it('refuses a domain with no MX and no address record', async () => {
    await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(false);
  });

  it('refuses a domain whose only MX is a null MX, without the fallback', async () => {
    mx.mockResolvedValue([{ exchange: '', priority: 0 }]);
    a.mockResolvedValue(['192.0.2.1']);

    await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(false);
    expect(a).not.toHaveBeenCalled();
  });

  it('refuses on a DNS error (SERVFAIL), without the fallback', async () => {
    mx.mockRejectedValue(dnsError('ESERVFAIL'));
    a.mockResolvedValue(['192.0.2.1']);

    await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(false);
    expect(a).not.toHaveBeenCalled();
  });

  it('refuses when the lookup takes longer than the timeout', async () => {
    jest.useFakeTimers();
    try {
      mx.mockReturnValue(new Promise(() => undefined));

      const result = emailDomainReceivesMail('user@example.com', 5_000);
      jest.advanceTimersByTime(5_000);

      await expect(result).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('waits 5 s by default, and no longer', async () => {
    jest.useFakeTimers();
    try {
      mx.mockReturnValue(new Promise(() => undefined));
      const pending = Symbol('pending');

      const result = emailDomainReceivesMail('user@example.com');
      jest.advanceTimersByTime(4_999);
      await expect(Promise.race([result, Promise.resolve(pending)])).resolves.toBe(pending);
      jest.advanceTimersByTime(1);

      await expect(result).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it('counts the fallback against the same timeout as the MX lookup', async () => {
    jest.useFakeTimers();
    try {
      a.mockReturnValue(new Promise(() => undefined));
      aaaa.mockReturnValue(new Promise(() => undefined));

      const result = emailDomainReceivesMail('user@example.com', 5_000);
      jest.advanceTimersByTime(5_000);

      await expect(result).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([['user'], ['user@'], ['user@  '], [undefined], [42]])(
    'refuses %p without a DNS call',
    async (email) => {
      await expect(emailDomainReceivesMail(email)).resolves.toBe(false);
      expect(mx).not.toHaveBeenCalled();
    },
  );
});

describe('emailDomain', () => {
  it('keeps only the lowercased domain', () => {
    expect(emailDomain('First.Last@Mail.Example.COM')).toBe('mail.example.com');
  });

  it('uses the part after the last @', () => {
    expect(emailDomain('"a@b"@example.com')).toBe('example.com');
  });
});
