import { Component, OnInit, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { RouterModule } from '@angular/router';
import { firstValueFrom } from 'rxjs';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { StepUpService } from '../../services/step-up.service';
import { DialogService, ToastService } from '../../shared/feedback/feedback.service';
import { ProjectAgentsComponent } from '../project-detail/project-agents.component';
import { MARKETING_HOSTS, isPublicMarketingHost } from '../../guards/public-domain.guard';

export interface MyToken {
  id: string;
  name: string;
  scopes: string[];
  lastUsedAt?: string | null;
  expiresAt?: string | null;
  revokedAt?: string | null;
  isActive?: boolean;
  createdAt?: string;
}

export interface ScopeOption {
  id: string;
  label: string;
  description?: string;
  default?: boolean;
  readOnly?: boolean;
  checked: boolean;
}

export type ClientId = 'claude-code' | 'cursor' | 'vscode' | 'claude-desktop' | 'other';

export interface ClientGuide {
  id: ClientId;
  label: string;
  steps: string[];
  /** Snippet with the connector URL and token filled in; none for browser sign-in. */
  snippet?: (url: string, token: string) => string;
}

/** Setup per client. Token clients send the personal token as a bearer header to /mcp. */
export const CLIENT_GUIDES: ClientGuide[] = [
  {
    id: 'claude-code',
    label: 'Claude Code',
    steps: ['Run this in a terminal.', 'In Claude Code, type /mcp to check that cairn is connected.'],
    snippet: (url, token) => `claude mcp add --transport http cairn ${url} --header "Authorization: Bearer ${token}"`,
  },
  {
    id: 'cursor',
    label: 'Cursor',
    steps: ['Add this to ~/.cursor/mcp.json, or to .cursor/mcp.json in one project.', 'Keep the file out of git.'],
    snippet: (url, token) => JSON.stringify({ mcpServers: { cairn: { url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
  },
  {
    id: 'vscode',
    label: 'VS Code',
    steps: ['Add this to .vscode/mcp.json, or run MCP: Add Server and choose HTTP.', 'Keep the file out of git.'],
    snippet: (url, token) => JSON.stringify({ servers: { cairn: { type: 'http', url, headers: { Authorization: `Bearer ${token}` } } } }, null, 2),
  },
  {
    id: 'claude-desktop',
    label: 'Claude Desktop',
    steps: [
      'No token needed: open Customize, then Connectors, and select Add custom connector.',
      'Name it Cairn and paste the connector URL. Sign in to Cairn in the browser and approve.',
      'The connection acts as you, just like a personal token.',
    ],
  },
  {
    id: 'other',
    label: 'Other MCP clients',
    steps: ['Use Streamable HTTP with this URL and header.'],
    snippet: (url, token) => `URL: ${url}\nHeader: Authorization: Bearer ${token}`,
  },
];

/**
 * Top-level "AI agents (MCP)" page: what an agent can do, your own token and setup snippets,
 * then browser sign-in, connected assistants, platform tokens and the approval queue (shared
 * with the project view).
 */
@Component({
  selector: 'app-ai-agents',
  standalone: true,
  imports: [CommonModule, FormsModule, RouterModule, ProjectAgentsComponent],
  templateUrl: './ai-agents.component.html',
  styleUrls: ['../project-detail/project-section-shared.css', '../project-detail/project-agents.component.css', './ai-agents.component.css'],
})
export class AiAgentsComponent implements OnInit {
  private api = inject(ApiService);
  private auth = inject(AuthService);
  private stepUp = inject(StepUpService);
  private dialog = inject(DialogService);
  private toast = inject(ToastService);

  readonly connectorUrl = `${window.location.origin}/mcp`;
  readonly clients = CLIENT_GUIDES;
  activeClient: ClientId = 'claude-code';
  readonly docsUrl = isPublicMarketingHost() ? '/docs/mcp/setup' : `https://${MARKETING_HOSTS[0]}/docs/mcp/setup`;

  me: { name?: string; email?: string } = {};
  tokens: MyToken[] = [];
  scopeOptions: ScopeOption[] = [];
  loading = false;
  error = '';

  showCreate = false;
  creating = false;
  createError = '';
  newName = '';
  /** Plaintext of the token just created; never fetched again. */
  createdToken: { name: string; token: string } | null = null;
  revokingId = '';

  async ngOnInit(): Promise<void> {
    const user = this.auth.getUser?.() || {};
    this.me = { name: user.name, email: user.email };
    await this.load();
  }

  async load(): Promise<void> {
    this.loading = true;
    this.error = '';
    try {
      const res: any = await firstValueFrom(this.api.getMyAgentTokens());
      this.tokens = Array.isArray(res?.tokens) ? res.tokens : [];
      if (res?.owner) this.me = { name: res.owner.name, email: res.owner.email };
      this.scopeOptions = (Array.isArray(res?.scopeOptions) ? res.scopeOptions : [])
        .map((s: any) => ({ ...s, checked: !!s.default }));
    } catch (e: any) {
      this.error = e?.error?.error || 'Could not load your tokens. Reload the page to try again.';
    } finally {
      this.loading = false;
    }
  }

  get activeTokens(): MyToken[] {
    return this.tokens.filter((t) => this.state(t) === 'active');
  }

  state(t: MyToken): 'active' | 'revoked' | 'expired' {
    if (t.revokedAt || t.isActive === false) return 'revoked';
    if (t.expiresAt && new Date(t.expiresAt).getTime() < Date.now()) return 'expired';
    return 'active';
  }

  get guide(): ClientGuide {
    return this.clients.find((c) => c.id === this.activeClient) || this.clients[0];
  }

  snippet(g: ClientGuide): string {
    return g.snippet ? g.snippet(this.connectorUrl, this.createdToken?.token || 'plat_agent_YOUR_TOKEN') : '';
  }

  selectClient(id: ClientId): void {
    this.activeClient = id;
  }

  openCreate(): void {
    this.showCreate = true;
    this.createError = '';
    if (!this.newName) this.newName = `${(this.me.name || 'my').split(/\s+/)[0].toLowerCase()}-laptop`;
  }

  cancelCreate(): void {
    this.showCreate = false;
    this.createError = '';
  }

  async create(): Promise<void> {
    const name = this.newName.trim();
    const scopes = this.scopeOptions.filter((s) => s.checked).map((s) => s.id);
    if (!name) { this.createError = 'Give the token a name, for example where you use it.'; return; }
    if (!scopes.length) { this.createError = 'Pick at least one permission.'; return; }
    this.creating = true;
    this.createError = '';
    try {
      const res: any = await this.stepUp.run(
        () => firstValueFrom(this.api.createMyAgentToken({ name, scopes })),
        'Create your agent token',
      );
      this.createdToken = { name: res?.name || name, token: res?.token || '' };
      this.showCreate = false;
      this.newName = '';
      await this.load();
    } catch (e: any) {
      this.createError = e?.error?.error || 'Could not create the token. Try again.';
    } finally {
      this.creating = false;
    }
  }

  dismissCreated(): void {
    this.createdToken = null;
  }

  async revoke(t: MyToken): Promise<void> {
    const ok = await this.dialog.confirm({
      title: `Revoke "${t.name}"?`,
      message: 'Agents using it stop working right away.',
      confirmLabel: 'Revoke',
      danger: true,
    });
    if (!ok) return;
    this.revokingId = t.id;
    try {
      await firstValueFrom(this.api.revokeMyAgentToken(t.id));
      await this.load();
    } catch (e: any) {
      this.error = e?.error?.error || 'Could not revoke the token. Try again.';
    } finally {
      this.revokingId = '';
    }
  }

  async copy(text: string, what: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.toast.ok(`${what} copied`);
    } catch {
      this.toast.warn('Could not copy. Select the text and copy it yourself.');
    }
  }
}
