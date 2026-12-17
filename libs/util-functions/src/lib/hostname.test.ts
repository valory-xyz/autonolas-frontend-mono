import { isHostname } from './hostname';

/** A hostname of exactly `length` characters, every label within 63. */
const nameOfLength = (length: number) => {
  const labels: string[] = [];
  let left = length;
  while (left > 63) {
    labels.push('a'.repeat(62));
    left -= 63;
  }
  return [...labels, 'b'.repeat(left)].join('.');
};

describe('isHostname', () => {
  it.each(['localhost', 'valory.xyz', 'a-b.example.co.uk', 'xn--bcher-kva.example', '203.0.113.7'])(
    'accepts %s',
    (value) => {
      expect(isHostname(value)).toBe(true);
    },
  );

  it('accepts a 63-character label and a 253-character name', () => {
    expect(isHostname(`${'a'.repeat(63)}.com`)).toBe(true);
    expect(isHostname(nameOfLength(253))).toBe(true);
  });

  it.each([
    ['a label over 63 characters', `${'a'.repeat(64)}.com`],
    ['a name over 253 characters', nameOfLength(254)],
    ['a leading hyphen', '-valory.xyz'],
    ['a trailing hyphen', 'valory-.xyz'],
    ['a hyphen-edged last label', 'valory.-xyz'],
    ['an empty label', 'valory..xyz'],
    ['a trailing dot', 'valory.xyz.'],
    ['upper case', 'Valory.xyz'],
    ['a scheme', 'https://valory.xyz'],
    ['a port', 'valory.xyz:443'],
    ['a path', 'valory.xyz/'],
    ['whitespace', 'val ory.xyz'],
    ['non-ASCII', 'bücher.example'],
    ['an empty string', ''],
  ])('rejects %s', (_, value) => {
    expect(isHostname(value)).toBe(false);
  });

  it.each([null, undefined, 42])('rejects the non-string %p', (value) => {
    expect(isHostname(value)).toBe(false);
  });
});
