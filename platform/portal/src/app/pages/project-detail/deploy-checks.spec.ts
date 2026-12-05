import { deployCheckErrors, deployFolderError, deploymentFailure, deploymentSourceLabel } from './deploy-checks';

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
});
