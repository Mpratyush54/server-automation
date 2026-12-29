/**
 * L1 regressions — helmet headers, CORS allowlist, rate limiting on credential
 * endpoints, raw body capture.
 */
jest.mock('@kubernetes/client-node', () => ({
  KubeConfig: jest.fn().mockImplementation(() => ({
    loadFromCluster: jest.fn(),
    loadFromDefault: jest.fn(),
    makeApiClient: jest.fn().mockReturnValue({}),
  })),
  CoreV1Api: jest.fn(),
  AppsV1Api: jest.fn(),
  NetworkingV1Api: jest.fn(),
  CustomObjectsApi: jest.fn(),
}));
jest.mock('../../src/config/database', () => ({
  getDb: jest.fn().mockRejectedValue(new Error('no db in unit tests')),
}));

import request from 'supertest';
import express from 'express';

process.env.JWT_SECRET = 'server-test-jwt-secret-0123456789abcdef';
process.env.CORS_ORIGINS = 'https://portal.example.com';
process.env.AUTH_RATE_LIMIT_MAX = '3';
process.env.MCP_TOKEN_RATE_LIMIT_MAX = '4';

// eslint-disable-next-line @typescript-eslint/no-var-requires
const { buildApp, jsonBodyParser, requestLogger, redactUrlForLog, isMcpPublicTokenRequest, unlessRawBody, RAW_BODY_PATH } = require('../../src/server');
// eslint-disable-next-line @typescript-eslint/no-var-requires
const { stripInternalMcpHeader, MCP_INTERNAL_HEADER } = require('../../src/lib/mcp-internal');

describe('buildApp security middleware', () => {
  let app: express.Express;
  beforeAll(() => { app = buildApp(); });

  it('sets helmet security headers', async () => {
    const r = await request(app).get('/api/health');
    expect(r.headers['x-content-type-options']).toBe('nosniff');
    expect(r.headers['x-powered-by']).toBeUndefined();
  });

  it('allows CORS only for allowlisted origins on human endpoints', async () => {
    const ok = await request(app).get('/api/health').set('Origin', 'https://portal.example.com');
    expect(ok.headers['access-control-allow-origin']).toBe('https://portal.example.com');
    const local = await request(app).get('/api/health').set('Origin', 'http://localhost:4200');
    expect(local.headers['access-control-allow-origin']).toBe('http://localhost:4200');
    const evil = await request(app).get('/api/health').set('Origin', 'https://evil.example.net');
    expect(evil.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('reflects any origin (without credentials) on SDK ingest endpoints', async () => {
    const r = await request(app).options('/api/sdk/logs')
      .set('Origin', 'https://customer-app.example.org')
      .set('Access-Control-Request-Method', 'POST');
    expect(r.headers['access-control-allow-origin']).toBe('https://customer-app.example.org');
    expect(r.headers['access-control-allow-credentials']).toBeUndefined();
  });

  it('rate-limits the login endpoint', async () => {
    let last = 0;
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/api/auth/login').send({ email: 'x@y.io', password: 'nope' });
      last = r.status;
    }
    expect(last).toBe(429);
  });

  it('gives public MCP token requests their own limiter per client_id + address (not the credential limiter)', async () => {
    const mcpA = 'mcp_' + 'a'.repeat(32);
    const mcpB = 'mcp_' + 'b'.repeat(32);
    const statuses: number[] = [];
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/api/oauth/token').type('form').send({ grant_type: 'refresh_token', client_id: mcpA, refresh_token: 'x' });
      statuses.push(r.status);
    }
    // AUTH_RATE_LIMIT_MAX=3 does not apply; MCP_TOKEN_RATE_LIMIT_MAX=4 does.
    expect(statuses.slice(0, 4)).not.toContain(429);
    expect(statuses[4]).toBe(429);
    const other = await request(app).post('/api/oauth/token').type('form').send({ grant_type: 'refresh_token', client_id: mcpB, refresh_token: 'x' });
    expect(other.status).not.toBe(429);
  });

  it('keeps static OIDC clients on the credential limiter', async () => {
    let last = 0;
    for (let i = 0; i < 5; i++) {
      const r = await request(app).post('/api/oauth/token').type('form')
        .set('Authorization', `Basic ${Buffer.from('grafana:wrong').toString('base64')}`)
        .send({ grant_type: 'authorization_code', code: 'x' });
      last = r.status;
    }
    expect(last).toBe(429);
  });

  it('classifies MCP token requests like the token endpoint does', () => {
    const id = 'mcp_' + 'c'.repeat(32);
    expect(isMcpPublicTokenRequest({ body: { client_id: id }, headers: {} })).toBe(true);
    expect(isMcpPublicTokenRequest({ body: { client_id: id, client_secret: 's' }, headers: {} })).toBe(false);
    expect(isMcpPublicTokenRequest({ body: { client_id: id }, headers: { authorization: 'Basic x' } })).toBe(false);
    expect(isMcpPublicTokenRequest({ body: { client_id: 'grafana' }, headers: {} })).toBe(false);
  });

  it('strips the internal MCP header from public requests', () => {
    const req: any = { headers: { [MCP_INTERNAL_HEADER]: 'anything', other: '1' } };
    const next = jest.fn();
    stripInternalMcpHeader(req, {}, next);
    expect(req.headers[MCP_INTERNAL_HEADER]).toBeUndefined();
    expect(req.headers.other).toBe('1');
    expect(next).toHaveBeenCalled();
  });

  it('captures the raw JSON body on req.rawBody (byte-exact, for webhook HMACs)', async () => {
    let raw: Buffer | undefined;
    let parsed: any;
    const probe = express();
    probe.use(jsonBodyParser);
    probe.post('/x', (req, res) => { raw = (req as any).rawBody; parsed = req.body; res.json({ ok: true }); });
    const payload = '{ "a" : 1,"b":[2] }';
    await request(probe).post('/x').set('Content-Type', 'application/json').send(payload);
    expect(raw?.toString()).toBe(payload);
    expect(parsed).toEqual({ a: 1, b: [2] });
  });

  it('leaves JSON and form bodies of raw upload routes unread for the handler to stream', async () => {
    const probe = express();
    probe.use(unlessRawBody(jsonBodyParser));
    probe.use(unlessRawBody(express.urlencoded({ extended: true })));
    const read = (req: express.Request) => new Promise<string>((resolve) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => resolve(Buffer.concat(chunks).toString()));
    });
    probe.put('/api/storage/upload-raw/:id', async (req, res) => res.json({ streamed: await read(req), body: req.body ?? null }));
    probe.post('/api/other', (req, res) => res.json({ body: req.body }));

    const json = '{"a":1,"b":[2]}';
    let r = await request(probe).put('/api/storage/upload-raw/f1').set('Content-Type', 'application/json').send(json);
    expect(r.body.streamed).toBe(json);
    const form = 'a=1&b=2';
    r = await request(probe).put('/api/storage/upload-raw/f1').set('Content-Type', 'application/x-www-form-urlencoded').send(form);
    expect(r.body.streamed).toBe(form);
    // Every other route is still parsed.
    r = await request(probe).post('/api/other').set('Content-Type', 'application/json').send(json);
    expect(r.body.body).toEqual({ a: 1, b: [2] });
    expect(RAW_BODY_PATH.test('/api/storage/upload-raw/abc')).toBe(true);
    expect(RAW_BODY_PATH.test('/api/storage/upload-url')).toBe(false);
  });

  it('buildApp passes a JSON upload body through to upload-raw unparsed', async () => {
    // No auth header: the route answers 401, but only after the parsers ran (or were skipped).
    const r = await request(app).put('/api/storage/upload-raw/00000000-0000-4000-8000-000000000001')
      .set('Content-Type', 'application/json').send('{not json');
    expect(r.status).not.toBe(400);
  });

  it('never writes query-string values (OAuth code/state, tokens) to the access log', async () => {
    const lines: string[] = [];
    const probe = express();
    probe.use(requestLogger({ stream: { write: (l: string) => { lines.push(l); } } }));
    probe.get('/api/auth/github/callback', (_req, res) => res.json({ ok: true }));
    await request(probe).get('/api/auth/github/callback?code=oauth-code-123&state=state-456&token=jwt-789');
    const log = lines.join('');
    expect(log).toContain('/api/auth/github/callback?code=[REDACTED]&state=[REDACTED]&token=[REDACTED]');
    expect(log).not.toMatch(/oauth-code-123|state-456|jwt-789/);
  });

  it('does not log successful health checks but logs failing ones and other routes', async () => {
    const lines: string[] = [];
    const probe = express();
    probe.use(requestLogger({ stream: { write: (l: string) => { lines.push(l); } } }));
    probe.get('/api/health', (_req, res) => res.json({ ok: true }));
    probe.get('/api/health/ready', (_req, res) => res.status(503).json({ ok: false }));
    probe.get('/api/projects', (_req, res) => res.json([]));
    await request(probe).get('/api/health');
    await request(probe).get('/api/health/ready');
    await request(probe).get('/api/projects');
    const log = lines.join('');
    expect(log).not.toMatch(/GET \/api\/health 200/);
    expect(log).toMatch(/GET \/api\/health\/ready 503/);
    expect(log).toMatch(/GET \/api\/projects 200/);
  });

  it('redactUrlForLog keeps paths without a query unchanged', () => {
    expect(redactUrlForLog('/api/health')).toBe('/api/health');
    expect(redactUrlForLog('/api/x?flag')).toBe('/api/x?flag=[REDACTED]');
  });
});
