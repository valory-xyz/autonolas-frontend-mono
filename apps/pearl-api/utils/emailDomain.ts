import { resolve4, resolve6, resolveMx } from 'node:dns/promises';

export const EMAIL_DOMAIN_LOOKUP_TIMEOUT_MS = 5_000;

/** Lookup outcomes that mean "the name has no record of this type", as opposed to a DNS failure. */
const NO_RECORD_CODES = new Set(['ENODATA', 'ENOTFOUND']);

const isNoRecordError = (error: unknown) =>
  NO_RECORD_CODES.has((error as NodeJS.ErrnoException | undefined)?.code ?? '');

const hasAddressRecord = async (domain: string) => {
  const lookups = await Promise.allSettled([resolve4(domain), resolve6(domain)]);
  return lookups.some((lookup) => lookup.status === 'fulfilled' && lookup.value.length > 0);
};

const domainReceivesMail = async (domain: string) => {
  try {
    const exchanges = await resolveMx(domain);
    // A "null MX" (RFC 7505: a single record with exchange ".") declares that the domain takes no mail.
    if (exchanges.some(({ exchange }) => exchange !== '' && exchange !== '.')) return true;
    if (exchanges.length > 0) return false;
  } catch (error) {
    if (!isNoRecordError(error)) {
      // Refused like a bad domain, but logged apart: a resolver outage refuses every ticket.
      console.error(
        'Email domain MX lookup failed:',
        domain,
        (error as NodeJS.ErrnoException).code,
      );
      return false;
    }
  }
  // RFC 5321 §5.1: with no MX, mail goes to the domain's own address record.
  return hasAddressRecord(domain);
};

/** Safe to log: never the full address. */
export const emailDomain = (email: unknown) => {
  if (typeof email !== 'string') return '';
  const at = email.lastIndexOf('@');
  return at === -1
    ? ''
    : email
        .slice(at + 1)
        .trim()
        .toLowerCase();
};

/** Fails closed: a malformed address, a DNS error or no answer within `timeoutMs` all answer false. */
export const emailDomainReceivesMail = async (
  email: unknown,
  timeoutMs: number = EMAIL_DOMAIN_LOOKUP_TIMEOUT_MS,
): Promise<boolean> => {
  const domain = emailDomain(email);
  if (!domain) return false;

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => {
      console.error('Email domain lookup timed out:', domain);
      resolve(false);
    }, timeoutMs);
  });
  try {
    return await Promise.race([domainReceivesMail(domain), timeout]);
  } finally {
    clearTimeout(timer);
  }
};
