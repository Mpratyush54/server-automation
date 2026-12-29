// Full portal spec suite for CI. Based on karma.database-insights.cjs.
// scripts/run-karma-ci.mjs starts this with the specs in karma-quarantine.txt excluded.
module.exports = config => config.set({
  frameworks: ['jasmine', '@angular-devkit/build-angular'],
  plugins: [require('karma-jasmine'), require('karma-chrome-launcher'), require('@angular-devkit/build-angular/plugins/karma')],
  // dots: one line per batch, readable in CI logs (progress rewrites the line).
  reporters: ['dots'],
  client: { jasmine: { random: false } },
  customLaunchers: { CiHeadless: { base: 'ChromeHeadless', flags: ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage'] } },
  browsers: ['CiHeadless'],
  singleRun: true,
  autoWatch: false,
  browserNoActivityTimeout: 120000,
  browserDisconnectTimeout: 30000,
  captureTimeout: 120000,
});
