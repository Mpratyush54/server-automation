import { EnvironmentDeployFolder1799000000630 } from '../../../src/migrations/1799000000630-EnvironmentDeployFolder';

const runner = () => {
  const queries: string[] = [];
  return { queries, q: { query: jest.fn(async (sql: string) => { queries.push(sql); return []; }) } as any };
};

it('adds and drops environments.deploy_folder idempotently, matching the entity column', async () => {
  const up = runner();
  await new EnvironmentDeployFolder1799000000630().up(up.q);
  expect(up.queries).toEqual(['ALTER TABLE "environments" ADD COLUMN IF NOT EXISTS "deploy_folder" character varying(255)']);
  const down = runner();
  await new EnvironmentDeployFolder1799000000630().down(down.q);
  expect(down.queries).toEqual(['ALTER TABLE "environments" DROP COLUMN IF EXISTS "deploy_folder"']);

  const { getMetadataArgsStorage } = await import('typeorm');
  const { Environment } = await import('../../../src/entities/Environment');
  const column = getMetadataArgsStorage().columns.find((c) => c.target === Environment && c.propertyName === 'deployFolder');
  expect(column?.options).toEqual(expect.objectContaining({ type: 'varchar', length: 255, nullable: true, name: 'deploy_folder' }));
});
