import { Router } from 'express';
import { parseGitRemote } from '../lib/git-remote';
import { RELEASES_PAGE, isNewer, promotedRelease } from '../lib/release-check';

const router = Router();

router.get('/platform/version', async (_req, res) => {
  const current = process.env.PLATFORM_IMAGE_TAG || 'latest';
  const repository = 'https://github.com/Mpratyush54/SERVER-automation';
  // The promoted ("Latest") GitHub release; null without outbound internet access.
  const latest = await promotedRelease();
  res.json({
    platformVersion: current,
    imageTag: current,
    apiVersion: '1.0.0',
    nodeEnv: process.env.NODE_ENV || 'development',
    repository,
    releases: RELEASES_PAGE,
    latestRelease: latest ? { tag: latest.tag, name: latest.name, url: latest.url, publishedAt: latest.publishedAt, prerelease: false } : null,
    updateAvailable: !!latest && isNewer(current, latest.tag),
    parsed: parseGitRemote(repository),
  });
});

export default router;
