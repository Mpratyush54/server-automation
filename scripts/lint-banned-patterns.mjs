#!/usr/bin/env node
// Bans code patterns that caused real bugs, with a per-file baseline of today's matches.
//
//   node scripts/lint-banned-patterns.mjs                 check against the baseline
//   node scripts/lint-banned-patterns.mjs --update        lower the baseline to today's counts (never raises)
//   node scripts/lint-banned-patterns.mjs --base=<file>   also fail if the baseline grew compared with <file>
//
// A new match fails. A file that has fewer matches than its baseline only prints a notice;
// run --update to lock the improvement in. Uses Node built-ins only (no install needed).
import { readFileSync, readdirSync, writeFileSync, existsSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const REPO = fileURLToPath(new URL('../', import.meta.url));
export const BASELINE_FILE = join(REPO, 'scripts', 'lint-banned-patterns.baseline.json');

const NOT_TESTS = [/\.spec\.tsx?$/, /\.test\.tsx?$/, /(^|\/)tests?\//];

export const RULES = [
  {
    id: 'math-random',
    why: 'Math.random() made up numbers that were shown as real data. Use real values, or crypto for ids.',
    roots: ['platform/portal/src/app', 'platform/api/src'],
    extensions: ['.ts'],
    exclude: NOT_TESTS,
    pattern: /Math\.random\(\s*\)/g,
    // Random ids, cache keys, retry jitter and backoff are fine.
    allowLine: /jitter|backoff|retry|uuid|nonce|idempotency|\bids?\b|[a-z]Id\b|\bkey\b|[a-z]Key\b/i,
  },
  {
    id: 'empty-catch',
    why: 'An empty catch hides the failure. Handle it, log it, or say in a comment why it is safe to ignore.',
    roots: ['platform/portal/src/app', 'sdk-node/src', 'sdk-react/src', 'sdk-angular/src'],
    extensions: ['.ts', '.tsx'],
    exclude: NOT_TESTS,
    pattern: /\bcatch\s*(?:\([^)]*\))?\s*\{\s*\}|\.catch\(\s*(?:\(\s*[\w$]*\s*\)|[\w$]+)\s*=>\s*\{\s*\}\s*\)/g,
  },
  {
    id: 'env-write',
    why: 'Writing process.env at runtime changes config for the whole process. Keep it in config/ or the rotate/recover code.',
    roots: ['platform/api/src'],
    extensions: ['.ts'],
    exclude: [...NOT_TESTS, /^platform\/api\/src\/config\//,
      /^platform\/api\/src\/lib\/secret-rotate\.ts$/, /^platform\/api\/src\/lib\/credential-recover\.ts$/],
    pattern: /process\.env(?:\.[A-Za-z_$][\w$]*|\[[^\]\n]+\])\s*=(?!=)/g,
  },
  {
    id: 'snapshot-params',
    why: 'A routed component is reused when only its route params change, so snapshot.params goes stale. Subscribe to paramMap.',
    roots: ['platform/portal/src/app'],
    extensions: ['.ts'],
    include: /\.component\.ts$/,
    exclude: NOT_TESTS,
    pattern: /snapshot\.(?:params|paramMap)\b/g,
  },
];

const toPosix = (p) => p.split(sep).join('/');

function* walk(dir) {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name.startsWith('.')) continue;
    const full = join(dir, entry.name);
    if (entry.isDirectory()) yield* walk(full);
    else if (entry.isFile()) yield full;
  }
}

/** True when the match starts inside a // or block comment line. */
function inComment(lineText, column) {
  const before = lineText.slice(0, column);
  const trimmed = lineText.trimStart();
  return before.includes('//') || trimmed.startsWith('*') || trimmed.startsWith('/*');
}

/** Matches of one rule in one file's text: [{ line, text }]. */
export function findMatches(rule, source) {
  const out = [];
  const lineStarts = [0];
  for (let i = 0; i < source.length; i++) if (source[i] === '\n') lineStarts.push(i + 1);
  const lineOf = (index) => {
    let lo = 0, hi = lineStarts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (lineStarts[mid] <= index) lo = mid; else hi = mid - 1;
    }
    return lo;
  };
  const re = new RegExp(rule.pattern.source, rule.pattern.flags.includes('g') ? rule.pattern.flags : rule.pattern.flags + 'g');
  for (let m = re.exec(source); m; m = re.exec(source)) {
    if (m[0].length === 0) { re.lastIndex++; continue; }
    const line = lineOf(m.index);
    const end = source.indexOf('\n', lineStarts[line]);
    const text = source.slice(lineStarts[line], end === -1 ? source.length : end);
    if (inComment(text, m.index - lineStarts[line])) continue;
    if (rule.allowLine && rule.allowLine.test(text)) continue;
    out.push({ line: line + 1, text: text.trim() });
  }
  return out;
}

export function ruleAppliesTo(rule, relPath) {
  if (!rule.roots.some((root) => relPath === root || relPath.startsWith(root + '/'))) return false;
  if (!rule.extensions.some((ext) => relPath.endsWith(ext))) return false;
  if (rule.include && !rule.include.test(relPath)) return false;
  if (rule.exclude && rule.exclude.some((re) => re.test(relPath))) return false;
  return true;
}

/** { [ruleId]: { [file]: [{ line, text }] } } for the whole repo (or `repo`). */
export function scan(repo = REPO, rules = RULES) {
  const result = {};
  for (const rule of rules) {
    result[rule.id] = {};
    for (const root of rule.roots) {
      for (const full of walk(join(repo, root))) {
        const rel = toPosix(relative(repo, full));
        if (!ruleAppliesTo(rule, rel)) continue;
        const matches = findMatches(rule, readFileSync(full, 'utf8'));
        if (matches.length) result[rule.id][rel] = matches;
      }
    }
  }
  return result;
}

export function countsOf(found) {
  const counts = {};
  for (const [rule, files] of Object.entries(found)) {
    counts[rule] = {};
    for (const file of Object.keys(files).sort()) counts[rule][file] = files[file].length;
  }
  return counts;
}

/** Compare found matches with a baseline. Returns { failures, improvements }. */
export function compare(found, baseline, rules = RULES) {
  const failures = [];
  const improvements = [];
  for (const rule of rules) {
    const files = found[rule.id] || {};
    const allowed = baseline[rule.id] || {};
    for (const [file, matches] of Object.entries(files)) {
      const max = allowed[file] || 0;
      if (matches.length > max) failures.push({ rule: rule.id, why: rule.why, file, count: matches.length, baseline: max, matches });
    }
    for (const [file, max] of Object.entries(allowed)) {
      const count = (files[file] || []).length;
      if (count < max) improvements.push({ rule: rule.id, file, count, baseline: max });
    }
  }
  return { failures, improvements };
}

/** Baseline entries that are higher in `next` than in `base` (or new). */
export function growth(base, next) {
  const grown = [];
  for (const [rule, files] of Object.entries(next)) {
    for (const [file, count] of Object.entries(files)) {
      const before = (base[rule] || {})[file] || 0;
      if (count > before) grown.push({ rule, file, before, after: count });
    }
  }
  return grown;
}

/** The baseline lowered to today's counts. Never raises an entry or adds one. */
export function shrink(baseline, counts) {
  const out = {};
  for (const rule of RULES) {
    out[rule.id] = {};
    for (const [file, max] of Object.entries(baseline[rule.id] || {})) {
      const now = Math.min(max, (counts[rule.id] || {})[file] || 0);
      if (now > 0) out[rule.id][file] = now;
    }
  }
  return out;
}

export function readBaseline(file = BASELINE_FILE) {
  if (!existsSync(file) || statSync(file).size === 0) return {};
  const data = JSON.parse(readFileSync(file, 'utf8'));
  delete data.$comment;
  return data;
}

function writeBaseline(data) {
  const ordered = { $comment: 'Matches allowed per file for scripts/lint-banned-patterns.mjs. May only shrink: fix code, then run the script with --update.' };
  for (const rule of RULES) {
    ordered[rule.id] = {};
    for (const file of Object.keys(data[rule.id] || {}).sort()) ordered[rule.id][file] = data[rule.id][file];
  }
  writeFileSync(BASELINE_FILE, JSON.stringify(ordered, null, 2) + '\n');
}

function main(argv) {
  const gha = !!process.env.GITHUB_ACTIONS;
  const found = scan();
  const counts = countsOf(found);
  const baseline = readBaseline();

  if (argv.includes('--update')) {
    writeBaseline(shrink(baseline, counts));
    console.log('Baseline lowered to the current counts.');
    return 0;
  }
  // One-time bootstrap only (the file is new). Refuses once a baseline exists.
  if (argv.includes('--init')) {
    if (existsSync(BASELINE_FILE)) { console.error('A baseline exists already; it may only shrink (--update).'); return 1; }
    writeBaseline(counts);
    return 0;
  }

  let failed = false;
  const baseArg = argv.find((a) => a.startsWith('--base='));
  if (baseArg) {
    const basePath = baseArg.slice('--base='.length);
    if (existsSync(basePath) && statSync(basePath).size > 0) {
      for (const g of growth(readBaseline(basePath), baseline)) {
        failed = true;
        const msg = `Baseline for ${g.rule} grew in ${g.file} (${g.before} -> ${g.after}). The baseline may only shrink: fix the code instead.`;
        console.error(gha ? `::error file=scripts/lint-banned-patterns.baseline.json::${msg}` : msg);
      }
    } else {
      console.log(`No base baseline at ${basePath}; skipping the growth check.`);
    }
  }

  const { failures, improvements } = compare(found, baseline);
  for (const f of failures) {
    failed = true;
    console.error(`\n${f.rule}: ${f.file} has ${f.count} match(es); ${f.baseline} allowed. ${f.why}`);
    for (const m of f.matches) {
      console.error(gha ? `::error file=${f.file},line=${m.line},title=${f.rule}::${f.why}` : `  ${f.file}:${m.line}  ${m.text}`);
    }
  }
  for (const i of improvements) {
    const msg = `${i.rule}: ${i.file} is down to ${i.count} (baseline ${i.baseline}). Run node scripts/lint-banned-patterns.mjs --update to lock it in.`;
    console.log(gha ? `::notice file=${i.file}::${msg}` : msg);
  }
  const total = Object.values(counts).reduce((n, files) => n + Object.values(files).reduce((a, b) => a + b, 0), 0);
  console.log(`\n${failed ? 'FAILED' : 'OK'}: ${total} baselined match(es) across ${RULES.length} rules; ${failures.length} file(s) over baseline.`);
  return failed ? 1 : 0;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exit(main(process.argv.slice(2)));
}
