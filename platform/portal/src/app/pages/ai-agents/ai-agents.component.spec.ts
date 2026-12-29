import { TestBed } from '@angular/core/testing';
import { provideRouter } from '@angular/router';
import { of } from 'rxjs';
import { AiAgentsComponent, CLIENT_GUIDES } from './ai-agents.component';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { StepUpService } from '../../services/step-up.service';
import { DialogService, ToastService } from '../../shared/feedback/feedback.service';

const MINE = {
  owner: { id: 'u1', name: 'Dee Dev', email: 'dee@example.test', role: 'developer' },
  tokens: [{ id: 't1', name: 'dee-laptop', scopes: ['projects:read'], lastUsedAt: '2026-12-01T10:00:00.000Z', expiresAt: '2027-03-01T10:00:00.000Z', isActive: true }],
  scopeOptions: [
    { id: 'projects:read', label: 'See your projects', default: true },
    { id: 'actions:deploy', label: 'Ask to deploy', default: false },
  ],
};

describe('AiAgentsComponent', () => {
  let api: jasmine.SpyObj<ApiService>;
  let stepUp: jasmine.SpyObj<StepUpService>;

  async function render() {
    const fixture = TestBed.createComponent(AiAgentsComponent);
    fixture.detectChanges();
    await fixture.whenStable();
    fixture.detectChanges();
    return fixture;
  }
  const q = (f: any, sel: string): HTMLElement | null => f.nativeElement.querySelector(sel);

  beforeEach(async () => {
    api = jasmine.createSpyObj('ApiService', [
      'getMyAgentTokens', 'createMyAgentToken', 'revokeMyAgentToken',
      'getAgentTokens', 'getPendingAgentCommands', 'getPendingAgentActions', 'getMcpConnections',
    ]);
    api.getMyAgentTokens.and.returnValue(of(MINE));
    api.createMyAgentToken.and.returnValue(of({ id: 't2', name: 'dee-cursor', token: 'plat_agent_newsecret' }));
    api.revokeMyAgentToken.and.returnValue(of({ ok: true }));
    api.getAgentTokens.and.returnValue(of([]));
    api.getPendingAgentCommands.and.returnValue(of([]));
    api.getPendingAgentActions.and.returnValue(of([]));
    api.getMcpConnections.and.returnValue(of({ configured: true, connections: [] }));
    stepUp = jasmine.createSpyObj('StepUpService', ['run']);
    stepUp.run.and.callFake((action: () => Promise<any>) => action());
    const dialog = jasmine.createSpyObj('DialogService', ['confirm']);
    dialog.confirm.and.returnValue(Promise.resolve(true));

    await TestBed.configureTestingModule({
      imports: [AiAgentsComponent],
      providers: [
        provideRouter([]),
        { provide: ApiService, useValue: api },
        {
          provide: AuthService,
          useValue: { getUser: () => ({ name: 'Dee Dev' }), canManageUsers: () => false, isTechLeadOrDevOps: () => false, can: () => false, hasPermission: () => false },
        },
        { provide: StepUpService, useValue: stepUp },
        { provide: DialogService, useValue: dialog },
        { provide: ToastService, useValue: jasmine.createSpyObj('ToastService', ['ok', 'warn', 'error', 'info']) },
      ],
    }).compileComponents();
  });

  it('shows your tokens with last use and whom they act for', async () => {
    const f = await render();
    const table = q(f, '[data-testid="ai-agents-tokens"]')!;
    expect(table.textContent).toContain('dee-laptop');
    expect(table.textContent).toContain('acts for Dee Dev');
    expect(q(f, '[data-testid="ai-agents-last-used"]')?.textContent).not.toContain('Never');
  });

  it('creates a personal token with the default permissions and fills the snippets', async () => {
    const f = await render();
    (q(f, '[data-testid="ai-agents-create"]') as HTMLButtonElement).click();
    f.detectChanges();
    await f.componentInstance.create();
    f.detectChanges();
    expect(stepUp.run).toHaveBeenCalled();
    expect(api.createMyAgentToken.calls.mostRecent().args[0].scopes).toEqual(['projects:read']);
    expect(q(f, '[data-testid="ai-agents-created-token"]')?.textContent).toContain('plat_agent_newsecret');
    expect(q(f, '[data-testid="ai-agents-snippet"]')?.textContent).toContain('Bearer plat_agent_newsecret');
    expect(q(f, '[data-testid="ai-agents-snippet"]')?.textContent).toContain(`${window.location.origin}/mcp`);
  });

  it('has a snippet or steps for every client', () => {
    expect(CLIENT_GUIDES.map((c) => c.id)).toEqual(['claude-code', 'cursor', 'vscode', 'claude-desktop', 'other']);
    for (const c of CLIENT_GUIDES) {
      if (c.snippet) expect(c.snippet('https://x/mcp', 'TOKEN')).toContain('TOKEN');
      expect(c.steps.length).toBeGreaterThan(0);
    }
  });
});
