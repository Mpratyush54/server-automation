import { execFileSync, spawnSync } from 'child_process';
import path from 'path';

const root = path.resolve(__dirname, '../..');

// Builds the package, then loads it by name from a real ES module (tests/esm/package-shape.mjs)
// with `import()` and `require()`, through the package.json "exports" map.
describe('package shape (built package, ESM and CommonJS)', () => {
  beforeAll(() => {
    execFileSync(process.execPath, [require.resolve('typescript/bin/tsc'), '-p', root], { cwd: root, stdio: 'pipe' });
  }, 120000);

  it('import(), import default/named and require() all give the client', () => {
    const result = spawnSync(process.execPath, [path.join(root, 'tests/esm/package-shape.mjs')], {
      cwd: root,
      encoding: 'utf8',
      timeout: 60000,
    });
    if (result.status !== 0) throw new Error(`package-shape.mjs failed:\n${result.stderr}`);
    expect(result.stdout).toContain('package shape ok');
  }, 90000);
});
