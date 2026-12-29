import { Router, Request, Response } from 'express';
import { contract } from '../lib/contract';
import type { EnvironmentCertificatesDto, EnvironmentDomainDto } from '../contracts';
import { getDb } from '../config/database';
import { Environment, EnvironmentName } from '../entities/Environment';
import { Project } from '../entities/Project';
import { ProjectAccessRole } from '../entities/ProjectMember';
import { AuthenticatedRequest, expressAuthenticate, logAudit } from '../middleware/auth';
import { requireProjectAccess } from '../lib/project-access';
import { findHostConflicts, hostConflictMessage, normalizeHost } from '../lib/host-conflicts';
import { CustomDomainError, ReservedDomainError, defaultEnvironmentHost, hostsForProjectDomain, normalizeCustomDomain, resolveEnvironmentHost, retargetManagedIngresses } from '../lib/environment-domain';
import { checkHosts } from '../lib/dns-check';
import { certificateRows, readCertificates } from '../lib/certificate-status';

/**
 * Domains (lib/environment-domain.ts, lib/dns-check.ts):
 *  - POST /projects/:projectId/domain/check { domain }   DNS pre-check of a project domain change
 *  - PUT  /projects/:projectId/environments/:environmentId/domain { customDomain, confirmDns? }
 *  - GET  /projects/:projectId/environments/:environmentId/certificates
 * PUT /projects/:id refuses a project domain change whose DNS is not ready unless confirmDns is
 * true (routes/projects.ts); the environment domain works the same way.
 */
const router = Router();

router.post('/projects/:projectId/domain/check', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const domain = normalizeHost(req.body?.domain);
    if (!domain) return res.status(400).json({ error: 'Enter a domain such as example.com.', code: 'invalid_domain' });
    const ds = await getDb();
    const envs = await ds.getRepository(Environment).find({ where: { projectId: req.params.projectId } });
    const planned = hostsForProjectDomain(envs, domain);
    const dns = await checkHosts(planned.map((p) => ({ host: p.host, label: p.environmentName })));
    return res.json({ domain, dns });
  } catch {
    return res.status(400).json({ error: 'Could not check DNS for this domain' });
  }
});

router.put('/projects/:projectId/environments/:environmentId/domain', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.DEVOPS);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    let custom: string | null;
    try {
      custom = normalizeCustomDomain(req.body?.customDomain);
    } catch (err: any) {
      if (err instanceof CustomDomainError || err instanceof ReservedDomainError) return res.status(400).json({ error: err.message, code: err.code });
      throw err;
    }
    const ds = await getDb();
    const repo = ds.getRepository(Environment);
    const env = await repo.findOne({ where: { id: req.params.environmentId, projectId: req.params.projectId } });
    if (!env || env.isActive === false) return res.status(404).json({ error: 'Environment not found' });
    if (env.name === EnvironmentName.PREVIEW) {
      return res.status(400).json({ error: 'Preview environments get one address per branch and cannot have a custom domain.', code: 'preview_custom_domain' });
    }
    const project = await ds.getRepository(Project).findOne({ where: { id: env.projectId } });
    const previousCustom = env.customDomain ?? null;
    const previousHost = normalizeHost(env.domain) || resolveEnvironmentHost(env, project);
    const host = custom || defaultEnvironmentHost(env, project);
    if (!host) return res.status(400).json({ error: 'This environment has no namespace yet. Deploy it once, then set its domain.' });
    if (custom === previousCustom && host === previousHost) {
      return res.json(contract<EnvironmentDomainDto>({ id: env.id, customDomain: custom, domain: host, ingress: 'unchanged' }));
    }

    const conflicts = await findHostConflicts({ projectId: env.projectId, environmentId: env.id, hosts: [host] });
    if (conflicts.length) {
      return res.status(409).json({
        error: conflicts.map((c) => hostConflictMessage(c, env.projectId)).join(' '),
        code: 'host_conflict',
        conflicts: conflicts.map((c) => ({ ...c, message: hostConflictMessage(c, env.projectId) })),
      });
    }

    let dns: Awaited<ReturnType<typeof checkHosts>> | undefined;
    if (req.body?.confirmDns !== true) {
      dns = await checkHosts([{ host, label: String(env.name) }]);
      if (dns.checked && !dns.ok) {
        return res.status(409).json({
          error: `DNS for ${host} does not point to this server yet. Add the record below, or save anyway.`,
          code: 'dns_not_ready',
          dns,
        });
      }
    }

    env.customDomain = custom;
    env.domain = host;
    await repo.save(env);

    // Cairn-managed Ingresses (deploys, sdk register) move to the new host now; cert-manager then
    // requests a certificate for it. Otherwise the next deploy applies it.
    let ingress: 'updated' | 'next-deploy' | 'error' = 'next-deploy';
    if (env.namespace && previousHost && previousHost !== host) {
      try {
        if (await retargetManagedIngresses(env.namespace, previousHost, host) > 0) ingress = 'updated';
      } catch (err: any) {
        console.warn(`[domains] ${env.id}: Ingress not moved to ${host}: ${err?.message || err}`);
        ingress = 'error';
      }
    }
    await logAudit({
      userId: (req as AuthenticatedRequest).user?.id,
      action: 'environment.domain_changed',
      targetType: 'Environment',
      targetId: env.id,
      metadata: { projectId: env.projectId, from: previousCustom, to: custom, host, ingress, dnsConfirmed: req.body?.confirmDns === true },
      ip: req.ip,
    });
    return res.json(contract<EnvironmentDomainDto>({ id: env.id, customDomain: custom, domain: host, ingress, ...(dns ? { dns } : {}) }));
  } catch {
    return res.status(400).json({ error: 'Could not save the domain' });
  }
});

router.get('/projects/:projectId/environments/:environmentId/certificates', expressAuthenticate, async (req: Request, res: Response) => {
  try {
    const access = await requireProjectAccess(req as AuthenticatedRequest, req.params.projectId, ProjectAccessRole.VIEWER);
    if (access.ok === false) return res.status(access.status).json({ error: access.error });
    const ds = await getDb();
    const env = await ds.getRepository(Environment).findOne({ where: { id: req.params.environmentId, projectId: req.params.projectId } });
    if (!env) return res.status(404).json({ error: 'Environment not found' });
    const project = await ds.getRepository(Project).findOne({ where: { id: env.projectId } });
    const host = resolveEnvironmentHost(env, project);
    const live = env.namespace ? await readCertificates(env.namespace) : { certificates: [], challenges: [] as any[], error: undefined };
    const rows = certificateRows([host], live.certificates, live.challenges);
    // DNS for hosts whose certificate is not ready: the usual reason a challenge fails.
    const waiting = rows.filter((r) => r.state !== 'ready').map((r) => ({ host: r.host }));
    const dns = waiting.length ? await checkHosts(waiting) : undefined;
    return res.json(contract<EnvironmentCertificatesDto>({
      host,
      customDomain: env.customDomain ?? null,
      certificates: rows.map((r) => ({ ...r, dns: dns?.rows.find((d) => d.host === r.host) || null })),
      ...(dns && !dns.checked ? { dnsNote: dns.skippedReason } : {}),
      ...(live.error ? { readError: live.error } : {}),
    }));
  } catch {
    return res.status(400).json({ error: 'Could not read certificate status' });
  }
});

export default router;
