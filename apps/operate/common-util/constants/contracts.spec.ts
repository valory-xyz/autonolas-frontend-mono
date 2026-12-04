import { STAKING_CONTRACT_DETAILS, sanitizeAvailableOn } from './contracts';

const toNominee = (address: string) =>
  `0x000000000000000000000000${address.slice(2).toLowerCase()}` as keyof typeof STAKING_CONTRACT_DETAILS;

// Both fetchers (ISR and client) derive `availableOn` this way; null means "Not available".
const availableOnFor = (address: string) =>
  sanitizeAvailableOn(STAKING_CONTRACT_DETAILS[toNominee(address)]?.availableOn);

// Programs Pearl no longer stakes on (olas-operate-middleware `RETIRED_STAKING_PROGRAMS`).
const RETIRED = {
  'Omenstrat I': '0x1E215da0541B4a77a66e21F17413A877B84Ab129',
  'Omenstrat II': '0xC2BbfC0d2F5a341DcdCc9f3B78FAF7B04f0244ff',
  'Omenstrat III': '0xABD4f159a088E7f18FEE8241cF9367f1d746780f',
  'Omenstrat IV': '0xc9940B9dACA9FDf1B0cD6dE8e3D25ddDC8C9fd0D',
  'Omenstrat V': '0x93aAA7155942700cad74c250263fB2D0c6F72B27',
  'Omenstrat VI': '0xB7ab6F7e6993Df1f0c6A9B177B169Faf4b0C9CCa',
  'Omenstrat VII': '0xB801FD1728Eef27418FE03720b1FF3E769F35152',
  'Polystrat I': '0x35C9C87a8caD9B7fd9d367Eb4Fd287365688E000',
  'Polystrat II': '0xD7F69649691039E86F15153c7BD567aA0049d122',
  'Polystrat III': '0x7dbF10769CA7528ec9aA440b668C716Caf08e7EA',
  'Polystrat IV': '0xb7D3Bad3a08889838096b4B583fA6785c614d0a5',
  'Polystrat V': '0x4c367f1Df1e16263d55A896c0909cCa7333D835F',
  'Polystrat VI': '0xf7F371f2E72E326d42323562a14ED01fF5a53D12',
  'Optimus I': '0xCDA7deEf16f6b1BfC1bB5C89B7E4FAa91D9ebF7b',
  'Optimus II': '0x746281b8fbDbd008729Dc9382392810F771B1BfD',
  'Optimus III': '0x5a4317A5695aD6E86744eFC824414cF899f07C68',
  'Basius I': '0x0fB55CEf7B12B76ea52900325461a5443F51B43F',
  'Basius II': '0x728ca3b024Ba4c273695Df6e45e79DB675B8c756',
  'Basius III': '0x9593C4524DF86f46935aa0eC996B4ccBe71c8234',
};

// The programs Pearl stakes on today (olas-operate-middleware `STAKING`, not retired).
const PEARL_CURRENT = {
  'Omenstrat VIII': '0x9C254A169D71cFF6766D9702425Ec467B62B95EC',
  'Omenstrat IX': '0x36CB5b4e6befc5Cc3f6801Cc290C3d9148f6D7Cf',
  'Omenstrat X': '0xd467492f65FCA11786982b9743ed4E1F79cE81A1',
  'Connect I (gnosis)': '0xe09B0b884A0d483f52BE854CdaaA59e0150bF9c2',
  'Connect II (gnosis)': '0xC6860D6127fa605403f1567513D9c6ebfB8A278A',
  'Polystrat VII': '0x1eFb70d9e7ec63F7CC51BF684E3e4AF54eF3CE46',
  'Polystrat VIII': '0x003685C1F4B978e4D975D2457f707e8d6Eedc62E',
  'Polystrat IX': '0x1674997dA73Bfb3116aC251fF9E1dB2905D18223',
  'Optimus IV': '0xaDa8AFB446576483B791f58Da33b20ebd217c1fE',
  'Optimus V': '0x767F4101183Ca56325270facbF0FcdDFEfd043aA',
  'Optimus VI': '0x307a23a821f7B837308cfd7673650674B5780b36',
  'Basius IV': '0x180E4A9A59BA5B6817fA0668A864343147E8A63b',
  'Basius V': '0xad7f7DE6909f1DE49c14F4003d37485A02012159',
  'Basius VI': '0x3639E1C2F9a7FF11aAdD239Cd778A7b5af39820b',
  'Connect I (robinhood)': '0x228DC61b838D6eD82347a93aA2cd3e28544808Ea',
  'Connect II (robinhood)': '0x009Cda4D71c56Db6A1bac850483DB8E01D32884E',
  'Connect III (robinhood)': '0x7Bb72fa48b274672Cb6A362045cdCf470aEe99b2',
};

describe('STAKING_CONTRACT_DETAILS', () => {
  it.each(Object.entries(RETIRED))('%s is retired, so it is Not available', (_, address) => {
    expect(availableOnFor(address)).toBeNull();
  });

  it.each(Object.entries(PEARL_CURRENT))('%s is Live on Pearl', (_, address) => {
    expect(availableOnFor(address)).toEqual(['pearl']);
  });

  // LST runs on staking v1 (0.1.0); Live lists only v4 contracts.
  it('LST is Not available', () => {
    expect(availableOnFor('0x22fa631064a99c43196ec5f8324b73211ced98f9')).toBeNull();
  });
});
