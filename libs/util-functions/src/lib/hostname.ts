const LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';

/** RFC 1123 in lowercase ASCII: labels of 1–63 letters, digits or inner `-`, at most 253 characters in all. */
const HOSTNAME_REGEX = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*$`);

/** No scheme, port, path, trailing dot or upper case: callers lowercase or IDNA-encode first. */
export const isHostname = (value: unknown): value is string =>
  typeof value === 'string' && HOSTNAME_REGEX.test(value);
