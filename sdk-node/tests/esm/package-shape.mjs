// Loads the BUILT package by name (self-reference through package.json "exports"), the way an
// application does, and checks every supported import style. Run after `npm run build`.
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import platformDefault, { platform as platformNamed, PlatformClient, captureConsole } from '@mpratyush54/sdk-node';

const name = '@mpratyush54/sdk-node';
const require = createRequire(import.meta.url);

// ES modules: dynamic import, default import and named import.
const mod = await import(name);
assert.equal(typeof mod.default.init, 'function', '(await import(pkg)).default is the client');
assert.equal(typeof mod.platform.init, 'function', '(await import(pkg)).platform is the client');
assert.equal(mod.default, mod.platform);
assert.equal(mod.default.default, mod.default, 'legacy .default.default still resolves');
assert.equal(platformDefault, mod.default);
assert.equal(platformNamed, mod.default);
assert.ok(mod.default instanceof PlatformClient);
assert.equal(typeof captureConsole, 'function');
for (const key of ['PostgresManager', 'MongoManager', 'RedisManager', 'StorageClient', 'ConfigClient',
  'LoggerClient', 'logger', 'MetricsClient', 'metricsClient', 'normalizePath', 'createWinstonTransport',
  'createPinoTransport', 'Telemetry', 'traceContext']) {
  assert.notEqual(mod[key], undefined, `named export ${key}`);
}

// CommonJS: the module is the client, and the old `.default` / named exports keep working.
const cjs = require(name);
assert.equal(typeof cjs.init, 'function', 'require(pkg) is the client');
assert.equal(cjs, mod.default, 'require and import share one client');
assert.equal(cjs.default, cjs, 'require(pkg).default still works');
assert.equal(cjs.platform, cjs);
assert.equal(cjs.PlatformClient, PlatformClient);
assert.equal(cjs.__esModule, true);
assert.deepEqual(Object.keys(cjs).filter(k => ['default', 'platform', 'PlatformClient'].includes(k)), [],
  'interop properties are not enumerable');

// Every named export of the CommonJS build is also a named export of the ES module entry.
const built = require('node:fs').readFileSync(new URL('../../dist/index.js', import.meta.url), 'utf8');
const declared = [...built.matchAll(/Object\.defineProperty\(exports, "(\w+)"/g), ...built.matchAll(/exports\.(\w+) = /g)]
  .map(m => m[1]).filter(k => k !== '__esModule');
for (const key of new Set(declared)) {
  assert.ok(key in mod, `esm/index.mjs is missing the named export ${key}`);
}

// Deep imports used by the preload docs keep resolving.
assert.ok(require.resolve(`${name}/dist/register`).endsWith('register.js'));
assert.ok(require.resolve(`${name}/dist/register.js`).endsWith('register.js'));

console.log('package shape ok');
process.exit(0);
