import { resolve4, resolve6, resolveMx } from 'node:dns/promises';
import { domainToASCII, domainToUnicode } from 'node:url';

// Deep import, never the barrel: see apps/pearl-api/CLAUDE.md "Key libs".
import { isHostname } from 'libs/util-functions/src/lib/hostname';

export const EMAIL_DOMAIN_LOOKUP_TIMEOUT_MS = 5_000;

/** Lookup outcomes that mean "the name has no record of this type", as opposed to a DNS failure. */
const NO_RECORD_CODES = new Set(['ENODATA', 'ENOTFOUND']);

const errorCode = (error: unknown) => (error as NodeJS.ErrnoException | undefined)?.code ?? '';

const isNoRecordError = (error: unknown) => NO_RECORD_CODES.has(errorCode(error));

const hasAddressRecord = async (domain: string) => {
  const lookups = await Promise.allSettled([resolve4(domain), resolve6(domain)]);
  if (lookups.some((lookup) => lookup.status === 'fulfilled' && lookup.value.length > 0)) {
    return true;
  }
  const failures = lookups.flatMap((lookup) =>
    lookup.status === 'rejected' && !isNoRecordError(lookup.reason)
      ? [errorCode(lookup.reason)]
      : [],
  );
  if (failures.length > 0) {
    // Refused all the same, but logged apart from a junk domain, as for the MX lookup.
    console.error('Email domain address lookup failed:', domain, failures);
  }
  return false;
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
      console.error('Email domain MX lookup failed:', domain, errorCode(error));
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
  if (at === -1) return '';
  const raw = email.slice(at + 1).toLowerCase();
  // Longest valid domain. Checked first because the IDNA conversion is slow on very long input.
  if (raw.length > 253) return '';
  const domain = domainToASCII(raw);
  // IDNA drops or folds some characters: refuse unless the checked name is the one Zendesk gets.
  if (domain !== raw && domainToUnicode(domain) !== raw.normalize('NFC')) return '';
  return isHostname(domain) ? domain : '';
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
