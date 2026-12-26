module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/test/**/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/'],
  coverageThreshold: {
    global: { lines: 90, branches: 85 },
  },
};
