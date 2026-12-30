import { GATEWAY_URL } from 'libs/util-constants/src';

import { validateMetaImageUrl } from './ipfs';

const CID = `bafy${'a'.repeat(55)}`;

describe('validateMetaImageUrl', () => {
  beforeEach(() => {
    jest.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => jest.restoreAllMocks());

  it.each([
    '/images/meta-image.png',
    `${GATEWAY_URL}${CID}`,
    `https://gateway.pinata.cloud/ipfs/${CID}`,
    'https://abc.arweave.net/image.png',
  ])('keeps an image from an allowed source: %s', (url) => {
    expect(validateMetaImageUrl(url)).toBe(url);
  });

  it('resolves an ipfs:// image to the gateway', () => {
    expect(validateMetaImageUrl(`ipfs://${CID}`)).toBe(`${GATEWAY_URL}${CID}`);
  });

  it.each([
    'https://example.org/.arweave.net/image.png',
    'https://example.org/image.png?from=a.arweave.net',
    'https://abc.arweave.net.example.org/image.png',
    'https://arweave.net@example.org/image.png',
    'http://abc.arweave.net/image.png',
    '//example.org/image.png',
    '/\\example.org/image.png',
    'not a url .arweave.net',
    '',
    null,
    undefined,
  ])('returns null when the host is not an allowed source: %s', (url) => {
    expect(validateMetaImageUrl(url)).toBeNull();
  });
});
