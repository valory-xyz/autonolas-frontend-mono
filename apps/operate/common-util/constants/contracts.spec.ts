import { STAKING_CONTRACT_DETAILS, sanitizeAvailableOn, toNomineeKey } from './contracts';

const availableOnFor = (address: string) =>
  sanitizeAvailableOn(STAKING_CONTRACT_DETAILS[toNomineeKey(address)]?.availableOn);

// Copy of RETIRED_STAKING_PROGRAMS in olas-operate-middleware operate/ledger/profiles.py.
const RETIRED: Record<string, Record<string, string>> = {
  gnosis: {
    pearl_alpha: '0xEE9F19b5DF06c7E8Bfc7B28745dcf944C504198A',
    pearl_beta: '0xeF44Fb0842DDeF59D37f85D61A1eF492bbA6135d',
    pearl_beta_2: '0x1c2F82413666d2a3fD8bC337b0268e62dDF67434',
    pearl_beta_3: '0xBd59Ff0522aA773cB6074ce83cD1e4a05A457bc1',
    pearl_beta_4: '0x3052451e1eAee78e62E169AfdF6288F8791F2918',
    pearl_beta_5: '0x4Abe376Fda28c2F43b84884E5f822eA775DeA9F4',
    pearl_beta_6: '0x6C6D01e8eA8f806eF0c22F0ef7ed81D868C1aB39',
    pearl_beta_mech_marketplace: '0xDaF34eC46298b53a3d24CBCb431E84eBd23927dA',
    pearl_beta_mech_marketplace_1: '0xAb10188207Ea030555f53C8A84339A92f473aa5e',
    pearl_beta_mech_marketplace_2: '0x8d7bE092d154b01d404f1aCCFA22Cef98C613B5D',
    pearl_beta_mech_marketplace_3: '0x9D00A0551F20979080d3762005C9B74D7Aa77b85',
    pearl_beta_mech_marketplace_4: '0xE2f80659dB1069f3B6a08af1A62064190c119543',
    pearl_beta_mech_marketplace_5: '0x536D04dBD9A2310152a0D2d8D18daDFCA8Bb26b0',
    pearl_beta_mech_marketplace_6: '0xac3Ed39D18d9C951BD2e7F0024114849C0a25295',
    pearl_beta_mech_marketplace_7: '0xB2303F9913f11131A74F4b05099Ced2043cc72C4',
    pearl_beta_mech_marketplace_8: '0x12bdd401Ac300482f4017C64c6c930ee40424c08',
    omenstrat_i: '0x1E215da0541B4a77a66e21F17413A877B84Ab129',
    omenstrat_ii: '0xC2BbfC0d2F5a341DcdCc9f3B78FAF7B04f0244ff',
    omenstrat_iii: '0xABD4f159a088E7f18FEE8241cF9367f1d746780f',
    omenstrat_iv: '0xc9940B9dACA9FDf1B0cD6dE8e3D25ddDC8C9fd0D',
    omenstrat_v: '0x93aAA7155942700cad74c250263fB2D0c6F72B27',
    omenstrat_vi: '0xB7ab6F7e6993Df1f0c6A9B177B169Faf4b0C9CCa',
    omenstrat_vii: '0xB801FD1728Eef27418FE03720b1FF3E769F35152',
  },
  polygon: {
    polygon_beta_1: '0x9F1936f6afB5EAaA2220032Cf5e265F2Cc9511Cc',
    polygon_beta_2: '0x22D58680F643333F93205B956a4Aa1dC203a16Ad',
    polygon_beta_3: '0x8887C2852986e7cbaC99B6065fFe53074A6BCC26',
    polystrat_i: '0x35C9C87a8caD9B7fd9d367Eb4Fd287365688E000',
    polystrat_ii: '0xD7F69649691039E86F15153c7BD567aA0049d122',
    polystrat_iii: '0x7dbF10769CA7528ec9aA440b668C716Caf08e7EA',
    polystrat_iv: '0xb7D3Bad3a08889838096b4B583fA6785c614d0a5',
    polystrat_v: '0x4c367f1Df1e16263d55A896c0909cCa7333D835F',
    polystrat_vi: '0xf7F371f2E72E326d42323562a14ED01fF5a53D12',
  },
  optimism: {
    optimus_alpha_2: '0xBCA056952D2A7a8dD4A002079219807CFDF9fd29',
    optimus_alpha_3: '0x0f69f35652B1acdbD769049334f1AC580927E139',
    optimus_alpha_4: '0x6891Cf116f9a3bDbD1e89413118eF81F69D298C3',
    optimus_i: '0xCDA7deEf16f6b1BfC1bB5C89B7E4FAa91D9ebF7b',
    optimus_ii: '0x746281b8fbDbd008729Dc9382392810F771B1BfD',
    optimus_iii: '0x5a4317A5695aD6E86744eFC824414cF899f07C68',
  },
  base: {
    agents_fun_2: '0x26FA75ef9Ccaa60E58260226A71e9d07564C01bF',
    agents_fun_3: '0x4D4233EBF0473Ca8f34d105A6256A2389176F0Ce',
    pett_ai_agent_2: '0xEA15F76D7316B09b3f89613e32d3B780619d61e2',
    basius_i: '0x0fB55CEf7B12B76ea52900325461a5443F51B43F',
    basius_ii: '0x728ca3b024Ba4c273695Df6e45e79DB675B8c756',
    basius_iii: '0x9593C4524DF86f46935aa0eC996B4ccBe71c8234',
  },
  mode: {
    optimus_alpha: '0x5fc25f50E96857373C64dC0eDb1AbCBEd4587e91',
    modius_alpha: '0x534C0A05B6d4d28d5f3630D6D74857B253cf8332',
  },
};

const RETIRED_ENTRIES = Object.entries(RETIRED).flatMap(([chain, programs]) =>
  Object.entries(programs).map(([name, address]) => [`${chain} ${name}`, address]),
);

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
  it.each(RETIRED_ENTRIES)('%s is Not available', (_, address) => {
    expect(availableOnFor(address)).toBeNull();
  });

  it.each(Object.entries(PEARL_CURRENT))('%s is Live on Pearl', (_, address) => {
    expect(availableOnFor(address)).toEqual(['pearl']);
  });

  it('LST is Not available', () => {
    expect(availableOnFor('0x22fa631064a99c43196ec5f8324b73211ced98f9')).toBeNull();
  });
});
