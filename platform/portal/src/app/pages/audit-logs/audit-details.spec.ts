import { auditActionText, auditDetails } from './audit-details';

describe('audit details', () => {
  it('shows metadata as labelled values instead of JSON', () => {
    const userId = '3f2b6c1e-1a2b-4c3d-8e9f-001122334455';
    const rows = auditDetails(
      { environment: 'production', operationId: 'op-1', dbName: 'app', ok: true, durationMs: 1530, argumentKeys: ['command', 'reason'], ownerUserId: userId },
      (id) => (id === userId ? 'Alex Rao' : null),
    );
    expect(rows).toEqual([
      { label: 'Environment', value: 'production' },
      { label: 'Operation ID', value: 'op-1' },
      { label: 'Database name', value: 'app' },
      { label: 'Succeeded', value: 'Yes' },
      { label: 'Duration', value: '1.5 s' },
      { label: 'Arguments', value: 'command, reason' },
      { label: 'Owner', value: 'Alex Rao' },
    ]);
    for (const row of rows) expect(row.value).not.toMatch(/[{}"]/);
  });

  it('flattens nested objects and handles strings and empty metadata', () => {
    expect(auditDetails({ scopes: { read: true } })).toEqual([{ label: 'Scopes', value: 'Read: Yes' }]);
    expect(auditDetails('{"count":2}')).toEqual([{ label: 'Count', value: '2' }]);
    expect(auditDetails('not json')).toEqual([{ label: 'Details', value: 'not json' }]);
    expect(auditDetails(null)).toEqual([]);
    expect(auditDetails({})).toEqual([]);
  });

  it('turns action codes into words', () => {
    expect(auditActionText('agent_token.create')).toBe('Agent token create');
    expect(auditActionText('auth.mfa.step_up')).toBe('Auth MFA step up');
    expect(auditActionText('argocd.branch_repaired')).toBe('Argo CD branch repaired');
    expect(auditActionText('')).toBe('Action');
  });
});
