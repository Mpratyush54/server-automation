// Regression tests for the React SDK (run via `npm test`, which builds first).
const test = require('node:test');
const assert = require('node:assert/strict');
const axios = require('axios');
const { attachMetrics, createTelemetryClient } = require('../dist/telemetry');
const { normalizeApiRoute, ApiMetricsBatcher } = require('../dist/api-metrics');
const { redactSensitive, maskSensitiveInputs } = require('../dist');

const config = {
  apiBase: 'https://platform.example.test',
  token: 'sdk_live_testtoken123',
  projectId: 'proj-1',
};

function recordingAdapter(calls) {
  return async (cfg) => {
    calls.push(cfg);
    return { data: {}, status: 200, statusText: 'OK', headers: {}, config: cfg, request: {} };
  };
}

const flush = () => new Promise((resolve) => setTimeout(resolve, 20));

test('metrics are sent once, on the telemetry client, as {projectId, metrics:[...]} (no loop)', async () => {
  const apiCalls = [];
  const telemetryCalls = [];
  const api = axios.create({ baseURL: config.apiBase, adapter: recordingAdapter(apiCalls) });
  const telemetry = createTelemetryClient(config);
  telemetry.defaults.adapter = recordingAdapter(telemetryCalls);

  const detach = attachMetrics(api, telemetry, config, { win: null });
  await api.get('/api/things/42?token=abc');
  await flush();
  assert.equal(telemetryCalls.length, 0, 'metrics are batched, not sent per request');
  detach();
  await flush();

  assert.equal(apiCalls.length, 1, 'metric must not be posted through the metered instance');
  assert.equal(telemetryCalls.length, 1);
  const metric = telemetryCalls[0];
  assert.equal(metric.url, '/api/sdk/api-metrics');
  assert.equal(metric.headers.Authorization, 'Bearer sdk_live_testtoken123');
  const body = JSON.parse(metric.data);
  assert.equal(body.projectId, 'proj-1');
  assert.ok(Array.isArray(body.metrics));
  assert.equal(body.metrics.length, 1);
  assert.equal(body.metrics[0].route, '/api/things/:id');
  assert.equal(body.metrics[0].method, 'GET');
  assert.equal(body.metrics[0].statusCode, 200);
  assert.equal(body.metrics[0].environment, 'production');
});

test('metrics flush in one batch once maxBatch is reached', async () => {
  const telemetryCalls = [];
  const api = axios.create({ baseURL: config.apiBase, adapter: recordingAdapter([]) });
  const telemetry = createTelemetryClient(config);
  telemetry.defaults.adapter = recordingAdapter(telemetryCalls);

  const detach = attachMetrics(api, telemetry, config, { win: null, maxBatch: 3 });
  await api.get('/a');
  await api.get('/b');
  await api.post('/c', {});
  await flush();
  assert.equal(telemetryCalls.length, 1);
  assert.equal(JSON.parse(telemetryCalls[0].data).metrics.length, 3);
  detach();
});

test('metrics flush on a timer', async () => {
  const telemetryCalls = [];
  const api = axios.create({ baseURL: config.apiBase, adapter: recordingAdapter([]) });
  const telemetry = createTelemetryClient(config);
  telemetry.defaults.adapter = recordingAdapter(telemetryCalls);

  const detach = attachMetrics(api, telemetry, config, { win: null, flushMs: 5 });
  await api.get('/a');
  await flush();
  assert.equal(telemetryCalls.length, 1);
  detach();
});

test('pagehide flushes queued metrics with a keepalive fetch carrying the token', async () => {
  const listeners = {};
  const win = { addEventListener: (n, fn) => { listeners[n] = fn; }, removeEventListener: (n) => { delete listeners[n]; } };
  const fetched = [];
  const origFetch = globalThis.fetch;
  globalThis.fetch = (url, init) => { fetched.push({ url, init }); return Promise.resolve({ status: 201 }); };
  try {
    const api = axios.create({ baseURL: config.apiBase, adapter: recordingAdapter([]) });
    const telemetry = createTelemetryClient(config);
    telemetry.defaults.adapter = recordingAdapter([]);
    const detach = attachMetrics(api, telemetry, config, { win });
    await api.get('/users/7');
    listeners.pagehide();
    assert.equal(fetched.length, 1);
    assert.equal(fetched[0].url, 'https://platform.example.test/api/sdk/api-metrics');
    assert.equal(fetched[0].init.keepalive, true);
    assert.equal(fetched[0].init.headers.Authorization, 'Bearer sdk_live_testtoken123');
    assert.equal(JSON.parse(fetched[0].init.body).metrics[0].route, '/users/:id');
    detach();
    assert.equal(listeners.pagehide, undefined);
  } finally {
    globalThis.fetch = origFetch;
  }
});

test('error responses are metered with their real status', async () => {
  const telemetryCalls = [];
  const api = axios.create({
    baseURL: config.apiBase,
    adapter: async (cfg) => {
      const err = new Error('nope');
      err.config = cfg;
      err.response = { status: 404, config: cfg };
      throw err;
    },
  });
  const telemetry = createTelemetryClient(config);
  telemetry.defaults.adapter = recordingAdapter(telemetryCalls);
  const detach = attachMetrics(api, telemetry, config, { win: null });
  await api.get('/missing').catch(() => {});
  detach();
  await flush();
  assert.equal(JSON.parse(telemetryCalls[0].data).metrics[0].statusCode, 404);
});

test('normalizeApiRoute drops origin and query and replaces whole id segments only', () => {
  assert.equal(normalizeApiRoute('https://api.example.com/users/42/orders?x=1#top'), '/users/:id/orders');
  assert.equal(normalizeApiRoute('//cdn.example.com/a/b'), '/a/b');
  assert.equal(normalizeApiRoute('/auth/2fa'), '/auth/2fa');
  assert.equal(normalizeApiRoute('/v2/items'), '/v2/items');
  assert.equal(normalizeApiRoute('/p/123e4567-e89b-12d3-a456-426614174000'), '/p/:id');
  assert.equal(normalizeApiRoute('/o/507f1f77bcf86cd799439011'), '/o/:id');
  assert.equal(normalizeApiRoute('things'), '/things');
  assert.equal(normalizeApiRoute(''), '/');
});

test('ApiMetricsBatcher never throws when send fails', () => {
  const b = new ApiMetricsBatcher({ projectId: 'p', win: null, maxBatch: 1, send: () => { throw new Error('x'); } });
  b.add({ route: '/', method: 'GET', statusCode: 200, durationMs: 1, environment: 'production', timestamp: '' });
  assert.equal(b.pending, 0);
});

test('calls to /api/sdk/* through the provider client are not metered', async () => {
  const telemetryCalls = [];
  const api = axios.create({ baseURL: config.apiBase, adapter: recordingAdapter([]) });
  const telemetry = createTelemetryClient(config);
  telemetry.defaults.adapter = recordingAdapter(telemetryCalls);

  const detach = attachMetrics(api, telemetry, config, { win: null });
  await api.post('/api/sdk/logs', { logs: [] });
  detach();
  await flush();
  assert.equal(telemetryCalls.length, 0);
});

test('detach removes interceptors (no duplicate metrics after re-render)', async () => {
  const telemetryCalls = [];
  const api = axios.create({ baseURL: config.apiBase, adapter: recordingAdapter([]) });
  const telemetry = createTelemetryClient(config);
  telemetry.defaults.adapter = recordingAdapter(telemetryCalls);

  attachMetrics(api, telemetry, config, { win: null })();
  const detach = attachMetrics(api, telemetry, config, { win: null });
  await api.get('/x');
  detach();
  await flush();
  assert.equal(telemetryCalls.length, 1);
  assert.equal(JSON.parse(telemetryCalls[0].data).metrics.length, 1);
});

test('redactSensitive strips bearer tokens, SDK tokens, JWTs, cookies and password fields', () => {
  const out = redactSensitive(
    'ok Authorization: Bearer abc.def sdk_test_xyz eyJa.eyJb.sig {"password":"hunter2"} cookie: sid=123',
  );
  for (const secret of ['abc.def', 'sdk_test_xyz', 'eyJa.eyJb.sig', 'hunter2', 'sid=123']) {
    assert.ok(!out.includes(secret), `${secret} leaked in: ${out}`);
  }
  assert.ok(out.startsWith('ok '));
});

test('maskSensitiveInputs blanks password fields before a screenshot', () => {
  const pw = { value: 'hunter2', attrs: {}, setAttribute(k, v) { this.attrs[k] = v; } };
  let selector = '';
  const doc = {
    querySelectorAll(sel) {
      selector = sel;
      return [pw];
    },
  };
  assert.equal(maskSensitiveInputs(doc), 1);
  assert.ok(selector.includes('input[type="password"]'));
  assert.equal(pw.value, '');
  assert.equal(pw.attrs.value, '');
});

test('crashErrorEvent builds a redacted error event the API accepts', () => {
  const { crashErrorEvent } = require('../dist/crash-event');
  const err = new TypeError('boom with Bearer abc.def');
  const ev = crashErrorEvent(err, { environment: 'staging', release: '1.2.3', redact: redactSensitive });
  assert.equal(ev.type, 'TypeError');
  assert.equal(ev.environment, 'staging');
  assert.equal(ev.release, '1.2.3');
  assert.deepEqual(ev.frames, []);
  assert.ok(ev.stack.includes('TypeError'));
  assert.ok(!ev.message.includes('abc.def'));
  assert.match(ev.eventId, /^[0-9a-f-]{36}$/);
  const bare = crashErrorEvent('plain', { redact: (t) => t });
  assert.equal(bare.message, 'plain');
  assert.equal(bare.release, 'unknown');
  assert.equal(bare.environment, 'production');
});
