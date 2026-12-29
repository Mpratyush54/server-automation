/**
 * Every ConfigMap, Secret, key table and metric the API reads has something that writes it.
 *
 * A read with no writer is a page that always shows "not set up" (or a check that always fails)
 * because nothing ever creates what it looks for. Each entry names the files that read the source
 * and the files that write it, with a pattern each file must contain, so a rename on one side
 * fails here. The scan at the bottom finds every ConfigMap or Secret the API reads by a literal
 * name (readNamespacedConfigMap / readNamespacedSecret and backup-setup's readConfigMap) and
 * fails when one is missing from the table.
 */
import fs from 'fs';
import path from 'path';

const REPO = path.join(__dirname, '..', '..', '..', '..');
const API_SRC = path.join(REPO, 'platform', 'api', 'src');

interface FileRef { file: string; contains: string }
interface Source {
  kind: 'ConfigMap' | 'Secret' | 'table' | 'metric';
  name: string;
  namespace?: string;
  readers: FileRef[];
  writers: FileRef[];
}

const api = (f: string, contains: string): FileRef => ({ file: `platform/api/src/${f}`, contains });
const ctl = (f: string, contains: string): FileRef => ({ file: `platformctl/${f}`, contains });

const DATA_SOURCES: Source[] = [
  // Backups (written by the host backup job, read by Settings -> Backups and the dashboard)
  {
    kind: 'ConfigMap', name: 'platform-backup-backup', namespace: 'platform',
    readers: [api('routes/backups.ts', 'platform-backup-${operation}')],
    writers: [ctl('internal/backup/status.go', '"platform-backup-" + kind')],
  },
  {
    kind: 'ConfigMap', name: 'platform-backup-restore-test', namespace: 'platform',
    readers: [api('routes/backups.ts', 'platform-backup-${operation}')],
    writers: [ctl('internal/backup/status.go', '"platform-backup-" + kind')],
  },
  {
    kind: 'ConfigMap', name: 'platform-backup-settings', namespace: 'platform',
    readers: [api('routes/backups.ts', 'platform-backup-settings'), api('routes/backup-setup.ts', "readConfigMap('platform-backup-settings')")],
    writers: [ctl('internal/backup/schedule.go', 'SettingsConfigMap = "platform-backup-settings"')],
  },
  {
    kind: 'ConfigMap', name: 'platform-backup-target', namespace: 'platform',
    readers: [api('routes/backups.ts', 'platform-backup-target'), api('lib/offsite-backup.ts', "NAME = 'platform-backup-target'"), api('routes/backup-setup.ts', "readConfigMap('platform-backup-target')")],
    writers: [ctl('internal/backup/target.go', 'TargetConfigMap       = "platform-backup-target"')],
  },
  {
    kind: 'Secret', name: 'platform-backup-target', namespace: 'platform',
    readers: [api('lib/offsite-backup.ts', 'readNamespacedSecret({ namespace: NAMESPACE, name: NAME })')],
    writers: [ctl('internal/backup/target.go', 'TargetSecret          = "platform-backup-target"')],
  },

  // Host operations
  {
    kind: 'ConfigMap', name: 'platform-license-status', namespace: 'platform',
    readers: [api('routes/license.ts', 'platform-license-status')],
    writers: [ctl('internal/license/status.go', 'ConfigMapName      = "platform-license-status"')],
  },
  {
    kind: 'ConfigMap', name: 'platform-upgrade-history', namespace: 'platform',
    readers: [api('routes/upgrade.ts', 'platform-upgrade-history')],
    writers: [ctl('cmd/upgrade.go', '"name": "platform-upgrade-history"')],
  },

  // Synthetics
  {
    kind: 'ConfigMap', name: 'synthetics-runner', namespace: 'synthetics',
    readers: [api('lib/synthetic-k8s.ts', "RUNNER_CONFIGMAP = 'synthetics-runner'")],
    writers: [ctl('internal/manifests/data/synthetics.yaml', 'name: synthetics-runner')],
  },
  {
    kind: 'ConfigMap', name: 'platform-ca', namespace: 'synthetics',
    readers: [api('lib/synthetic-k8s.ts', "PLATFORM_CA_CONFIGMAP = 'platform-ca'")],
    writers: [ctl('internal/components/synthetics.go', 'SyntheticsCAConfigMap = "platform-ca"')],
  },

  // Telemetry and logs: created by platformctl, then kept up to date by the API
  {
    kind: 'ConfigMap', name: 'telemetry-origins', namespace: 'monitoring',
    readers: [api('lib/telemetry-origins.ts', "ORIGINS_CONFIGMAP = 'telemetry-origins'")],
    writers: [
      ctl('internal/components/telemetry.go', '"name": "telemetry-origins"'),
      api('lib/telemetry-origins.ts', 'patchNamespacedConfigMap'),
    ],
  },
  {
    kind: 'ConfigMap', name: 'loki-runtime', namespace: 'monitoring',
    readers: [api('lib/loki-retention.ts', "'loki-runtime'")],
    writers: [
      ctl('internal/manifests/data/telemetry-loki-values.yaml', 'loki-runtime'),
      api('lib/loki-retention.ts', 'replaceNamespacedConfigMap'),
    ],
  },

  // Secrets the API reads in project namespaces and the platform namespace
  {
    kind: 'Secret', name: 'cairn-env', namespace: '<environment namespace>',
    readers: [api('lib/env-secrets.ts', "ENV_SECRET_NAME = 'cairn-env'"), api('lib/app-status.ts', 'name: CAIRN_ENV_SECRET')],
    writers: [api('lib/env-secrets.ts', 'createNamespacedSecret({ namespace, body })')],
  },
  {
    kind: 'Secret', name: 'source-registry', namespace: '<environment namespace>',
    readers: [api('lib/source-deploy.ts', "readNamespacedSecret({ namespace, name: 'source-registry' })")],
    writers: [api('lib/source-deploy.ts', "replaceNamespacedSecret({ namespace, name: 'source-registry'")],
  },
  {
    kind: 'Secret', name: 'registry-token-signer', namespace: 'platform',
    readers: [api('lib/registry-token.ts', "REGISTRY_SIGNER_SECRET = 'registry-token-signer'")],
    writers: [ctl('internal/components/builds.go', 'applySecret(RegistrySignerNamespace, "registry-token-signer"')],
  },

  // Key tables the host tools write too (the API reads them for the bell and the audit log)
  {
    kind: 'table', name: 'notifications',
    readers: [api('entities/Notification.ts', "@Entity('notifications')")],
    writers: [api('lib/notify.ts', 'Notification'), ctl('internal/backup/status.go', 'INSERT INTO notifications')],
  },
  {
    kind: 'table', name: 'audit_logs',
    readers: [api('routes/audit-logs.ts', 'AuditLog')],
    writers: [api('middleware/auth.ts', 'getRepository(AuditLog)'), ctl('internal/mfa/breakglass.go', 'INSERT INTO audit_logs')],
  },

  // Metrics the API queries from Prometheus (alert rules, observability)
  {
    kind: 'metric', name: 'kube_pod_container_resource_limits',
    readers: [api('lib/alerting-rules.ts', 'kube_pod_container_resource_limits')],
    writers: [ctl('internal/manifests/data/telemetry-grafana-values.yaml', 'kube-state-metrics:')],
  },
  {
    kind: 'metric', name: 'kube_pod_container_status_restarts_total',
    readers: [api('routes/observability.ts', 'kube_pod_container_status_restarts_total')],
    writers: [ctl('internal/manifests/data/telemetry-grafana-values.yaml', 'kube-state-metrics:')],
  },
  {
    // cAdvisor, scraped from the kubelet by the kube-prometheus-stack Prometheus.
    kind: 'metric', name: 'container_memory_working_set_bytes',
    readers: [api('lib/alerting-rules.ts', 'container_memory_working_set_bytes')],
    writers: [ctl('internal/manifests/data/telemetry-grafana-values.yaml', 'prometheusSpec:')],
  },
];

function read(rel: string): string {
  return fs.readFileSync(path.join(REPO, rel), 'utf8');
}

function walk(dir: string, out: string[] = []): string[] {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) walk(p, out);
    else if (e.name.endsWith('.ts')) out.push(p);
  }
  return out;
}

/** String constants declared in the API (`const NAME = 'value'`), for names read through a constant. */
function apiConstants(files: string[]): Map<string, string[]> {
  const out = new Map<string, string[]>();
  for (const f of files) {
    for (const m of fs.readFileSync(f, 'utf8').matchAll(/\bconst\s+([A-Z][A-Z0-9_]*)\s*=\s*'([^']+)'/g)) {
      out.set(m[1], [...(out.get(m[1]) || []), m[2]]);
    }
  }
  return out;
}

/** ConfigMap and Secret names the API reads by literal (or constant) name. */
function literalReads(): { kind: 'ConfigMap' | 'Secret'; name: string; file: string }[] {
  const files = walk(API_SRC);
  const consts = apiConstants(files);
  const found: { kind: 'ConfigMap' | 'Secret'; name: string; file: string }[] = [];
  for (const f of files) {
    const src = fs.readFileSync(f, 'utf8');
    const rel = path.relative(REPO, f).replace(/\\/g, '/');
    const calls = [
      ...[...src.matchAll(/readNamespaced(ConfigMap|Secret)\(\s*\{((?:[^{}]|\$\{[^}]*\})*)\}/g)].map((m) => ({ kind: m[1] as 'ConfigMap' | 'Secret', args: m[2] })),
    ];
    for (const { kind, args } of calls) {
      const name = /\bname:\s*(?:'([^']+)'|`([^`]+)`|([A-Z][A-Z0-9_]*)\b)/.exec(args);
      if (!name) continue; // a variable name: dynamic, not a fixed source
      if (name[1]) found.push({ kind, name: name[1], file: rel });
      else if (name[2]) {
        // `platform-backup-${operation}`: the operations it loops over.
        const ops = /\[([^\]]+)\]\.map\(async operation/.exec(src);
        const values = ops ? [...ops[1].matchAll(/'([^']+)'/g)].map((m) => m[1]) : [];
        if (!values.length) throw new Error(`cannot expand ${name[2]} in ${rel}`);
        for (const v of values) found.push({ kind, name: name[2].replace('${operation}', v), file: rel });
      } else {
        for (const v of consts.get(name[3]) || []) found.push({ kind, name: v, file: rel });
      }
    }
    // backup-setup reads platform ConfigMaps through readConfigMap('<name>').
    for (const m of src.matchAll(/\breadConfigMap\('([^']+)'\)/g)) found.push({ kind: 'ConfigMap', name: m[1], file: rel });
  }
  return found;
}

describe('data sources the API reads have a writer', () => {
  for (const s of DATA_SOURCES) {
    describe(`${s.kind} ${s.namespace ? `${s.namespace}/` : ''}${s.name}`, () => {
      it('is read where the table says', () => {
        for (const r of s.readers) {
          expect({ file: r.file, found: read(r.file).includes(r.contains) }).toEqual({ file: r.file, found: true });
        }
      });

      it('has at least one writer, and each writer still writes it', () => {
        expect(s.writers.length).toBeGreaterThan(0);
        for (const w of s.writers) {
          expect(fs.existsSync(path.join(REPO, w.file))).toBe(true);
          expect({ file: w.file, found: read(w.file).includes(w.contains) }).toEqual({ file: w.file, found: true });
        }
      });
    });
  }

  it('lists every ConfigMap and Secret the API reads by name', () => {
    const known = new Set(DATA_SOURCES.map((s) => `${s.kind}/${s.name}`));
    const missing = literalReads()
      .filter((r) => !known.has(`${r.kind}/${r.name}`))
      .map((r) => `${r.kind}/${r.name} (read in ${r.file})`);
    expect([...new Set(missing)]).toEqual([]);
  });

  it('finds the reads it is meant to find', () => {
    const names = new Set(literalReads().map((r) => `${r.kind}/${r.name}`));
    for (const n of ['ConfigMap/platform-backup-backup', 'ConfigMap/platform-license-status', 'Secret/registry-token-signer', 'Secret/cairn-env']) {
      expect(names.has(n)).toBe(true);
    }
  });
});
