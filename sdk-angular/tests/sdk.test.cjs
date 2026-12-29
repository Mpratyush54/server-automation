// Regression tests for the Angular SDK (run after `npm run build`: `npm test`).
require('@angular/compiler'); // JIT for partially compiled Angular packages under Node
const test = require('node:test');
const assert = require('node:assert/strict');
const { of } = require('rxjs');
const { HttpRequest, HttpResponse } = require('@angular/common/http');
const {
  PlatformHttpInterceptor,
  PlatformErrorHandler,
  redactSensitive,
} = require('../dist');

const config = {
  apiBase: 'https://platform.example.test',
  token: 'sdk_live_testtoken123',
  projectId: 'proj-1',
};

function fakeBackend() {
  const requests = [];
  return {
    requests,
    // Also quacks like HttpClient so a regression back to HttpClient is observable.
    post(url, body) {
      requests.push({ method: 'POST', url, body, headers: { get: () => null } });
      return of({});
    },
    handle(req) {
      requests.push(req);
      return of(new HttpResponse({ status: 200, body: {} }));
    },
  };
}

function fakeNext() {
  const requests = [];
  return {
    requests,
    handle(req) {
      requests.push(req);
      return of(new HttpResponse({ status: 200, body: {} }));
    },
  };
}

test('interceptor batches metrics as {projectId, metrics:[...]} via HttpBackend with Bearer SDK token', () => {
  const backend = fakeBackend();
  const interceptor = new PlatformHttpInterceptor(config, backend);
  const next = fakeNext();

  interceptor.intercept(new HttpRequest('GET', 'https://app.example.test/api/things/42?page=1'), next).subscribe();
  assert.equal(next.requests.length, 1);
  assert.equal(backend.requests.length, 0, 'metrics wait for the batch');
  interceptor.flush();

  assert.equal(backend.requests.length, 1, 'one batch, sent on HttpBackend (not through interceptors)');
  const metric = backend.requests[0];
  assert.equal(metric.method, 'POST');
  assert.equal(metric.url, 'https://platform.example.test/api/sdk/api-metrics');
  assert.equal(metric.headers.get('Authorization'), 'Bearer sdk_live_testtoken123');
  assert.equal(metric.body.projectId, 'proj-1');
  assert.equal(metric.body.metrics.length, 1);
  assert.equal(metric.body.metrics[0].route, '/api/things/:id');
  assert.equal(metric.body.metrics[0].statusCode, 200);
  interceptor.ngOnDestroy();
});

test('interceptor reports the real response status, including errors', () => {
  const { throwError } = require('rxjs');
  const { HttpErrorResponse } = require('@angular/common/http');
  const backend = fakeBackend();
  const interceptor = new PlatformHttpInterceptor(config, backend);
  const created = { handle: () => of(new HttpResponse({ status: 201, body: {} })) };
  const failed = { handle: () => throwError(() => new HttpErrorResponse({ status: 503 })) };

  interceptor.intercept(new HttpRequest('POST', '/api/things', {}), created).subscribe();
  interceptor.intercept(new HttpRequest('GET', '/api/down'), failed).subscribe({ error: () => {} });
  interceptor.flush();

  const statuses = backend.requests[0].body.metrics.map((m) => m.statusCode);
  assert.deepEqual(statuses, [201, 503]);
  interceptor.ngOnDestroy();
});

test('interceptor flushes once 20 metrics are queued', () => {
  const backend = fakeBackend();
  const interceptor = new PlatformHttpInterceptor(config, backend);
  for (let i = 0; i < 20; i++) interceptor.intercept(new HttpRequest('GET', `/api/items/${i}`), fakeNext()).subscribe();
  assert.equal(backend.requests.length, 1);
  assert.equal(backend.requests[0].body.metrics.length, 20);
  interceptor.ngOnDestroy();
});

test('interceptor does not meter the SDK own Platform API calls (no request storm)', () => {
  const backend = fakeBackend();
  const interceptor = new PlatformHttpInterceptor(config, backend);
  const next = fakeNext();

  interceptor
    .intercept(new HttpRequest('POST', 'https://platform.example.test/api/sdk/api-metrics', {}), next)
    .subscribe();

  assert.equal(next.requests.length, 1);
  assert.equal(backend.requests.length, 0);
});

test('error handler posts bug report with Bearer SDK token and redacts secrets', () => {
  const backend = fakeBackend();
  const injector = { get: () => backend };
  const handler = new PlatformErrorHandler(config, injector);
  const origError = console.error;
  console.error = () => {};
  try {
    handler.handleError(new Error('failed with Authorization: Bearer eyJabc.def.ghi'));
  } finally {
    console.error = origError;
  }

  assert.equal(backend.requests.length, 2, 'one error event and one bug report');
  const crash = backend.requests.find((r) => r.url === 'https://platform.example.test/api/sdk/errors');
  assert.ok(crash, 'crash goes to error tracking');
  assert.equal(crash.headers.get('Authorization'), 'Bearer sdk_live_testtoken123');
  assert.equal(crash.body.type, 'Error');
  assert.equal(crash.body.environment, 'production');
  assert.equal(crash.body.release, 'unknown');
  assert.deepEqual(crash.body.frames, []);
  assert.ok(typeof crash.body.stack === 'string' && crash.body.stack.length > 0);
  assert.ok(!crash.body.message.includes('eyJabc.def.ghi'), crash.body.message);
  assert.ok(!crash.body.stack.includes('eyJabc.def.ghi'));
  const req = backend.requests.find((r) => r.url === 'https://platform.example.test/api/sdk/bug-report');
  assert.ok(req);
  assert.equal(req.headers.get('Authorization'), 'Bearer sdk_live_testtoken123');
  assert.ok(!req.body.description.includes('eyJabc.def.ghi'), req.body.description);
});

test('redactSensitive strips bearer tokens, SDK tokens, cookies and password fields', () => {
  const out = redactSensitive(
    'ok Authorization: Bearer abc.def token=sdk_live_xyz {"password":"hunter2"} cookie: sid=123',
  );
  for (const secret of ['abc.def', 'sdk_live_xyz', 'sid=123', 'hunter2']) {
    assert.ok(!out.includes(secret), `${secret} leaked in: ${out}`);
  }
  assert.ok(out.startsWith('ok '));
});
