// platform_login for accounts with two-factor sign-in (mfa_required + challenge).
// Run with: npm test  (builds first, then node --test)
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PlatformClient } from '../dist/client.js';
import { registerTools } from '../dist/tools/index.js';

// Built at runtime so secret scanners skip them.
const FAKE_JWT = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJzdWIiOiJ1c2VyLTEifQ', 'c2Vzc2lvbi1zaWc'].join('.');
const CHALLENGE = ['eyJ' + 'hbGciOiJIUzI1NiJ9', 'eyJ0eXAiOiJtZmEifQ', 'Y2hhbGxlbmdlLXNpZw'].join('.');

function readBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (c) => { data += c; });
    req.on('end', () => resolve(data ? JSON.parse(data) : {}));
  });
}

/** Fake API: login answers with `loginAnswer`; the challenge accepts code 123456 only. */
function startApi(loginAnswer) {
  const seen = [];
  return new Promise((resolve) => {
    const server = http.createServer(async (req, res) => {
      const body = await readBody(req);
      seen.push({ url: req.url, body, auth: req.headers.authorization });
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/auth/login') {
        res.end(JSON.stringify(loginAnswer));
      } else if (req.url === '/api/auth/mfa/challenge') {
        if (body.challengeToken === CHALLENGE && body.code === '123456') {
          res.end(JSON.stringify({ token: FAKE_JWT, user: { id: 'u1', email: 'a@example.com' } }));
        } else {
          res.statusCode = 401;
          res.end(JSON.stringify({ error: 'invalid_code', message: 'Invalid or already used code.' }));
        }
      } else if (req.url === '/api/users/me') {
        res.end(JSON.stringify({ id: 'u1' }));
      } else {
        res.statusCode = 404;
        res.end(JSON.stringify({ error: 'not found' }));
      }
    });
    server.listen(0, '127.0.0.1', () => resolve({ server, seen, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

const MFA_REQUIRED = { mfa_required: true, status: 'mfa_required', challengeToken: CHALLENGE, expiresIn: 300, methods: ['totp', 'recovery_code'] };

function loginTool(client) {
  return registerTools(client).find((t) => t.name === 'platform_login');
}

test('platform_login offers an optional code argument', () => {
  const tool = loginTool(new PlatformClient({ baseUrl: 'http://127.0.0.1:1' }));
  assert.ok(tool.inputSchema.properties.code, 'code argument missing');
  assert.deepEqual(tool.inputSchema.required, ['email', 'password']);
});

test('an MFA account signs in with the code (password, then the challenge)', async () => {
  const { server, seen, baseUrl } = await startApi(MFA_REQUIRED);
  try {
    const client = new PlatformClient({ baseUrl });
    const result = await loginTool(client).handler({ email: 'a@example.com', password: 'pw-123456', code: ' 123456 ' });
    assert.equal(result.isError, undefined, result.content[0].text);
    const text = result.content[0].text;
    assert.ok(!text.includes(FAKE_JWT), 'JWT leaked into tool result');
    assert.ok(!text.includes(CHALLENGE), 'challenge token leaked into tool result');
    assert.equal(JSON.parse(text).ok, true);
    const challenge = seen.find((r) => r.url === '/api/auth/mfa/challenge');
    assert.deepEqual(challenge.body, { challengeToken: CHALLENGE, code: '123456' });
    assert.equal(client.hasHumanJwt(), true);
    await client.whoami();
    assert.equal(seen.at(-1).auth, `Bearer ${FAKE_JWT}`);
  } finally {
    server.close();
  }
});

test('without a code an MFA account gets a clear error and no session', async () => {
  const { server, seen, baseUrl } = await startApi(MFA_REQUIRED);
  try {
    const client = new PlatformClient({ baseUrl });
    const result = await loginTool(client).handler({ email: 'a@example.com', password: 'pw-123456' });
    assert.equal(result.isError, true);
    const text = result.content[0].text;
    assert.match(text, /two-factor sign-in/);
    assert.match(text, /code/);
    assert.ok(!text.includes(CHALLENGE), 'challenge token leaked into the error');
    assert.equal(client.hasHumanJwt(), false);
    assert.equal(seen.some((r) => r.url === '/api/auth/mfa/challenge'), false);
  } finally {
    server.close();
  }
});

test('a wrong code is explained and keeps no session', async () => {
  const { server, baseUrl } = await startApi(MFA_REQUIRED);
  try {
    const client = new PlatformClient({ baseUrl });
    const result = await loginTool(client).handler({ email: 'a@example.com', password: 'pw-123456', code: '000000' });
    assert.equal(result.isError, true);
    assert.match(result.content[0].text, /not valid/);
    assert.equal(client.hasHumanJwt(), false);
  } finally {
    server.close();
  }
});

test('an account that must first set up two-factor gets a clear error and no session', async () => {
  const { server, baseUrl } = await startApi({ token: FAKE_JWT, user: { id: 'u1' }, mfaEnrollmentRequired: true });
  try {
    const client = new PlatformClient({ baseUrl });
    const result = await loginTool(client).handler({ email: 'a@example.com', password: 'pw-123456' });
    assert.equal(result.isError, true);
    const text = result.content[0].text;
    assert.match(text, /Set up an authenticator app/);
    assert.ok(!text.includes(FAKE_JWT), 'JWT leaked into the error');
    assert.equal(client.hasHumanJwt(), false);
  } finally {
    server.close();
  }
});

test('accounts without MFA still sign in with email and password only', async () => {
  const { server, seen, baseUrl } = await startApi({ token: FAKE_JWT, user: { id: 'u1' } });
  try {
    const client = new PlatformClient({ baseUrl });
    const result = await loginTool(client).handler({ email: 'a@example.com', password: 'pw-123456' });
    assert.equal(result.isError, undefined);
    assert.equal(client.hasHumanJwt(), true);
    assert.equal(seen.some((r) => r.url === '/api/auth/mfa/challenge'), false);
  } finally {
    server.close();
  }
});
