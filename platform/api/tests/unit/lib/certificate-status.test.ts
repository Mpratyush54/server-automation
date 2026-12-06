/**
 * Certificate status per host: Ready, or pending/failed with cert-manager's and the ACME
 * challenge's reason.
 */
jest.mock('@kubernetes/client-node', () => ({ KubeConfig: class {}, CustomObjectsApi: class {} }));
jest.mock('../../../src/config/database', () => ({ getDb: jest.fn() }));

import { certificateRows } from '../../../src/lib/certificate-status';

const cert = (name: string, hosts: string[], ready: { status: string; reason?: string; message?: string }, notAfter?: string) => ({
  metadata: { name },
  spec: { dnsNames: hosts, secretName: `${name}-tls` },
  status: { conditions: [{ type: 'Ready', ...ready }], ...(notAfter ? { notAfter } : {}) },
});

it('reports a Ready certificate with its expiry', () => {
  const rows = certificateRows(['app.shop.dev'], [cert('web-tls', ['app.shop.dev'], { status: 'True', reason: 'Ready' }, '2027-03-01T00:00:00Z')], []);
  expect(rows).toEqual([expect.objectContaining({ host: 'app.shop.dev', state: 'ready', certificate: 'web-tls', notAfter: '2027-03-01T00:00:00Z' })]);
});

it('explains a pending certificate with the newest challenge reason', () => {
  const rows = certificateRows(['App.shop.dev'], [cert('web-tls', ['app.shop.dev'], { status: 'False', reason: 'DoesNotExist', message: 'Issuing certificate as Secret does not exist' })], [
    { metadata: { creationTimestamp: '2026-12-01T10:00:00Z' }, spec: { dnsName: 'app.shop.dev', type: 'HTTP-01' }, status: { state: 'pending', reason: 'old' } },
    { metadata: { creationTimestamp: '2026-12-01T11:00:00Z' }, spec: { dnsName: 'app.shop.dev', type: 'HTTP-01' }, status: { state: 'pending', reason: "Waiting for HTTP-01 challenge propagation: no such host" } },
    { metadata: { creationTimestamp: '2026-12-01T12:00:00Z' }, spec: { dnsName: 'other.shop.dev', type: 'HTTP-01' }, status: { state: 'pending', reason: 'other' } },
  ]);
  expect(rows).toEqual([{
    host: 'app.shop.dev', state: 'pending', certificate: 'web-tls', reason: 'DoesNotExist', message: 'Issuing certificate as Secret does not exist',
    challenge: { type: 'HTTP-01', state: 'pending', reason: 'Waiting for HTTP-01 challenge propagation: no such host' },
  }]);
});

it('marks invalid challenges as failed and hosts without a certificate as none', () => {
  const rows = certificateRows(['app.shop.dev', 'new.shop.dev'], [cert('web-tls', ['app.shop.dev', 'www.shop.dev'], { status: 'False', reason: 'Failed' })], [
    { spec: { dnsName: 'app.shop.dev', type: 'HTTP-01' }, status: { state: 'invalid', reason: 'Connection refused' } },
  ]);
  expect(rows.map((r) => [r.host, r.state])).toEqual([['app.shop.dev', 'failed'], ['new.shop.dev', 'none'], ['www.shop.dev', 'failed']]);
  expect(rows[1].message).toContain('No certificate yet');
});
