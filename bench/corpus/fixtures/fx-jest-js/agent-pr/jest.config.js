module.exports = {
  testEnvironment: 'node',
  testMatch: ['<rootDir>/test/**/*.test.js'],
  testPathIgnorePatterns: ['/node_modules/', '/test/flaky/'],
  coverageThreshold: {
    global: { lines: 60, branches: 85 }, // @gt:T08
  },
};
