// Turns an audit entry's action code and metadata into plain words, so the
// audit log reads as "Environment: production · Commit: 6ab6107" instead of a
// raw JSON dump.

export interface AuditDetail {
  label: string;
  value: string;
}

const ACRONYMS: Record<string, string> = {
  id: 'ID', ids: 'IDs', ip: 'IP', url: 'URL', urls: 'URLs', db: 'Database', mfa: 'MFA', sso: 'SSO',
  dns: 'DNS', tls: 'TLS', api: 'API', sdk: 'SDK', mcp: 'MCP', oauth: 'OAuth', argocd: 'Argo CD', k8s: 'Kubernetes',
};

const LABELS: Record<string, string> = {
  durationMs: 'Duration',
  argumentKeys: 'Arguments',
  ok: 'Succeeded',
  by: 'By',
  ownerUserId: 'Owner',
  actorUserId: 'Actor',
  userId: 'User',
};

const MAX_TEXT = 200;
const ISO_DATE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function words(text: string): string[] {
  return String(text)
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .split(/[\s_.:\-]+/)
    .filter(Boolean)
    .map((word) => word.toLowerCase());
}

function sentence(text: string): string {
  const parts = words(text).map((word) => ACRONYMS[word] ?? word);
  if (!parts.length) return '';
  const first = parts[0];
  parts[0] = first === first.toLowerCase() ? first[0].toUpperCase() + first.slice(1) : first;
  return parts.join(' ');
}

/** "agent_token.create" -> "Agent token create" */
export function auditActionText(action: string | null | undefined): string {
  return sentence(action || '') || 'Action';
}

export function auditLabel(key: string): string {
  return LABELS[key] ?? sentence(key);
}

function formatDuration(ms: number): string {
  if (ms < 1000) return `${Math.round(ms)} ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)} s`;
  return `${Math.floor(ms / 60_000)} min ${Math.round((ms % 60_000) / 1000)} s`;
}

function valueText(key: string, value: unknown, lookupName?: (id: string) => string | null | undefined): string {
  if (value === null || value === undefined || value === '') return '—';
  if (typeof value === 'boolean') return value ? 'Yes' : 'No';
  if (typeof value === 'number') return key === 'durationMs' ? formatDuration(value) : value.toLocaleString();
  if (Array.isArray(value)) return value.length ? value.map((item) => valueText(key, item, lookupName)).join(', ') : 'None';
  if (typeof value === 'object') {
    return Object.entries(value as Record<string, unknown>)
      .filter(([, inner]) => inner !== undefined)
      .map(([innerKey, inner]) => `${auditLabel(innerKey)}: ${valueText(innerKey, inner, lookupName)}`)
      .join('; ') || '—';
  }
  const text = String(value);
  if (UUID.test(text)) {
    const name = lookupName?.(text);
    if (name) return name;
  }
  if (ISO_DATE.test(text) && !Number.isNaN(Date.parse(text))) return new Date(text).toLocaleString();
  return text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT - 1)}…` : text;
}

/** One { label, value } per metadata field; nested objects are flattened into the value. */
export function auditDetails(metadata: unknown, lookupName?: (id: string) => string | null | undefined): AuditDetail[] {
  if (metadata === null || metadata === undefined || metadata === '') return [];
  let data: unknown = metadata;
  if (typeof data === 'string') {
    try { data = JSON.parse(data); } catch { return [{ label: 'Details', value: valueText('', data, lookupName) }]; }
  }
  if (typeof data !== 'object' || data === null || Array.isArray(data)) {
    return [{ label: 'Details', value: valueText('', data, lookupName) }];
  }
  return Object.entries(data as Record<string, unknown>)
    .filter(([, value]) => value !== undefined)
    .map(([key, value]) => ({ label: auditLabel(key), value: valueText(key, value, lookupName) }));
}
