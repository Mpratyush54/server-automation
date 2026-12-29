import { Router, Request, Response } from 'express';
import { contract } from '../lib/contract';
import type { DnsChecklistDto } from '../contracts';
import { UserRole } from '../entities/User';
import { expressAuthenticate, expressRequireRole } from '../middleware/auth';
import { Checklist, buildChecklist } from '../lib/dns-requirements';
import { registerBuiltinDnsRequirementProviders } from '../lib/dns-requirement-providers';
import { getCoordinationRedis } from '../lib/coord-redis';

/**
 * "Records to add" (lib/dns-requirements.ts): every DNS record this install needs, checked live.
 *  - GET  /dns/records        the last check (runs one when there is none yet)
 *  - POST /dns/records/check  check again now
 * The last result is kept in the coordination Redis (shared by every API replica) for a day,
 * or in this process when Redis is not configured. Nothing is written to any DNS provider.
 */
const router = Router();
const access = [expressAuthenticate, expressRequireRole([UserRole.DEVOPS])];

const KEY = 'cairn:dns-records:last';
const TTL_SECONDS = 24 * 60 * 60;
let localLast: Checklist | null = null;

async function readLast(): Promise<Checklist | null> {
  const redis = getCoordinationRedis();
  if (redis) {
    try {
      const raw = await redis.get(KEY);
      return raw ? JSON.parse(raw) : null;
    } catch { /* fall back to this process */ }
  }
  return localLast;
}

async function storeLast(list: Checklist): Promise<void> {
  localLast = list;
  const redis = getCoordinationRedis();
  if (redis) await redis.set(KEY, JSON.stringify(list), 'EX', TTL_SECONDS).catch(() => undefined);
}

async function runCheck(): Promise<Checklist> {
  registerBuiltinDnsRequirementProviders();
  const list = await buildChecklist();
  await storeLast(list);
  return list;
}

router.get('/dns/records', ...access, async (_req: Request, res: Response) => {
  try {
    return res.json(contract<DnsChecklistDto>((await readLast()) || (await runCheck())));
  } catch {
    return res.status(500).json({ error: 'Could not check the DNS records' });
  }
});

router.post('/dns/records/check', ...access, async (_req: Request, res: Response) => {
  try {
    return res.json(contract<DnsChecklistDto>(await runCheck()));
  } catch {
    return res.status(500).json({ error: 'Could not check the DNS records' });
  }
});

export default router;
