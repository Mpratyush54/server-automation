jest.mock('../../../src/config/database', () => ({ getDb: async () => ({ getRepository: () => ({}) }) }));

import { deployerIds, listedDeployments } from '../../../src/lib/project-list';
import { DeploymentStatus } from '../../../src/entities/Deployment';

const dep = (over: Record<string, unknown>) => ({
  id: 'd', status: DeploymentStatus.DEPLOYED, environmentId: 'e1', metadata: {}, deployedAt: new Date(), deployedById: null, ...over,
}) as any;

describe('GET /projects deployments', () => {
  const skipped = dep({ id: 'skip', status: DeploymentStatus.TERMINATED, deployedAt: null, metadata: { neverRan: true }, deployedById: 'u3' });
  const leftover = dep({ id: 'old', status: DeploymentStatus.PENDING, environmentId: null, metadata: null, deployedAt: null });
  const byAna = dep({ id: 'ana', deployedById: 'u1' });
  const byGone = dep({ id: 'gone', deployedById: 'u2' });
  const byCi = dep({ id: 'ci', metadata: { trigger: 'ci' } });

  it('leaves out rows that never ran', () => {
    const listed = listedDeployments([skipped, leftover, byAna], new Map([['u1', 'Ana']]));
    expect(listed.map((d) => d.id)).toEqual(['ana']);
  });

  it('adds the deployer display name and nothing else about the user', () => {
    const listed = listedDeployments([byAna, byGone, byCi], new Map([['u1', 'Ana']]));
    expect(listed[0].deployedBy).toEqual({ id: 'u1', name: 'Ana' });
    expect(listed[1].deployedBy).toBeNull(); // user no longer exists
    expect(listed[2].deployedBy).toBeNull(); // CI: no person
    expect(JSON.stringify(listed)).not.toContain('@');
  });

  it('looks up only the deployers of listed rows', () => {
    expect(deployerIds([{ deployments: [skipped, byAna, byGone, byAna] }, { deployments: null }])).toEqual(['u1', 'u2']);
  });
});
