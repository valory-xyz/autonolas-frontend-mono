/* eslint-disable */
export default {
  displayName: 'pearl-api',
  preset: '../../jest.preset.js',
  transform: {
    '^(?!.*\\.(js|jsx|ts|tsx|css|json)$)': '@nx/react/plugins/jest',
    // Shared libs/ sit outside this app's .babelrc, so they need their presets given here.
    '/libs/.+\\.[tj]sx?$': ['babel-jest', { presets: ['@nx/next/babel'] }],
    '^.+\\.[tj]sx?$': 'babel-jest',
  },
  moduleFileExtensions: ['ts', 'tsx', 'js', 'jsx'],
  coverageDirectory: '../../coverage/apps/pearl-api',
};
