import fs from 'fs';
import path from 'path';
import { API_ERROR_CODES, OAUTH_PROTOCOL_CODES } from '../../../src/lib/error-codes';

/**
 * Every error code the API can send must be listed in lib/error-codes.ts and have a plain
 * message in the portal (shared/error-messages.ts), so people never see a bare code.
 */

const SRC = path.join(__dirname, '..', '..', '..', 'src');
const PORTAL_MAP = path.join(__dirname, '..', '..', '..', '..', 'portal', 'src', 'app', 'shared', 'error-messages.ts');

/** Not API error codes: Node errno values used to mimic socket errors. */
const IGNORED = new Set(['ETIMEDOUT', 'ECONNREFUSED', 'ECONNRESET', 'ENOTFOUND']);

const CODE = '[A-Za-z][A-Za-z0-9]*(?:_[A-Za-z0-9]+)+';
const PATTERNS = [
  // { error: 'step_up_required' } and { code: 'host_conflict' }
  new RegExp(`\\b(?:error|code)\\s*:\\s*['"](${CODE})['"]`, 'g'),
  // readonly code = 'host_operations_disabled'
  new RegExp(`readonly\\s+code\\s*=\\s*['"](${CODE})['"]`, 'g'),
  // new ProjectDeleteConflict('message', 'project_already_deleted')
  new RegExp(`new\\s+ProjectDeleteConflict\\([^)]*?,\\s*['"](${CODE})['"]`, 'g'),
];
// readonly code: 'a' | 'b' | 'c'
const UNION = /readonly\s+code\s*:\s*((?:['"][A-Za-z0-9_]+['"]\s*\|?\s*)+)/g;

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    return entry.name.endsWith('.ts') && !entry.name.endsWith('.test.ts') ? [full] : [];
  });
}

function codesInSource(): Map<string, string> {
  const found = new Map<string, string>();
  for (const file of sourceFiles(SRC)) {
    const text = fs.readFileSync(file, 'utf8');
    for (const re of PATTERNS) {
      for (const m of text.matchAll(re)) found.set(m[1], path.relative(SRC, file));
    }
    for (const m of text.matchAll(UNION)) {
      for (const c of m[1].matchAll(/['"]([A-Za-z0-9_]+)['"]/g)) found.set(c[1], path.relative(SRC, file));
    }
  }
  for (const code of IGNORED) found.delete(code);
  return found;
}

describe('API error codes', () => {
  const listed = new Set<string>([...API_ERROR_CODES, ...OAUTH_PROTOCOL_CODES]);

  it('finds the known codes (the scan works)', () => {
    const found = codesInSource();
    for (const code of ['step_up_required', 'host_conflict', 'host_operations_disabled', 'project_already_deleted', 'no_pending_enrollment', 'BACKUP_KEY_EXISTS']) {
      expect(found.has(code)).toBe(true);
    }
  });

  it('lists every code the source sends in lib/error-codes.ts', () => {
    const missing = [...codesInSource()].filter(([code]) => !listed.has(code)).map(([code, file]) => `${code} (${file})`);
    expect(missing).toEqual([]);
  });

  it('keeps the two lists apart and without repeats', () => {
    const oauth = new Set<string>(OAUTH_PROTOCOL_CODES);
    expect(API_ERROR_CODES.filter((c) => oauth.has(c))).toEqual([]);
    expect(new Set(API_ERROR_CODES).size).toBe(API_ERROR_CODES.length);
  });

  it('has a portal message for every API error code', () => {
    const portal = fs.readFileSync(PORTAL_MAP, 'utf8');
    const missing = API_ERROR_CODES.filter((code) => !new RegExp(`^\\s*['"]?${code}['"]?\\s*:`, 'm').test(portal));
    expect(missing).toEqual([]);
  });
});
