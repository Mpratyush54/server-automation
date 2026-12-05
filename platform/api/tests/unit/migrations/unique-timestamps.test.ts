import fs from 'fs';
import path from 'path';

// TypeORM orders and records migrations by the timestamp in the class name.
// Two branches picking the same number merge cleanly in git but leave the
// run order undefined, so every timestamp must be used once.
const dir = path.join(__dirname, '..', '..', '..', 'src', 'migrations');
const files = fs.readdirSync(dir).filter((f) => /^\d+-.+\.ts$/.test(f));

describe('migration timestamps', () => {
  it('finds the migrations', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it('uses each file timestamp once', () => {
    const seen = new Map<string, string>();
    const clashes: string[] = [];
    for (const f of files) {
      const ts = f.split('-')[0];
      if (seen.has(ts)) clashes.push(`${seen.get(ts)} and ${f}`);
      seen.set(ts, f);
    }
    expect(clashes).toEqual([]);
  });

  it('names each migration with its file timestamp', () => {
    const mismatched: string[] = [];
    for (const f of files) {
      const ts = f.split('-')[0];
      const src = fs.readFileSync(path.join(dir, f), 'utf8');
      const name = /name\s*=\s*'([A-Za-z]+)(\d+)'/.exec(src);
      const cls = /export class ([A-Za-z]+)(\d+)\b/.exec(src);
      // `name` is optional: without it TypeORM uses the class name.
      if (!cls || cls[2] !== ts || (name && name[2] !== ts)) mismatched.push(f);
    }
    expect(mismatched).toEqual([]);
  });
});
