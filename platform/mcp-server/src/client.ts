import {
  DEFAULT_LONG_TIMEOUT_MS,
  DEFAULT_TIMEOUT_MS,
  PlatformApiError,
  PlatformHttpClient,
  safePathSegment,
} from './shared/registry.js';

export { DEFAULT_LONG_TIMEOUT_MS, DEFAULT_TIMEOUT_MS, PlatformApiError };

export interface PlatformClientOptions {
  baseUrl?: string;
  agentToken?: string;
  /** Per-request timeout in ms (default: PLATFORM_MCP_TIMEOUT_MS or 15000). */
  timeoutMs?: number;
  /** Timeout for long-running calls such as command execution and deploys (default: PLATFORM_MCP_LONG_TIMEOUT_MS or 90000). */
  longTimeoutMs?: number;
}

/**
 * Client for the local stdio server: an agent token from PLATFORM_AGENT_TOKEN and/or a person's
 * session from platform_login, kept in process memory only. Shared HTTP behaviour (timeouts,
 * error mapping, read-only calls) comes from PlatformHttpClient in the shared registry.
 */
export class PlatformClient extends PlatformHttpClient {
  private readonly envAgentToken?: string;
  private sessionJwt: string | null = null;

  constructor(options: PlatformClientOptions = {}) {
    super({
      baseUrl: options.baseUrl ?? process.env.PLATFORM_URL ?? 'http://localhost:3000',
      timeoutMs: options.timeoutMs ?? process.env.PLATFORM_MCP_TIMEOUT_MS,
      longTimeoutMs: options.longTimeoutMs ?? process.env.PLATFORM_MCP_LONG_TIMEOUT_MS,
      missingCredentialMessage:
        'Unauthorized: No credentials configured. Set PLATFORM_AGENT_TOKEN or call platform_login.',
    });
    this.envAgentToken = options.agentToken ?? process.env.PLATFORM_AGENT_TOKEN;
  }

  hasAgentToken(): boolean {
    return Boolean(this.envAgentToken);
  }

  hasHumanJwt(): boolean {
    return this.sessionJwt !== null;
  }

  isAuthenticated(): boolean {
    return Boolean(this.getAuthToken());
  }

  setSessionJwt(token: string | null): void {
    this.sessionJwt = token;
  }

  clearSession(): void {
    this.sessionJwt = null;
  }

  protected override getAuthToken(): string | undefined {
    return this.envAgentToken ?? this.sessionJwt ?? undefined;
  }

  /**
   * Log in and keep the human JWT in process memory only. The JWT is never returned,
   * so it cannot leak into MCP tool results, agent transcripts or logs.
   *
   * Accounts with two-factor sign-in answer the password with `mfa_required` and a short-lived
   * challenge token. With `code` (a 6-digit authenticator code or a recovery code) the challenge
   * is completed here (POST /auth/mfa/challenge); the challenge token is never returned either.
   */
  async login(email: string, password: string, code?: string): Promise<{ ok: true; user: unknown }> {
    const first = await this.request<{
      token?: string;
      user?: unknown;
      mfa_required?: boolean;
      challengeToken?: string;
      mfaEnrollmentRequired?: boolean;
    }>('POST', '/auth/login', {
      body: { email, password },
      auth: false,
    });

    let result: { token?: string; user?: unknown; mfaEnrollmentRequired?: boolean } | undefined = first;
    if (first?.mfa_required) {
      const secondFactor = typeof code === 'string' ? code.trim() : '';
      if (!secondFactor) {
        throw new PlatformApiError(400, {
          error:
            'This account uses two-factor sign-in. Call platform_login again with code: the 6-digit code from the authenticator app, or a recovery code.',
          code: 'mfa_code_required',
        });
      }
      if (typeof first.challengeToken !== 'string' || !first.challengeToken) {
        throw new PlatformApiError(502, { error: 'Login response did not contain a two-factor challenge' });
      }
      try {
        result = await this.request<{ token?: string; user?: unknown }>('POST', '/auth/mfa/challenge', {
          body: { challengeToken: first.challengeToken, code: secondFactor },
          auth: false,
        });
      } catch (err) {
        throw explainChallengeError(err);
      }
    }

    if (result?.mfaEnrollmentRequired) {
      // That session only reaches the enrolment screen, so it is not kept.
      throw new PlatformApiError(403, {
        error:
          'Your role requires two-factor sign-in, and this account has none yet. Set up an authenticator app in the Cairn portal (Profile), then call platform_login with code.',
        code: 'mfa_enrollment_required',
      });
    }
    if (!result || typeof result.token !== 'string' || !result.token) {
      throw new PlatformApiError(502, { error: 'Login response did not contain a session token' });
    }
    this.sessionJwt = result.token;
    return { ok: true, user: result.user ?? null };
  }

  async logout(): Promise<{ ok: true }> {
    this.clearSession();
    return { ok: true };
  }

  override async whoami(): Promise<unknown> {
    if (this.envAgentToken) {
      try {
        return await this.request('GET', '/agent-tokens/me');
      } catch (err) {
        if (err instanceof PlatformApiError && err.status === 404) {
          return this.request('GET', '/users/me');
        }
        throw err;
      }
    }
    return this.request('GET', '/users/me');
  }

  private requireHuman(tool: string, action: string): string {
    if (!this.sessionJwt) {
      throw new PlatformApiError(
        401,
        {
          error: `Unauthorized: ${tool} requires a human JWT from platform_login. Agent tokens cannot ${action}.`,
        },
        'Human JWT required',
      );
    }
    return this.sessionJwt;
  }

  async listPendingCommands(): Promise<unknown> {
    const jwt = this.requireHuman('platform_list_pending_commands', 'list pending approvals');
    return this.request('GET', '/agent/commands/pending', { tokenOverride: jwt });
  }

  async approveCommand(id: string): Promise<unknown> {
    const jwt = this.requireHuman('platform_approve_command', 'approve commands');
    return this.request('POST', `/agent/commands/${safePathSegment(id, 'approval id')}/approve`, {
      body: {},
      tokenOverride: jwt,
    });
  }

  async rejectCommand(id: string, reason?: string): Promise<unknown> {
    const jwt = this.requireHuman('platform_reject_command', 'reject commands');
    return this.request('POST', `/agent/commands/${safePathSegment(id, 'approval id')}/reject`, {
      body: reason ? { reason } : {},
      tokenOverride: jwt,
    });
  }

  async deploy(body: Record<string, unknown>): Promise<unknown> {
    return this.request('POST', '/deploy', { body, timeoutMs: this.longTimeoutMs });
  }
}

/** Plain errors for a failed second factor (the API answers with bare codes). */
function explainChallengeError(err: unknown): unknown {
  if (!(err instanceof PlatformApiError)) return err;
  const apiCode = typeof err.body === 'object' && err.body !== null ? (err.body as { error?: unknown }).error : undefined;
  if (apiCode === 'invalid_code') {
    return new PlatformApiError(err.status, {
      error: 'That code is not valid or was already used. Check the time on your device, or use a recovery code.',
      code: 'invalid_code',
    });
  }
  if (apiCode === 'invalid_challenge') {
    return new PlatformApiError(err.status, {
      error: 'Sign-in expired. Call platform_login again with your password and a new code.',
      code: 'invalid_challenge',
    });
  }
  if (apiCode === 'too_many_attempts' || err.status === 429) {
    return new PlatformApiError(err.status, {
      error: 'Too many attempts. Wait a few minutes and try again.',
      code: 'too_many_attempts',
    });
  }
  return err;
}
