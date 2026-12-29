import 'dotenv/config';
import 'reflect-metadata';
import express from 'express';
import cors, { CorsOptions } from 'cors';
import helmet from 'helmet';
import rateLimit from 'express-rate-limit';
import morgan from 'morgan';
import { validateSecurityEnv, resolveCorsOrigins } from './config/security-env';
import { armPostgresSocketTimeouts, getDb } from './config/database';
import { connectMongo } from './config/mongoose';
import { User } from './entities/User';
import apiRouter from './routes/api';
import { buildMcpRouter } from './routes/mcp';
import { stripInternalMcpHeader } from './lib/mcp-internal';
import { isMcpClientId } from './lib/mcp-oauth';
import { buildSyntheticsRunnerApp, syntheticsRunnerPort } from './synthetics-runner-app';
import { startBackgroundWork, stopBackgroundWork } from './lib/background';
import { configuredAdminEmail, ensureAdminUser } from './lib/seed-admin';
import { createLimiterStore } from './lib/rate-limit-store';
import { closeRedis } from './lib/redis';
import { drainingConnectionClose, installGracefulShutdown } from './lib/shutdown';
import { flushHeatmapBuffer } from './lib/heatmap-buffer';

/** Paths called cross-origin by browser SDKs (bearer SDK token, no cookies). */
const SDK_PUBLIC_PATH = /^\/api\/(sdk\/|errors\/rum$|logs\/ingest$)/;

/**
 * Remote MCP endpoint and the OAuth endpoints MCP clients call (#193). Browser-based MCP clients
 * call them cross-origin; they use bearer tokens or PKCE, never cookies.
 */
export const MCP_PUBLIC_PATH = /^\/(mcp\/?$|\.well-known\/oauth-|api\/oauth\/(register|token|revoke)$|api\/oauth\/\.well-known\/)/;

/** JSON body parser that keeps the raw bytes on req.rawBody (webhook signature verification). */
export const jsonBodyParser = express.json({
  limit: '10mb',
  verify: (req, _res, buf) => { (req as any).rawBody = buf; },
});

/**
 * Routes that read the raw request stream themselves (SDK `storage.upload()` streams the file
 * to PUT /api/storage/upload-raw/:id with the file's own Content-Type). The global JSON and
 * form parsers would consume a JSON or form file before the handler pipes it.
 */
export const RAW_BODY_PATH = /^\/api\/storage\/upload-raw\/[^/]+\/?$/;

/** Run `parser` except on RAW_BODY_PATH routes. */
export function unlessRawBody(parser: express.RequestHandler): express.RequestHandler {
  return (req, res, next) => (RAW_BODY_PATH.test(req.path) ? next() : parser(req, res, next));
}

/**
 * Request URL for access logs with every query-string value redacted. OAuth `code`/`state`,
 * one-time exchange codes and any legacy `?token=` must never reach log storage.
 */
export function redactUrlForLog(url: string | undefined): string {
  if (!url) return '-';
  const q = url.indexOf('?');
  if (q === -1) return url;
  const query = url.slice(q + 1).split('#')[0];
  const redacted = query
    .split('&')
    .filter(Boolean)
    .map((pair) => `${pair.split('=')[0]}=[REDACTED]`)
    .join('&');
  return `${url.slice(0, q)}?${redacted}`;
}

morgan.token('redacted-url', (req: express.Request) => redactUrlForLog(req.originalUrl || req.url));

/** Liveness/readiness paths polled by kubelet probes and load balancers. */
const HEALTH_PATHS = new Set(['/api/health', '/api/health/ready']);

/**
 * Successful health checks are not logged: probes and load-balancer checks
 * poll them every few seconds per node, which flooded the logs (and Loki)
 * without information. Failures (status >= 400) are still logged.
 */
export function skipHealthLog(req: express.Request, res: express.Response): boolean {
  const path = (req.originalUrl || req.url || '').split('?')[0];
  return HEALTH_PATHS.has(path) && res.statusCode < 400;
}

/** Access logger (morgan) that never logs query-string values. */
export function requestLogger(options: morgan.Options<express.Request, express.Response> = {}) {
  return morgan(':method :redacted-url :status :response-time ms - :res[content-length]', { skip: skipHealthLog, ...options });
}

/** Token request from a public remote MCP client (same test as routes/oidc.ts uses). */
export function isMcpPublicTokenRequest(req: express.Request): boolean {
  const body = (req.body || {}) as Record<string, unknown>;
  return isMcpClientId(body.client_id) && !req.headers.authorization && !body.client_secret;
}

export function buildApp(): express.Express {
  const app = express();
  app.set('trust proxy', 1); // behind the ingress controller; needed for per-IP rate limiting

  const allowedOrigins = new Set(resolveCorsOrigins());
  const corsDelegate = (req: express.Request, cb: (err: Error | null, options?: CorsOptions) => void) => {
    if (SDK_PUBLIC_PATH.test(req.path)) {
      // Browser SDKs run on customer origins; auth is a bearer SDK token, never cookies.
      return cb(null, { origin: true, credentials: false });
    }
    if (MCP_PUBLIC_PATH.test(req.path)) {
      return cb(null, {
        origin: true,
        credentials: false,
        exposedHeaders: ['WWW-Authenticate', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
        allowedHeaders: ['Authorization', 'Content-Type', 'Accept', 'Mcp-Session-Id', 'Mcp-Protocol-Version', 'Last-Event-ID'],
      });
    }
    const origin = req.header('Origin');
    // X-Next-Cursor: the audit log's next page (GET /audit-logs).
    cb(null, { origin: !!origin && allowedOrigins.has(origin.replace(/\/+$/, '')), credentials: false, exposedHeaders: ['X-Next-Cursor'] });
  };

  // Middleware
  // Portal and API share a site behind the ingress; 'same-site' keeps sibling subdomains working.
  app.use(helmet({ crossOriginResourcePolicy: { policy: 'same-site' } }));
  // The loopback MCP app's internal header never comes from outside (lib/mcp-internal.ts).
  app.use(stripInternalMcpHeader);
  app.use(drainingConnectionClose);
  app.use(cors(corsDelegate));

  // Brute-force protection on credential endpoints
  const credentialLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.AUTH_RATE_LIMIT_MAX) || 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many attempts. Please try again later.' },
    store: createLimiterStore('credential'), // shared across replicas (Redis)
  });
  app.use(
    [
      '/api/auth/login',
      '/api/auth/set-password',
      '/api/auth/github/callback',
      '/api/auth/gitlab/callback',
      '/api/auth/mfa/challenge', // also limited per account in routes/mfa.ts (#24)
    ],
    credentialLimiter,
  );
  // Credential-issuing endpoints (SDK tokens, agent tokens): limit creation, not listing.
  const issueLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.CREDENTIAL_ISSUE_RATE_LIMIT_MAX) || 30,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'Too many credential requests. Please try again later.' },
    store: createLimiterStore('issue'),
  });
  app.post(['/api/projects/:projectId/tokens', '/api/agent-tokens'], issueLimiter);
  // Dynamic client registration for AI assistants (#193): anonymous, so tightly limited per IP.
  const registerLimiter = rateLimit({
    windowMs: 60 * 60 * 1000,
    limit: Number(process.env.MCP_REGISTER_RATE_LIMIT_MAX) || 20,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { error: 'too_many_requests', error_description: 'Too many registrations. Try again later.' },
    store: createLimiterStore('oauth-register'),
  });
  app.post('/api/oauth/register', registerLimiter);
  // Remote MCP endpoint: generous, but bounded per client address.
  const mcpLimiter = rateLimit({
    windowMs: 60 * 1000,
    limit: Number(process.env.MCP_RATE_LIMIT_MAX) || 600,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    message: { jsonrpc: '2.0', error: { code: -32000, message: 'Too many requests' }, id: null },
    store: createLimiterStore('mcp'),
  });
  app.use('/mcp', mcpLimiter);

  // Keep the raw body for webhook signature verification (req.rawBody).
  // Not on raw-body routes (upload-raw): they stream the request themselves.
  app.use(unlessRawBody(jsonBodyParser));
  app.use(unlessRawBody(express.urlencoded({ extended: true })));

  // Token endpoint (needs the parsed body to tell clients apart): static OIDC clients keep the
  // credential limiter; public remote MCP clients refresh every hour, so they get their own,
  // higher limit per client_id + address.
  const mcpTokenLimiter = rateLimit({
    windowMs: 15 * 60 * 1000,
    limit: Number(process.env.MCP_TOKEN_RATE_LIMIT_MAX) || 120,
    standardHeaders: 'draft-7',
    legacyHeaders: false,
    keyGenerator: (req) => `${String((req.body || {}).client_id).slice(0, 64)}|${req.ip}`,
    message: { error: 'too_many_requests', error_description: 'Too many token requests. Try again later.' },
    store: createLimiterStore('oauth-token-mcp'),
  });
  app.use('/api/oauth/token', (req, res, next) =>
    (isMcpPublicTokenRequest(req) ? mcpTokenLimiter : credentialLimiter)(req, res, next));
  app.use(requestLogger());

  // Main API routing
  app.use('/api', apiRouter);
  // Remote MCP endpoint + OAuth discovery at the site root (/mcp, /.well-known/oauth-*) (#193).
  app.use(buildMcpRouter());

  // Fallback route handler
  app.use((req, res) => {
    res.status(404).json({ error: `Route not found: ${req.method} ${req.url}` });
  });
  return app;
}

async function bootstrap() {
  try {
    const problems = validateSecurityEnv();
    if (problems.length > 0) {
      console.error('[server] Refusing to start — insecure or missing configuration:');
      for (const p of problems) console.error(`  - ${p}`);
      process.exit(1);
    }

    console.log('[server] Initializing database connections...');
    // Initialize PostgreSQL
    const ds = await getDb();
    console.log(`[server] PostgreSQL connected to database: ${ds.options.database}`);
    armPostgresSocketTimeouts(ds);
    // The schema is owned by versioned migrations (node dist/migrate.js, run as
    // a Job before rollout). Never serve against a schema this build does not
    // know: the rollout then fails readiness and the old ReplicaSet keeps serving.
    if (await ds.showMigrations()) {
      if (process.env.DB_MIGRATE_ON_BOOT === 'true') {
        const { runPendingMigrations } = await import('./lib/migrations');
        const applied = await runPendingMigrations(ds);
        console.log(`[server] Applied migrations: ${applied.join(', ')}`);
      } else {
        throw new Error('database has pending migrations; run `node dist/migrate.js` (or `npm run migration:run`) first');
      }
    }
    try {
      const { recoverRedisAuth } = await import('./lib/credential-recover');
      const redisHeal = await recoverRedisAuth();
      if (!redisHeal.ok) {
        console.warn(`[server] Redis self-recovery: ${redisHeal.detail}`);
      }
    } catch (redisErr: any) {
      console.warn(`[server] Redis self-recovery skipped: ${redisErr.message}`);
    }

    // One admin from ADMIN_EMAIL / ADMIN_PASSWORD (platformctl prompt). No demo roster.
    const userRepo = ds.getRepository(User);
    const seeded = await ensureAdminUser(userRepo);
    if (seeded.created) {
      console.log(`[server] Created admin login ${configuredAdminEmail()}`);
    } else {
      console.log(`[server] Admin login ready: ${configuredAdminEmail()}`);
    }
    if (seeded.removedDemo > 0) {
      console.log(`[server] Removed ${seeded.removedDemo} leftover demo user(s)`);
    }

    // Initialize MongoDB
    try {
      await connectMongo();
      console.log('[server] MongoDB connected');
    } catch (mongoErr: any) {
      console.warn(`[server] MongoDB connection failed (non-blocking): ${mongoErr.message}`);
    }

    // Operation definitions (deploy, secret rotation, DB provisioning) must be
    // registered before the leader's operation-resume job runs (issue #23).
    await (await import('./lib/storage-providers')).encryptLegacyStorage(ds);
    try {
      const n = await (await import('./lib/smtp-secrets')).encryptLegacySmtpSecrets(ds);
      if (n) console.log(`[server] Encrypted stored credentials of ${n} SMTP configuration(s)`);
    } catch (err: any) {
      console.warn(`[server] SMTP credential encryption skipped: ${err?.message || err}`);
    }
    try {
      // SMTP_CONFIG_MODE=seed: copy SMTP_* env settings into Settings -> Email once (docs/operations/email.md).
      if (await (await import('./lib/email-config')).seedEmailFromEnv()) console.log('[server] E-mail settings seeded from SMTP_* environment variables');
    } catch (err: any) {
      console.warn(`[server] E-mail settings seed skipped: ${String(err?.message || err).slice(0, 200)}`);
    }
    await (await import('./lib/storage-providers')).ensureBundledStorage(ds);
    await import('./lib/operation-types');

    // Leader-elected periodic jobs on the platform-api-leader Lease (#19):
    // preview decay, deploy recovery, token cleanup, and the operation worker
    // (resume, outbox, cleanup; #23).
    startBackgroundWork();

    try {
      // Saved settings are read at use time; this only warms the cache for URL parsing.
      const { primeIntegrations } = await import('./lib/integrations');
      await primeIntegrations();
      console.log('[server] Integration settings loaded');
    } catch (integErr: any) {
      console.warn(`[server] Integration hydrate skipped: ${integErr.message}`);
    }

    // OIDC signing key from the platform-oidc-signing-key Secret (same key on
    // every replica and across restarts). Never throws.
    const { initOidcSigningKey } = await import('./lib/oidc-keys');
    const oidcKey = await initOidcSigningKey();
    console.log(`[server] OIDC signing key ready (kid ${oidcKey.kid}, source ${oidcKey.source})`);

    // Telemetry ingest-token key (#49): created once in platform-credentials. Never throws;
    // on failure the first use retries.
    const { initIngestSigningKey } = await import('./lib/telemetry-tokens');
    const ingestKey = await initIngestSigningKey();
    if (ingestKey.ok) console.log(`[server] Telemetry ingest signing key ready (${ingestKey.source})`);
    else console.warn(`[server] Telemetry ingest signing key not ready: ${ingestKey.error}`);

    const app = buildApp();
    const port = process.env.PORT || 3000;
    // Parse openapi.yaml once now, not on the first GET /api/openapi.json.
    try {
      const { loadOpenApiJson } = await import('./lib/openapi-spec');
      loadOpenApiJson();
    } catch (specErr: any) {
      console.warn(`[server] OpenAPI spec not preloaded: ${specErr.message}`);
    }

    const server = app.listen(port, () => {
      console.log(`[server] Platform Express backend running on http://localhost:${port}`);
    });
    // Runner-only listener for browser synthetic checks (see synthetics-runner-app.ts).
    const runnerPort = syntheticsRunnerPort();
    const runnerServer = runnerPort && String(runnerPort) !== String(port)
      ? buildSyntheticsRunnerApp().listen(runnerPort, () => console.log(`[server] Synthetics runner endpoints on port ${runnerPort}`))
      : null;
    installGracefulShutdown(server, {
      // Release the leader Lease first and wait for it: if the process exits
      // before the release lands, peers wait for the lease to expire (#19).
      preDrain: [{ name: 'released leadership', run: stopBackgroundWork }],
      closers: [
        ...(runnerServer ? [{ name: 'synthetics runner listener', close: () => new Promise<void>((resolve) => { runnerServer.close(() => resolve()); }) }] : []),
        // Before Postgres closes: write buffered heatmap counts (heatmap-buffer.ts).
        { name: 'heatmap buffer', close: flushHeatmapBuffer },
        { name: 'redis', close: closeRedis },
        { name: 'postgres', close: () => (ds.isInitialized ? ds.destroy() : undefined) },
        { name: 'mongodb', close: () => import('mongoose').then((m) => m.default.disconnect()) },
      ],
    });
  } catch (err: any) {
    console.error('[server] Bootstrapping failed:', err.message);
    process.exit(1);
  }
}

if (require.main === module) {
  bootstrap();
}
