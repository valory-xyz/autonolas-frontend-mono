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

  it.each([[''], ['.']])(
    'refuses a domain whose only MX is a null MX (%p), without the fallback',
    async (exchange) => {
      mx.mockResolvedValue([{ exchange, priority: 0 }]);
      a.mockResolvedValue(['192.0.2.1']);

      await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(false);
      expect(a).not.toHaveBeenCalled();
    },
  );

  it('logs a failed address lookup at error level, apart from a missing record', async () => {
    a.mockRejectedValue(dnsError('ESERVFAIL'));

    await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(false);
    expect(console.error).toHaveBeenCalledWith(
      'Email domain address lookup failed:',
      'example.com',
      ['ESERVFAIL'],
    );
  });

  it('logs nothing at error level when one address lookup fails but the other answers', async () => {
    a.mockRejectedValue(dnsError('ESERVFAIL'));
    aaaa.mockResolvedValue(['2001:db8::1']);

    await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(true);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('logs nothing at error level when the domain simply has no address', async () => {
    await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(false);
    expect(console.error).not.toHaveBeenCalled();
  });

  it('refuses on a DNS error (SERVFAIL), without the fallback', async () => {
    mx.mockRejectedValue(dnsError('ESERVFAIL'));
    a.mockResolvedValue(['192.0.2.1']);

    await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(false);
    expect(a).not.toHaveBeenCalled();
    expect(console.error).toHaveBeenCalledWith(
      'Email domain MX lookup failed:',
      'example.com',
      'ESERVFAIL',
    );
  });

  it.each([
    ['the given timeout', 1_000, 1_000],
    ['5 s by default', undefined, 5_000],
  ])('refuses after %s, and no sooner', async (_, timeoutMs, waitMs) => {
    jest.useFakeTimers();
    try {
      mx.mockReturnValue(new Promise(() => undefined));
      const pending = Symbol('pending');

      const result = emailDomainReceivesMail('user@example.com', timeoutMs);
      await jest.advanceTimersByTimeAsync(waitMs - 1);
      await expect(Promise.race([result, Promise.resolve(pending)])).resolves.toBe(pending);
      await jest.advanceTimersByTimeAsync(1);

      await expect(result).resolves.toBe(false);
      expect(console.error).toHaveBeenCalledWith('Email domain lookup timed out:', 'example.com');
    } finally {
      jest.useRealTimers();
    }
  });

  it('leaves no timer behind once the lookup answers', async () => {
    jest.useFakeTimers();
    try {
      mx.mockResolvedValue([{ exchange: 'mx.example.com', priority: 10 }]);

      await expect(emailDomainReceivesMail('user@example.com')).resolves.toBe(true);
      expect(jest.getTimerCount()).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  it('counts the fallback against the same timeout as the MX lookup', async () => {
    jest.useFakeTimers();
    try {
      a.mockReturnValue(new Promise(() => undefined));
      aaaa.mockReturnValue(new Promise(() => undefined));

      const result = emailDomainReceivesMail('user@example.com', 1_000);
      jest.advanceTimersByTime(1_000);

      await expect(result).resolves.toBe(false);
    } finally {
      jest.useRealTimers();
    }
  });

  it.each([['user'], ['user@'], ['user@  '], [undefined], [42], [`user@${'x'.repeat(300)}.com`]])(
    'refuses %p without a DNS call',
    async (email) => {
      await expect(emailDomainReceivesMail(email)).resolves.toBe(false);
      expect(mx).not.toHaveBeenCalled();
    },
  );
});

/** A hostname of exactly `length` characters, every label within 63. */
const nameOfLength = (length: number) => {
  const labels: string[] = [];
  let left = length;
  while (left > 63) {
    const label = 'a'.repeat(Math.min(63, left - 2));
    labels.push(label);
    left -= label.length + 1;
  }
  labels.push('b'.repeat(left));
  return labels.join('.');
};

describe('emailDomain', () => {
  it('keeps a name of exactly 253 characters', () => {
    expect(emailDomain(`user@${nameOfLength(253)}`)).toHaveLength(253);
  });

  it('refuses a name of 254 characters before the slow IDNA conversion', () => {
    const toASCII = jest.spyOn(jest.requireActual('node:url'), 'domainToASCII');
    try {
      expect(emailDomain(`user@${nameOfLength(254)}`)).toBe('');
      expect(toASCII).not.toHaveBeenCalled();
      emailDomain(`user@${nameOfLength(253)}`);
      expect(toASCII).toHaveBeenCalledTimes(1);
    } finally {
      toASCII.mockRestore();
    }
  });

  it('keeps only the lowercased domain', () => {
    expect(emailDomain('First.Last@Mail.Example.COM')).toBe('mail.example.com');
  });

  it('uses the part after the last @', () => {
    expect(emailDomain('"a@b"@example.com')).toBe('example.com');
  });

  it('gives an internationalised domain in ASCII form', () => {
    expect(emailDomain('user@Bücher.example')).toBe('xn--bcher-kva.example');
  });

  it.each([
    ['already in punycode', 'user@xn--bcher-kva.example'],
    ['in decomposed Unicode', 'user@bu\u0308cher.example'],
  ])('keeps a domain %s', (_, email) => {
    expect(emailDomain(email)).toBe('xn--bcher-kva.example');
  });

  it.each([
    ['a newline', 'user@gm\nail.com'],
    ['a tab', 'user@gm\tail.com'],
    ['trailing whitespace', 'user@example.com\t'],
    ['a trailing no-break space', 'user@example.com\u00a0'],
    ['a zero-width space', 'user@gm\u200bail.com'],
    ['a variation selector', 'user@gm\ufe0fail.com'],
    ['a combining grapheme joiner', 'user@gm\u034fail.com'],
    ['a Mongolian variation selector', 'user@gm\u180bail.com'],
    ['a fullwidth full stop', 'user@gmail\uff0ecom'],
    ['an ideographic full stop', 'user@gmail\u3002com'],
    ['a leading hyphen in a label', 'user@-a.com'],
    ['a trailing hyphen in a label', 'user@a-.com'],
    ['a trailing dot', 'user@example.com.'],
    ['a space', 'user@exa mple.com'],
    ['an underscore', 'user@ex_ample.com'],
    ['an asterisk', 'user@a*b.com'],
    ['an empty label', 'user@a..b'],
    ['a label over 63 characters', `user@${'a'.repeat(64)}.com`],
    ['a name of 254 characters', `user@${nameOfLength(254)}`],
    ['a name over 253 characters', `user@${'a.'.repeat(127)}com`],
  ])('gives nothing for a domain with %s', (_, email) => {
    expect(emailDomain(email)).toBe('');
  });

  it.each([[128], [253]])(
    'builds test names of exactly %i characters, labels within 63',
    (length) => {
      const name = nameOfLength(length);
      expect(name).toHaveLength(length);
      expect(name.split('.').every((label) => label.length >= 1 && label.length <= 63)).toBe(true);
    },
  );
});
