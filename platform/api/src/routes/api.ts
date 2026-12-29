import databaseInsightsRoutes from './database-insights';
import releaseRoutes from './releases';
import errorTrackingRoutes from './error-tracking';
import { Router } from 'express';
const router = Router();

import authRoutes from './auth';
import mfaRoutes from './mfa';
import oidcRoutes from './oidc';
import projectRoutes from './projects';
import projectArgoRoutes from './project-argocd';
import envSecretRoutes from './env-secrets';
import deploymentRoutes from './deployments';
import autoscalingRoutes from './autoscaling';
import environmentDeployRoutes from './environment-deploy';
import domainRoutes from './domains';
import dnsRecordRoutes from './dns-records';
import appResourceRoutes from './app-resources';
import appStatusRoutes from './app-status';
import capacityRoutes from './capacity';
import configRoutes from './config';
import secretRoutes from './secrets';
import environmentRoutes from './environment';
import storageRoutes from './storage';
import alertRoutes from './alerts';
import alertingRoutes from './alerting';
import dbConnectionRoutes from './db-connections';
import bootstrapRoutes from './bootstrap';
import webhookRoutes from './webhooks';
import cicdRoutes from './cicd';
import sdkRoutes from './sdk';
import metricRoutes from './metrics';
import settingRoutes from './settings';
import emailSettingsRoutes from './email-settings';
import auditLogRoutes from './audit-logs';
import bugReportRoutes from './bug-reports';
import dbProvisionRoutes from './db-provision';
import versionRoutes from './version';
import agentTokenRoutes from './agent-tokens';
import agentCommandRoutes from './agent-commands';
import agentActionRoutes from './agent-actions';
import mcpConnectionRoutes from './mcp-connections';
import notificationRoutes from './notifications';
import { loadOpenApiJson, OpenApiUnavailableError } from '../lib/openapi-spec';
import healthRoutes from './health';
import buildRoutes from './builds';
import appCommandRoutes from './app-commands';
import registryTokenRoutes from './registry-token';
import operationRoutes from './operations';
import backupRoutes from './backups';
import backupSetupRoutes from './backup-setup';
import upgradeRoutes from './upgrade';
import licenseRoutes from './license';
import telemetryRoutes from './telemetry';
import privacyRoutes from './privacy';
import replayRoutes from './replays';
import gitAppRoutes from './git-apps';
import topologyRoutes from './topology';
import syntheticRoutes from './synthetics';
import observabilityRoutes from './observability';
import statusPageRoutes from './status-pages';
import heatmapRoutes from './heatmaps';
import usageRoutes from './usage';

router.use('/', errorTrackingRoutes);
router.use('/', registryTokenRoutes); // build registry realm: per-project pull credentials only (#55)
router.use('/', healthRoutes); // GET /api/health/ready (readiness: DB only; Redis reported, not gating)
router.use('/', telemetryRoutes); // ingress-nginx external auth for the collector (#49); token-authenticated itself
router.use('/', privacyRoutes); // PII scrubbing, retention, consent hooks, GDPR delete (#47)
router.use('/', replayRoutes); // session replay: SDK chunk ingest + portal sessions/player (#40)
router.use('/', oidcRoutes); // before authRoutes: OIDC provider + GitHub/GitLab login (state cookie)
router.use('/', authRoutes);
router.use('/', mfaRoutes); // TOTP MFA: enrolment, login challenge, step-up (#24)
router.use('/', versionRoutes);
router.use('/', projectRoutes);
router.use('/', projectArgoRoutes);
router.use('/', deploymentRoutes);
router.use('/', autoscalingRoutes);
router.use('/', environmentDeployRoutes); // deploy folder + deploy form validation
router.use('/', domainRoutes); // custom domain per environment, DNS pre-checks, certificate status
router.use('/', dnsRecordRoutes); // "Records to add" checklist
router.use('/', appResourceRoutes); // container CPU/memory per environment
router.use('/', appStatusRoutes); // pods, events, container logs, env var status per environment
router.use('/', capacityRoutes); // cluster CPU/memory allocatable vs requested, pods waiting for room
router.use('/', buildRoutes);
router.use('/', appCommandRoutes); // Run command: one-off Jobs from the app's image, with history
router.use('/', releaseRoutes);
router.use('/', configRoutes);
router.use('/', secretRoutes);
router.use('/', environmentRoutes); // merged config + secrets view for the Environment tab (#29)
router.use('/', envSecretRoutes); // cairn-sdk token rotation + per-project registry pull credential
router.use('/', storageRoutes);
router.use('/', alertRoutes);
router.use('/', alertingRoutes); // monitors, SLOs, silences, channels, on-call, incidents (#43)
router.use('/', dbConnectionRoutes);
router.use('/', bootstrapRoutes);
router.use('/', webhookRoutes);
router.use('/', cicdRoutes);
router.use('/', sdkRoutes);
router.use('/', metricRoutes);
router.use('/', emailSettingsRoutes); // Settings -> Email (admin) + own notification preferences
router.use('/', settingRoutes);
router.use('/', gitAppRoutes); // GitHub App manifest flow + GitLab OAuth app automation (#35)
router.use('/', auditLogRoutes);
router.use('/', bugReportRoutes);
router.use('/', dbProvisionRoutes);
router.use('/', databaseInsightsRoutes);
router.use('/', agentTokenRoutes);
router.use('/', agentCommandRoutes);
router.use('/', agentActionRoutes);
router.use('/', mcpConnectionRoutes); // connected AI assistants (remote MCP grants, #193)
router.use('/', notificationRoutes);
router.use('/', operationRoutes);
router.use('/', backupRoutes);
router.use('/', backupSetupRoutes); // backups from the portal: runs platformctl on the host in a Job (#6)
router.use('/', upgradeRoutes); // upgrade from the portal: `platformctl upgrade` in a host Job (#7)
router.use('/', licenseRoutes);
router.use('/', syntheticRoutes); // synthetic checks, results, status feed, browser runner (#42)
router.use('/', observabilityRoutes); // project-scoped Prometheus/Loki/Tempo/Pyroscope query proxies, fleet view (#48)
router.use('/', statusPageRoutes); // public status pages + incidents (#46)
router.use('/', heatmapRoutes); // click/scroll heatmaps: SDK ingest + project queries (Phase 4 B2)
router.use('/', usageRoutes); // per-project usage metering, quotas, cost reports (#57)
router.use('/', topologyRoutes); // GET /projects/:projectId/environments/:envId/topology (#31)

/** GET /api/openapi.json — OpenAPI 3 spec derived from openapi.yaml (parsed once, cached). */
router.get('/openapi.json', (_req, res) => {
  try {
    res.type('application/json').send(loadOpenApiJson());
  } catch (err: any) {
    res.status(500).json({ error: err instanceof OpenApiUnavailableError ? err.message : 'Failed to load OpenAPI spec' });
  }
});

router.use((req, res) => {
  res.status(404).json({
    error: `Route not found: ${req.method} ${req.originalUrl}`,
  });
});

export default router;
