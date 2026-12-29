import { parseGitRemote } from './git-remote';
import { gitlabWebhookCredentials } from './gitlab-app';

/**
 * The GitLab project webhook that sends push and merge request events to this server
 * (POST /api/webhooks/gitlab). It is registered when a project is linked to a GitLab repository,
 * and again from the project's Git settings. Registering is idempotent: a hook that already
 * points at this server is updated (events and secret), never added twice.
 */

export class GitlabHookError extends Error {
  constructor(message: string, readonly status: number, readonly code: 'gitlab_hook_not_configured' | 'gitlab_hook_failed' | 'gitlab_repository_unsupported') {
    super(message);
  }
}

export interface GitlabHookStatus {
  provider: 'gitlab';
  registered: boolean;
  hookId: number | null;
  url: string;
  pushEvents: boolean;
  mergeRequestEvents: boolean;
}

/** Where GitLab delivers events: the public API address, else the request's host. */
export function gitlabHookUrl(reqHost?: string, proto = 'https'): string {
  // Same order as the OAuth callbacks (lib/oauth-login.ts apiBase): configuration before the Host header.
  const explicit = String(process.env.API_PUBLIC_URL || '').trim().replace(/\/+$/, '');
  const domain = String(process.env.DOMAIN || '').trim().replace(/^https?:\/\//i, '').replace(/\/.*$/, '');
  const base = explicit || (domain ? `https://${domain}` : `${proto}://${reqHost || 'localhost'}`);
  return `${base}/api/webhooks/gitlab`;
}

function normalizeUrl(url: unknown): string {
  try {
    const u = new URL(String(url || ''));
    return `${u.protocol}//${u.host.toLowerCase()}${u.pathname.replace(/\/+$/, '')}`;
  } catch {
    return String(url || '').trim().replace(/\/+$/, '');
  }
}

/** True when a GitLab hook points at the given URL. */
export function isSameHookUrl(a: unknown, b: unknown): boolean {
  return normalizeUrl(a) === normalizeUrl(b);
}

async function target(repositoryUrl: string | null | undefined) {
  const remote = parseGitRemote(repositoryUrl);
  if (!remote || remote.provider !== 'gitlab') {
    throw new GitlabHookError('This repository is not on the connected GitLab server.', 400, 'gitlab_repository_unsupported');
  }
  const { apiToken, secret } = await gitlabWebhookCredentials();
  if (!apiToken || !secret) {
    throw new GitlabHookError('Cairn has no GitLab token to add the webhook. Reconnect GitLab and keep the token, or add a GitLab token under Git linking.', 409, 'gitlab_hook_not_configured');
  }
  return { hooksUrl: `${remote.apiBase}/projects/${encodeURIComponent(`${remote.owner}/${remote.repo}`)}/hooks`, apiToken, secret };
}

function refused(status: number): GitlabHookError {
  return new GitlabHookError(`GitLab refused the webhook request (HTTP ${status}). Check that the token can manage this project's webhooks.`, 502, 'gitlab_hook_failed');
}

async function listHooks(hooksUrl: string, apiToken: string): Promise<any[]> {
  const res = await fetch(`${hooksUrl}?per_page=100`, { redirect: 'error', headers: { Authorization: `Bearer ${apiToken}` } });
  if (!res.ok) throw refused(res.status);
  const rows = await res.json();
  return Array.isArray(rows) ? rows : [];
}

function statusOf(hook: any, url: string): GitlabHookStatus {
  return {
    provider: 'gitlab',
    registered: !!hook,
    hookId: hook?.id != null ? Number(hook.id) : null,
    url,
    pushEvents: hook?.push_events === true,
    mergeRequestEvents: hook?.merge_requests_events === true,
  };
}

/** Whether the repository has a hook pointing at this server, and which events it sends. */
export async function checkGitlabProjectHook(repositoryUrl: string | null | undefined, hookUrl: string): Promise<GitlabHookStatus> {
  const { hooksUrl, apiToken } = await target(repositoryUrl);
  const hooks = await listHooks(hooksUrl, apiToken);
  return statusOf(hooks.find(h => isSameHookUrl(h?.url, hookUrl)), hookUrl);
}

/** Adds the hook, or updates the one that already points at this server. */
export async function ensureGitlabProjectHook(repositoryUrl: string | null | undefined, hookUrl: string): Promise<GitlabHookStatus & { action: 'created' | 'updated' }> {
  const { hooksUrl, apiToken, secret } = await target(repositoryUrl);
  const existing = (await listHooks(hooksUrl, apiToken)).find(h => isSameHookUrl(h?.url, hookUrl));
  const body = JSON.stringify({ url: hookUrl, token: secret, push_events: true, merge_requests_events: true, enable_ssl_verification: true });
  const res = await fetch(existing ? `${hooksUrl}/${encodeURIComponent(String(existing.id))}` : hooksUrl, {
    method: existing ? 'PUT' : 'POST',
    redirect: 'error',
    headers: { Authorization: `Bearer ${apiToken}`, 'Content-Type': 'application/json' },
    body,
  });
  if (!res.ok) throw refused(res.status);
  const saved = await res.json().catch(() => null);
  return { ...statusOf(saved && saved.id != null ? saved : { ...existing, push_events: true, merge_requests_events: true }, hookUrl), action: existing ? 'updated' : 'created' };
}

/** True for a repository on the connected GitLab server. */
export function isGitlabRepository(repositoryUrl: string | null | undefined): boolean {
  return parseGitRemote(repositoryUrl)?.provider === 'gitlab';
}

/**
 * Registers the hook in the background after a project is linked to a GitLab repository.
 * Never fails the request that linked it; the project's Git settings show the result.
 */
export function requestGitlabHookSync(project: { id: string; repositoryUrl: string | null }, hookUrl: string,
  onDone?: (result: { ok: boolean; action?: string; error?: string }) => void): void {
  if (!isGitlabRepository(project.repositoryUrl)) return;
  setImmediate(async () => {
    let result: { ok: boolean; action?: string; error?: string };
    try {
      result = { ok: true, action: (await ensureGitlabProjectHook(project.repositoryUrl, hookUrl)).action };
    } catch (err: any) {
      console.warn(`[gitlab-webhook] project ${project.id}: ${err?.message || err}`);
      result = { ok: false, error: err?.message || String(err) };
    }
    try { onDone?.(result); } catch { /* reporting only */ }
  });
}
