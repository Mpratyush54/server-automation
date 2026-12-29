import { DeploymentSuperseded1799000000850 } from '../../../src/migrations/1799000000850-DeploymentSuperseded';
import { PreviewUrlScheme1799000000860 } from '../../../src/migrations/1799000000860-PreviewUrlScheme';

const runner = () => {
  const queries: string[] = [];
  return { queries, q: { query: jest.fn(async (sql: string) => { queries.push(sql); return []; }) } as any };
};

it('adds the superseded deployment status without touching rows (idempotent)', async () => {
  const { q, queries } = runner();
  await new DeploymentSuperseded1799000000850().up(q);
  expect(queries).toEqual([`ALTER TYPE "public"."deployments_status_enum" ADD VALUE IF NOT EXISTS 'superseded'`]);
});

it('adds https:// only to preview addresses stored without a scheme', async () => {
  const { q, queries } = runner();
  await new PreviewUrlScheme1799000000860().up(q);
  expect(queries).toHaveLength(1);
  expect(queries[0]).toContain(`SET "preview_url" = 'https://' || "preview_url"`);
  expect(queries[0]).toContain(`"preview_url" !~* '^https?://'`);
});
