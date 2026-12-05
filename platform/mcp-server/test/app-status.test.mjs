// Read-only app status tools (src/tools/app-status.ts). Run with: npm test
import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { PlatformClient } from '../dist/client.js';
import { registerTools } from '../dist/tools/index.js';

function startServer(handler) {
  return new Promise((resolve) => {
    const server = http.createServer(handler);
    server.listen(0, '127.0.0.1', () => resolve({ server, baseUrl: `http://127.0.0.1:${server.address().port}` }));
  });
}

const NAMES = ['platform_app_pods', 'platform_app_events', 'platform_app_logs', 'platform_app_env_status'];

test('app status tools are offered and read-only', () => {
  const tools = registerTools(new PlatformClient({ baseUrl: 'http://127.0.0.1:1' }));
  for (const name of NAMES) {
    const tool = tools.find((t) => t.name === name);
    assert.ok(tool, `${name} missing`);
    assert.match(tool.description, /^Read-only\./);
    assert.deepEqual(tool.inputSchema.required.slice(0, 2), ['projectId', 'environmentId']);
  }
});

test('app status tools call the per-environment endpoints with the agent token', async () => {
  const seen = [];
  const { server, baseUrl } = await startServer((req, res) => {
    seen.push({ method: req.method, url: req.url, auth: req.headers.authorization });
    res.setHeader('Content-Type', 'application/json');
    res.end(JSON.stringify({ ok: true, token: 'sdk_live_shouldberedacted' }));
  });
  try {
    const tools = registerTools(new PlatformClient({ baseUrl, agentToken: 'plat_agent_testtoken' }));
    const call = (name, args) => tools.find((t) => t.name === name).handler(args);
    const ids = { projectId: 'p1', environmentId: 'e1' };
    await call('platform_app_pods', ids);
    await call('platform_app_events', { ...ids, object: 'web', type: 'Warning' });
    await call('platform_app_logs', { ...ids, pod: 'web-7d9-abc', container: 'app', previous: true, tailLines: 50 });
    const result = await call('platform_app_env_status', ids);
    assert.deepEqual(seen.map((s) => s.url), [
      '/api/projects/p1/environments/e1/pods',
      '/api/projects/p1/environments/e1/events?object=web&type=Warning',
      '/api/projects/p1/environments/e1/pods/web-7d9-abc/logs?container=app&previous=true&tailLines=50',
      '/api/projects/p1/environments/e1/env-status',
    ]);
    assert.ok(seen.every((s) => s.method === 'GET' && s.auth === 'Bearer plat_agent_testtoken'));
    assert.ok(!result.content[0].text.includes('sdk_live_shouldberedacted'));
  } finally {
    server.close();
  }
});

test('app status tools refuse bad ids and Kubernetes names before any request', async () => {
  const seen = [];
  const { server, baseUrl } = await startServer((req, res) => {
    seen.push(req.url);
    res.end('{}');
  });
  try {
    const tools = registerTools(new PlatformClient({ baseUrl, agentToken: 'plat_agent_testtoken' }));
    const call = (name, args) => tools.find((t) => t.name === name).handler(args);
    for (const [name, args] of [
      ['platform_app_pods', { projectId: '..', environmentId: 'e1' }],
      ['platform_app_pods', { projectId: 'p1', environmentId: 'a/b' }],
      ['platform_app_logs', { projectId: 'p1', environmentId: 'e1', pod: '../../secrets' }],
      ['platform_app_logs', { projectId: 'p1', environmentId: 'e1', pod: 'web', container: 'Bad_Name' }],
      ['platform_app_events', { projectId: 'p1', environmentId: 'e1', object: 'UPPER' }],
    ]) {
      const result = await call(name, args);
      assert.equal(result.isError, true, `${name} ${JSON.stringify(args)} should fail`);
    }
    assert.deepEqual(seen, []);
  } finally {
    server.close();
  }
});
