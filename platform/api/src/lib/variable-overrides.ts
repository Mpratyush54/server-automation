/**
 * Which Cairn variables the running workload also sets itself.
 *
 * Cairn variables reach an app two ways: the SDK (`platform.config(KEY)`, live from
 * GET /api/sdk/config) and the `cairn-env` Secret, which Cairn-generated workloads load with
 * envFrom (your own manifests can too). `cairn-env` is Cairn's own source: it is not a finding.
 * When a container also sets the same name somewhere that wins over cairn-env (an `env` entry, a
 * Secret or ConfigMap loaded with `envFrom` after it, or anywhere when cairn-env is not loaded),
 * code that reads `process.env.KEY` / `os.environ['KEY']` gets that value, not Cairn's. Nothing in
 * Kubernetes tells you that, so this module does.
 *
 * Inside one container Kubernetes resolves a name like this: an explicit `env` entry wins over
 * `envFrom`; among `envFrom` sources the last one that has the key wins; a later duplicate `env`
 * entry wins over an earlier one.
 *
 * Values: only non-secret values Cairn can already read (a literal `env` value, a ConfigMap key)
 * may be returned, and only to callers that may read plain variable values and only for plain
 * Cairn variables. Secret values are never returned: at most whether they are the same.
 */

export type OverrideFrom = 'value' | 'secret' | 'configMap' | 'field' | 'resource';

/** The Secret Cairn writes with the environment's variables (lib/env-secrets.ts ENV_SECRET_NAME). */
export const CAIRN_ENV_SECRET = 'cairn-env';

export interface CairnVariable {
  key: string;
  type: 'plain' | 'secret';
  /** The value the SDK serves, only when the caller may compare values; never returned as is. */
  value?: string | null;
}

/** What `findOverrides` may look up: ConfigMap and Secret contents Cairn is allowed to read. */
export interface OverrideLookup {
  /** ConfigMap data, null when it could not be read (missing, forbidden, error). */
  configMap(name: string): Record<string, string> | null;
  /** Key names of a Secret Cairn may read (its own), null for your own Secrets (never read). */
  secretKeys(name: string): string[] | null;
}

export interface OverrideFinding {
  workload: { kind: string; name: string };
  container: string;
  /** `env`: an explicit env entry. `envFrom`: a whole Secret or ConfigMap loaded into the env. */
  via: 'env' | 'envFrom';
  from: OverrideFrom;
  /** Secret or ConfigMap name. */
  ref?: string;
  /** Key in that Secret or ConfigMap, when it differs from the variable name. */
  refKey?: string;
  /** false: the Secret or ConfigMap could not be checked, so it may or may not set this name. */
  certain: boolean;
  /** The value the container gets, only for literal env values and ConfigMaps when allowed. */
  valueInUse?: string;
  /** true/false when Cairn could compare both values, null when it could not. */
  same: boolean | null;
}

export interface VariableOverride {
  key: string;
  cairnType: 'plain' | 'secret';
  /** True when at least one container certainly sets it and the value differs or can't be compared. */
  overridden: boolean;
  findings: OverrideFinding[];
  summary: string;
  fix: string;
}

interface Source { via: 'env' | 'envFrom'; from: OverrideFrom; ref?: string; refKey?: string; certain: boolean; literal?: string }

/** How one container resolves `name`: the winning source, or the unchecked envFrom sources that might set it. */
export function resolveInContainer(container: any, name: string, lookup: OverrideLookup): Source[] {
  const envEntries = (container?.env || []).filter((e: any) => e?.name === name);
  const e = envEntries[envEntries.length - 1];
  if (e) {
    const s = e.valueFrom?.secretKeyRef; const m = e.valueFrom?.configMapKeyRef;
    if (s?.name) return [{ via: 'env', from: 'secret', ref: s.name, refKey: s.key, certain: true }];
    if (m?.name) return [{ via: 'env', from: 'configMap', ref: m.name, refKey: m.key, certain: true }];
    if (e.valueFrom?.fieldRef) return [{ via: 'env', from: 'field', certain: true }];
    if (e.valueFrom?.resourceFieldRef) return [{ via: 'env', from: 'resource', certain: true }];
    return [{ via: 'env', from: 'value', certain: true, literal: e.value ?? '' }];
  }
  // envFrom: the last source that has the key wins. Unchecked sources may set it too.
  const maybe: Source[] = [];
  const sources = [...(container?.envFrom || [])].reverse();
  for (const f of sources) {
    const prefix = typeof f?.prefix === 'string' ? f.prefix : '';
    if (prefix && !name.startsWith(prefix)) continue;
    const key = name.slice(prefix.length);
    const refKey = prefix ? key : undefined;
    if (f?.configMapRef?.name) {
      const data = lookup.configMap(f.configMapRef.name);
      if (data === null) { maybe.push({ via: 'envFrom', from: 'configMap', ref: f.configMapRef.name, refKey, certain: false }); continue; }
      if (Object.prototype.hasOwnProperty.call(data, key)) return [...maybe, { via: 'envFrom', from: 'configMap', ref: f.configMapRef.name, refKey, certain: true }];
    }
    if (f?.secretRef?.name === CAIRN_ENV_SECRET && !prefix) {
      // Cairn's own source: it wins over every envFrom source before it that has the key.
      const keys = lookup.secretKeys(CAIRN_ENV_SECRET);
      if (keys === null || keys.includes(key)) return maybe;
      continue;
    }
    if (f?.secretRef?.name) {
      const keys = lookup.secretKeys(f.secretRef.name);
      if (keys === null) { maybe.push({ via: 'envFrom', from: 'secret', ref: f.secretRef.name, refKey, certain: false }); continue; }
      if (keys.includes(key)) return [...maybe, { via: 'envFrom', from: 'secret', ref: f.secretRef.name, refKey, certain: true }];
    }
  }
  return maybe;
}

function describeSource(f: OverrideFinding): string {
  const where = `${f.workload.kind} ${f.workload.name}`;
  const key = f.refKey ? ` (key ${f.refKey})` : '';
  if (f.via === 'env') {
    if (f.from === 'value') return `${where} sets it in env`;
    if (f.from === 'secret') return `${where} sets it in env from Secret ${f.ref}${key}`;
    if (f.from === 'configMap') return `${where} sets it in env from ConfigMap ${f.ref}${key}`;
    return `${where} sets it in env from a pod ${f.from === 'field' ? 'field' : 'resource'}`;
  }
  const kind = f.from === 'secret' ? 'Secret' : 'ConfigMap';
  return f.certain ? `${where} loads it from ${kind} ${f.ref}${key} (envFrom)`
    : `${where} loads ${kind} ${f.ref} (envFrom), which may set it (Cairn can't read it)`;
}

/**
 * For each Cairn variable, the containers that also set that name and where the value comes from.
 * Workloads are raw Deployment or StatefulSet objects. Only app containers count (not init containers).
 */
export function findOverrides(
  variables: CairnVariable[],
  workloads: Array<{ kind: string; object: any }>,
  lookup: OverrideLookup,
  opts: { revealValues?: boolean } = {},
): VariableOverride[] {
  const out: VariableOverride[] = [];
  for (const v of variables) {
    const findings: OverrideFinding[] = [];
    for (const { kind, object } of workloads) {
      for (const ct of object?.spec?.template?.spec?.containers || []) {
        for (const s of resolveInContainer(ct, v.key, lookup)) {
          let inUse: string | undefined;
          if (s.from === 'value') inUse = s.literal;
          else if (s.from === 'configMap' && s.certain) inUse = lookup.configMap(s.ref!)?.[s.refKey ?? v.key];
          const comparable = inUse !== undefined && typeof v.value === 'string';
          findings.push({
            workload: { kind, name: object?.metadata?.name || '' },
            container: ct.name,
            via: s.via, from: s.from,
            ...(s.ref ? { ref: s.ref } : {}),
            ...(s.refKey && s.refKey !== v.key ? { refKey: s.refKey } : {}),
            certain: s.certain,
            // Secret values are never returned, and plain ones only to callers who may read them.
            ...(inUse !== undefined && opts.revealValues && v.type === 'plain' ? { valueInUse: inUse } : {}),
            same: comparable ? inUse === v.value : null,
          });
        }
      }
    }
    if (!findings.length) continue;
    const overridden = findings.some(f => f.certain && f.same !== true);
    const first = findings.find(f => f.certain && f.same !== true) || findings[0];
    const rest = findings.length > 1 ? ` (and ${findings.length - 1} more)` : '';
    const summary = overridden
      ? `${describeSource(first)}${rest}. Code that reads ${v.key} from the environment gets that value, not Cairn's. platform.config('${v.key}') returns Cairn's value.`
      : findings.every(f => f.certain)
        ? `${describeSource(first)}${rest}, with the same value as Cairn.`
        : `${describeSource(first)}${rest}.`;
    const fix = first.via === 'env'
      ? `Remove ${v.key} from the env of ${first.workload.kind} ${first.workload.name}, or read it with platform.config('${v.key}').`
      : `Remove ${v.key} from ${first.from === 'secret' ? 'Secret' : 'ConfigMap'} ${first.ref}, or read it with platform.config('${v.key}').`;
    out.push({ key: v.key, cairnType: v.type, overridden, findings, summary, fix });
  }
  return out.sort((a, b) => a.key.localeCompare(b.key));
}
