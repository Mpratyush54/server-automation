const mockDeployRepo={findOne:jest.fn(),save:jest.fn(),update:jest.fn()};
const mockProjectRepo={findOne:jest.fn(async()=>({id:'p',name:'app'}))};
const mockEnvRepo={findOne:jest.fn(async()=>({id:'env',namespace:'ns',name:'production'}))};
jest.mock('../../../src/config/database',()=>({getDb:async()=>({getRepository:(e:any)=>e.name==='Deployment'?mockDeployRepo:e.name==='Project'?mockProjectRepo:mockEnvRepo})}));
jest.mock('../../../src/lib/operations',()=>({defineOperation:(def:any)=>def}));
jest.mock('../../../src/lib/k8s',()=>({}));
jest.mock('../../../src/lib/release-workloads',()=>({injectRelease:jest.fn()}));
jest.mock('../../../src/lib/namespace-backfill',()=>({}));
jest.mock('../../../src/lib/namespace-baseline',()=>({}));
jest.mock('@kubernetes/client-node',()=>({}));
import { deployOperation } from '../../../src/lib/deploy-op';
import { injectRelease } from '../../../src/lib/release-workloads';
const context=()=>({state:{deploymentId:'rollback'},operationId:'op',emit:jest.fn()} as any);
beforeEach(()=>{jest.clearAllMocks();mockDeployRepo.findOne.mockResolvedValue({id:'rollback',projectId:'p',environmentId:'env',version:'v1',imageTag:'v1',commitSha:'111',status:'deploying',metadata:{rollbackFrom:'current'}});});
it('marks the original rolled back only after successful restored rollout and emits a fresh marker',async()=>{
 const ctx=context();await deployOperation.steps.find(s=>s.name==='finalize')!.run(ctx);
 expect(injectRelease).toHaveBeenCalledWith('ns','p','111');
 expect(mockDeployRepo.update).toHaveBeenCalledWith('current',expect.objectContaining({status:'rolled_back'}));
 expect(ctx.emit).toHaveBeenCalledWith('deploy.marker',{deploymentId:'rollback'});
});
it('never claims restoration or emits a marker if the injected rollout fails',async()=>{
 (injectRelease as jest.Mock).mockRejectedValueOnce(new Error('rollout timeout'));
 const ctx=context();await expect(deployOperation.steps.find(s=>s.name==='finalize')!.run(ctx)).rejects.toThrow('rollout timeout');
 expect(mockDeployRepo.update).not.toHaveBeenCalled();expect(mockDeployRepo.save).not.toHaveBeenCalled();expect(ctx.emit).not.toHaveBeenCalled();
});
it('preserves the durable three-step layout for pre-upgrade resumable deployments',()=>{
 expect(deployOperation.steps.map(s=>s.name)).toEqual(['apply','wait-healthy','finalize']);
});
it('does not re-inject release metadata into source-built workloads (set at apply time)',async()=>{
 const ctx={state:{deploymentId:'rollback',source:true},operationId:'op',emit:jest.fn()} as any;
 await deployOperation.steps.find(s=>s.name==='finalize')!.run(ctx);
 expect(injectRelease).not.toHaveBeenCalled();
 expect(ctx.emit).toHaveBeenCalledWith('deploy.marker',{deploymentId:'rollback'});
});
it('stores the commit Argo CD resolved for a branch deploy, so a rollback can pin it', async () => {
 const resolved='0123456789abcdef0123456789abcdef01234567';
 mockDeployRepo.findOne.mockResolvedValue({id:'dep',projectId:'p',environmentId:'env',version:'1.0.0',imageTag:'latest',commitSha:'unknown',status:'deploying',metadata:{argo:{revision:resolved}}});
 await deployOperation.steps.find(s=>s.name==='finalize')!.run({state:{deploymentId:'dep'},operationId:'op',emit:jest.fn()} as any);
 expect(mockDeployRepo.save).toHaveBeenCalledWith(expect.objectContaining({commitSha:resolved,status:'deployed'}));
});
it('keeps a pinned commit and ignores a revision that is not a full SHA', async () => {
 const { resolvedCommit } = await import('../../../src/lib/deploy-op');
 expect(resolvedCommit({commitSha:'abc1234',metadata:{argo:{revision:'f'.repeat(40)}}})).toBeNull();
 expect(resolvedCommit({commitSha:'unknown',metadata:{argo:{revision:'main'}}})).toBeNull();
 expect(resolvedCommit({commitSha:'unknown',metadata:{}})).toBeNull();
 expect(resolvedCommit({commitSha:'unknown',metadata:{argo:{revision:'F'.repeat(40)}}})).toBe('f'.repeat(40));
});
it('marks older successful deployments of the environment superseded', async () => {
 const find=jest.fn(async()=>[{id:'old',status:'deployed',createdAt:new Date(1),deployedAt:new Date(2)},{id:'rollback',status:'deployed',createdAt:new Date(3),deployedAt:new Date(4)}]);
 (mockDeployRepo as any).find=find;
 try {
  await deployOperation.steps.find(s=>s.name==='finalize')!.run(context());
  expect(find).toHaveBeenCalledWith({where:{environmentId:'env',status:'deployed'}});
  expect(mockDeployRepo.update).toHaveBeenCalledWith('old',{status:'superseded'});
  expect(mockDeployRepo.update).not.toHaveBeenCalledWith('rollback',expect.anything());
 } finally { delete (mockDeployRepo as any).find; }
});
