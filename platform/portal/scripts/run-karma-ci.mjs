// Runs every portal spec once in headless Chrome, minus karma-quarantine.txt.
// The quarantined specs are left out of both the test bundle (--exclude) and the
// type-check (a generated tsconfig), so a spec that no longer compiles cannot
// fail the run while it is quarantined.
import { spawnSync } from 'node:child_process';
import { writeFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { portalRoot, readQuarantine } from './karma-quarantine.mjs';

const quarantined = readQuarantine();
for (const spec of quarantined) {
  if (!existsSync(join(portalRoot, spec))) {
    console.error(`karma-quarantine.txt lists ${spec}, which does not exist. Remove the line.`);
    process.exit(1);
  }
}

const tsconfig = 'tsconfig.ci-spec.generated.json';
writeFileSync(join(portalRoot, tsconfig), JSON.stringify({
  extends: './tsconfig.spec.json',
  include: ['src/**/*.spec.ts', 'src/**/*.d.ts'],
  exclude: quarantined,
}, null, 2) + '\n');

console.log(`Quarantined specs (${quarantined.length}):`);
for (const spec of quarantined) console.log(`  - ${spec}`);

const args = ['test', '--watch=false', '--karma-config=karma.ci.cjs', `--ts-config=${tsconfig}`,
  ...quarantined.map(spec => `--exclude=${spec}`)];
const ng = join(portalRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'ng.cmd' : 'ng');
const result = spawnSync(ng, args, { cwd: portalRoot, stdio: 'inherit', shell: process.platform === 'win32' });
process.exit(result.status ?? 1);
