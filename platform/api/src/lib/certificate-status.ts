import { normalizeHost } from './host-conflicts';
import { loadKubeConfig } from './kube-config';
import { withTimeout } from './with-timeout';

/**
 * TLS certificate status per host for the environment view: cert-manager's Certificate in the
 * environment's namespace, and while it is not Ready, the ACME challenge's own reason (for
 * example "Waiting for HTTP-01 challenge propagation: ... no such host" when DNS points
 * elsewhere). Read-only; lists in project namespaces only (platform-namespace-baseline role).
 */

export type CertificateState = 'ready' | 'pending' | 'failed' | 'none';
export type CertificateRow = {
  host: string;
  state: CertificateState;
  certificate?: string;
  /** cert-manager's Ready condition reason and message. */
  reason?: string;
  message?: string;
  /** The ACME challenge for this host while the certificate is being issued. */
  challenge?: { type?: string; state?: string; reason?: string };
  notAfter?: string;
};

function readyCondition(cert: any): any {
  return (cert?.status?.conditions || []).find((c: any) => c?.type === 'Ready');
}

function certHosts(cert: any): string[] {
  const names: string[] = [...(cert?.spec?.dnsNames || [])];
  if (cert?.spec?.commonName) names.push(cert.spec.commonName);
  return [...new Set(names.map(normalizeHost).filter((h): h is string => !!h))];
}

/** One row per host: the hosts asked for first, then any other host a Certificate covers. */
export function certificateRows(hosts: (string | null | undefined)[], certificates: any[], challenges: any[]): CertificateRow[] {
  const wanted = [...new Set(hosts.map(normalizeHost).filter((h): h is string => !!h))];
  for (const cert of certificates || []) for (const h of certHosts(cert)) if (!wanted.includes(h)) wanted.push(h);
  return wanted.map((host) => {
    const cert = (certificates || []).find((c) => certHosts(c).includes(host));
    if (!cert) return { host, state: 'none' as const, message: 'No certificate yet. It is requested when the app is deployed with this address.' };
    const ready = readyCondition(cert);
    const base = { host, certificate: cert?.metadata?.name, reason: ready?.reason, message: ready?.message };
    if (ready?.status === 'True') return { ...base, state: 'ready' as const, notAfter: cert?.status?.notAfter };
    const challenge = (challenges || [])
      .filter((ch) => normalizeHost(ch?.spec?.dnsName) === host)
      .sort((a, b) => String(b?.metadata?.creationTimestamp || '').localeCompare(String(a?.metadata?.creationTimestamp || '')))[0];
    const challengeInfo = challenge ? { type: challenge?.spec?.type, state: challenge?.status?.state, reason: challenge?.status?.reason } : undefined;
    const failed = ['invalid', 'errored'].includes(String(challenge?.status?.state || '')) || ready?.reason === 'Failed';
    return { ...base, state: failed ? 'failed' as const : 'pending' as const, ...(challengeInfo ? { challenge: challengeInfo } : {}) };
  });
}

export type CertificateReader = (namespace: string) => Promise<{ certificates: any[]; challenges: any[]; error?: string }>;

/** Certificates and challenges in a namespace; a missing CRD or RBAC yields empty lists and an error note. */
export const readCertificates: CertificateReader = async (namespace) => {
  const k8s = await import('@kubernetes/client-node');
  const kc = new k8s.KubeConfig();
  loadKubeConfig(kc);
  const custom = kc.makeApiClient(k8s.CustomObjectsApi);
  const list = async (group: string, plural: string): Promise<{ items: any[]; error?: string }> => {
    try {
      const res: any = await custom.listNamespacedCustomObject({ group, version: 'v1', namespace, plural });
      return { items: (res?.body || res)?.items || [] };
    } catch (err: any) {
      const code = err?.code ?? err?.statusCode ?? err?.response?.statusCode;
      return { items: [], error: code === 404 ? `${plural}: cert-manager is not installed` : `${plural}: could not be read (${code || err?.message || 'error'})` };
    }
  };
  const [certs, challenges] = await Promise.all([
    withTimeout(list('cert-manager.io', 'certificates'), 5000, { items: [], error: 'certificates: timed out' }),
    withTimeout(list('acme.cert-manager.io', 'challenges'), 5000, { items: [], error: 'challenges: timed out' }),
  ]);
  return { certificates: certs.items, challenges: challenges.items, error: certs.error };
};
