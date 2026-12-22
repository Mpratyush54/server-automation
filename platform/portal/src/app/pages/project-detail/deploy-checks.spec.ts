import { deployCheckErrors, deployFolderError, deploymentFailure, deploymentSourceLabel, historyRows } from './deploy-checks';
import { deploymentNeverRan } from './project-sections';

describe('deploy checks', () => {
  it('accepts relative folders and refuses paths outside the repository', () => {
    expect(deployFolderError('k8s-preview')).toBeNull();
    expect(deployFolderError('')).toBeNull();
    expect(deployFolderError('deploy/preview')).toBeNull();
    expect(deployFolderError('/k8s')).toContain('relative');
    expect(deployFolderError('../x')).toContain('no ..');
    expect(deployFolderError('a\\b')).toContain('forward slashes');
  });

  it('lists the folder error and the host owners from the validation call', () => {
    expect(deployCheckErrors({ folderError: 'bad', conflicts: [{ message: 'Host a is already used by the production environment of this project.' }] }))
      .toEqual(['Deploy folder: bad', 'Host a is already used by the production environment of this project.']);
    expect(deployCheckErrors(null)).toEqual([]);
  });

  it('shows Argo CD reasons separately from the summary', () => {
    expect(deploymentFailure({ status: 'failed', metadata: { failureSummary: 'ArgoCD sync failed', failureReasons: ['Argo CD: x', 'Pod y'], error: 'ArgoCD sync failed: Argo CD: x; Pod y' } }))
      .toEqual({ summary: 'ArgoCD sync failed', reasons: ['Argo CD: x', 'Pod y'] });
    expect(deploymentFailure({ status: 'failed', metadata: { error: 'boom' } })).toEqual({ summary: 'boom', reasons: [] });
    expect(deploymentFailure({ status: 'deployed', metadata: { error: 'old' } })).toBeNull();
  });

  it('marks history rows recorded from Argo CD syncs', () => {
    expect(deploymentSourceLabel({ metadata: { source: 'argocd-sync', automated: true } })).toBe('Argo CD auto-sync');
    expect(deploymentSourceLabel({ metadata: { source: 'argocd-sync' } })).toBe('Argo CD sync');
    expect(deploymentSourceLabel({ metadata: {} })).toBeNull();
  });

  it('labels deploys from CI and assistants', () => {
    expect(deploymentSourceLabel({ metadata: { trigger: 'ci' } })).toBe('Deployed by CI');
    expect(deploymentSourceLabel({ metadata: { trigger: 'ci', triggeredVia: 'github-actions' } })).toBe('Deployed by CI (github-actions)');
    expect(deploymentSourceLabel({ metadata: { source: 'argocd-sync', automated: true, trigger: 'ci', images: ['r/app:2'] } })).toBe('Deployed by CI');
    expect(deploymentSourceLabel({ metadata: { trigger: 'assistant', triggeredVia: 'Claude' } })).toBe('Deployed by assistant (Claude)');
    expect(deploymentSourceLabel({ metadata: {} })).toBeNull();
  });

  it('hides skipped pushes from the history unless asked', () => {
    const rows = [
      { id: 'a', status: 'deployed', environmentId: 'e', deployedAt: '2026-12-01' },
      { id: 'b', status: 'terminated', metadata: { neverRan: true, skipped: true } },
      { id: 'c', status: 'pending', environmentId: null, metadata: null },
    ];
    expect(historyRows(rows, false, deploymentNeverRan).map((d) => d.id)).toEqual(['a']);
    expect(historyRows(rows, true, deploymentNeverRan).map((d) => d.id)).toEqual(['a', 'b', 'c']);
  });
});
