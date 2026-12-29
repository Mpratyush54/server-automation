import { coverageView, CoverageView } from './backup-coverage';
import { BuildsPanelComponent } from './builds-panel.component';
import { RunCommandComponent } from './run-command.component';
import { DatabaseInsightsPanelComponent } from './database-insights-panel.component';
import { ReleasesPanelComponent } from './releases-panel.component';
import { AfterViewInit, Component, ElementRef, OnInit, OnDestroy, ViewChild, inject } from '@angular/core';
import { CommonModule } from '@angular/common';
import { FormsModule } from '@angular/forms';
import { Subscription, firstValueFrom, skip } from 'rxjs';
import { ActivatedRoute, ParamMap, Router, RouterModule } from '@angular/router';
import { AutoscalingComponent } from './autoscaling.component';
import { ContainerResourcesComponent } from './container-resources.component';
import { EnvironmentRuntimeComponent } from './environment-runtime.component';
import { EnvironmentDomainComponent } from './environment-domain.component';
import { DnsCheckTableComponent, DnsCheckReport } from '../../shared/dns-check-table.component';
import { ApiService } from '../../services/api.service';
import { AuthService } from '../../services/auth.service';
import { ArgocdPanelComponent } from './argocd-panel.component';
import { OperationProgressComponent } from '../../shared/operation-progress.component';
import { EnvironmentTabComponent } from './environment-tab/environment-tab.component';
import { TopologyGraphComponent } from './topology/topology-graph.component';
import { ProjectOverviewComponent } from './project-overview.component';
import { DeleteProjectDialogComponent, DeleteDialogResult } from './delete-project-dialog.component';
import { ProjectSettingsSectionComponent } from './project-settings-section.component';
import {
  PROJECT_SECTIONS, ProjectSection, StatusView, anchorForTab, currentDeployment, deploymentNeverRan, deploymentStatus, isCurrentDeployment,
  monitoringViewForTab, projectStatus, sectionForTab, statusClass,
} from './project-sections';
import { ObsProjectComponent } from '../observability/obs-project.component';
import { MONITORING_VIEWS, MonitoringView, VIEW_OBS_TABS, isMonitoringView } from '../observability/monitoring-views';
import { ErrorsComponent } from '../errors/errors.component';
import { BugReportsComponent } from '../errors/bug-reports.component';
import { ReplaysComponent } from '../replays/replays.component';
import { HeatmapsComponent } from '../heatmaps/heatmaps.component';
import { SyntheticsComponent } from '../synthetics/synthetics.component';
import { StatusPageEditorComponent } from '../status-page/status-page-editor.component';
import { ProjectAgentsComponent } from './project-agents.component';
import { deployCheckErrors, deployFolderError, deploymentFailure, deploymentSourceLabel, historyRows } from './deploy-checks';
import { fitWarning } from '../../shared/capacity/capacity-view';
import { ProjectUsageComponent } from './project-usage.component';
import { ToastService, DialogService, errorText } from '../../shared/feedback/feedback.service';
import { ARGO_OFFLINE, defaultArgoEnvironment, worstArgoStatus } from './argo-status';

/** Query params that belong to a monitoring view; cleared when leaving it. */
const MONITORING_PARAMS = ['view', 'issue', 'check', 'trace', 'logTrace', 'service'] as const;

@Component({
  selector: 'app-project-detail',
  standalone: true,
  imports: [AutoscalingComponent, ContainerResourcesComponent, EnvironmentRuntimeComponent, EnvironmentDomainComponent, DnsCheckTableComponent, BuildsPanelComponent, DatabaseInsightsPanelComponent, ReleasesPanelComponent, CommonModule, FormsModule, RouterModule, OperationProgressComponent, EnvironmentTabComponent, TopologyGraphComponent, ArgocdPanelComponent, ProjectOverviewComponent, ProjectSettingsSectionComponent,
    ObsProjectComponent, ErrorsComponent, BugReportsComponent, ReplaysComponent, HeatmapsComponent, SyntheticsComponent, StatusPageEditorComponent, ProjectAgentsComponent, ProjectUsageComponent, DeleteProjectDialogComponent, RunCommandComponent],
  templateUrl: './project-detail.component.html',
  styleUrls: ['./project-section-shared.css', './project-detail.component.css']
})
export class ProjectDetailComponent implements OnInit, OnDestroy, AfterViewInit {
  project: any;
  /** Deploy history without the pushes that started nothing (overview, current deployment). */
  deployments: any[] = [];
  /** Every history row, including skipped pushes, for "Show skipped pushes". */
  allDeployments: any[] = [];
  /** History toggle: show pushes that started no build or deploy (off by default). */
  showSkipped = false;
  files: any[] = [];
  logs: any[] = [];
  metrics: any[] = [];
  /** GET /metrics/aggregated: null values have no data (shown as "—" / "No data"). */
  aggregatedMetrics: any = { cpuAvg: null, memoryAvg: null, errorRate: null, samples: 0 };
  storageAnalytics: any = { totalBytes: 0, count: 0, providerBreakdown: {} };
  dbConnections: any[] = [];

  /** Current section (#185); kept in `?tab=` so links and reloads land on it. */
  section: ProjectSection = 'overview';
  readonly sections = PROJECT_SECTIONS;
  readonly statusClass = statusClass;
  /** True once the first fetch finished (distinguishes "loading" from "not found"). */
  loaded = false;
  readonly storageQuotaBytes = 1024 * 1024 * 1024;
  @ViewChild('tabBar') private tabBar?: ElementRef<HTMLElement>;
  private pendingAnchor: string | null = null;
  /** #48: full telemetry profile installed (traces, Loki logs, infra, profiles, RUM). */
  observabilityEnabled = false;
  /** The observability status call has answered (avoids flashing the "needs full profile" notice). */
  observabilityChecked = false;
  /** Monitoring section view; kept in `?view=` (the page owns `?tab=`). */
  monitoringView: MonitoringView = 'overview';
  readonly monitoringViews = MONITORING_VIEWS;
  readonly viewObsTabs = VIEW_OBS_TABS;
  /** Error issue to open in the Errors view (from the overview list or `?issue=`). */
  monitoringIssue = '';
  /** Uptime check to open in the Uptime view (`?check=`). */
  monitoringCheck = '';
  /** Project id from the route; the template is keyed on it so panels start fresh for another project. */
  projectKey = '';
  private routeSubs: Subscription[] = [];
  role = 'devops';

  // SDK Tokens
  tokens: any[] = [];
  newKeyName = '';
  /** `server`: backend SDKs (config, secrets, registration). `browser`: frontend SDKs (ingest only). */
  newKeyKind: 'server' | 'browser' = 'server';
  generatedKeyPlaintext = '';
  generatedKeyKind: 'server' | 'browser' = 'server';

  // Argo CD: status per environment name, and the worst of them for the overview.
  argoStatuses: Record<string, any> = {};
  argoStatus: any = null;

  // API Metrics
  apiMetrics: any[] = [];

  // Databases
  newDb = { dbType: 'postgres', poolSize: 10 };
  /** Environment name for "New database"; production or the first environment. */
  provisionEnv = '';
  testingDbId = '';
  provisioningDb = false;
  provisionedCreds: any = null;

  // Backups
  dbBackups: any[] = [];
  /** Cairn's nightly backup and point-in-time recovery for this project's databases. */
  coverage: CoverageView | null = null;
  coverageError = '';
  backupDbName = '';
  backupInProgress = false;

  // Form DTOs — empty until loaded from project's GitHub/GitLab repo
  deployDto = { version: '', branch: '', environmentId: '', commitSha: '', imageTag: 'latest', gitPath: '' };
  /** Problems the deploy pre-check found (deploy folder, host owned by another environment). */
  deployCheckErrors: string[] = [];
  /** "Won't fit: needs X, Y free" for the deploy's rollout (a warning; the deploy still starts). */
  deployFitWarning = '';
  deployInProgress = false;
  /** Operation id of the last deploy started here (GET /api/operations/:id progress). */
  deployOperationId: string | null = null;
  gitBranches: { name: string; sha: string }[] = [];
  gitCommits: { sha: string; message: string; author: string; date: string }[] = [];
  gitReleases: any[] = [];
  latestRelease: any = null;
  updateAvailable = false;
  currentDeployedVersion: string | null = null;
  gitLoading = false;
  gitError = '';
  gitMeta: { ownerRepo?: string; defaultBranch?: string; provider?: string } = {};
  projectSettings = { repositoryUrl: '', domain: '', gitRevision: '' };
  savingSettings = false;
  members: any[] = [];
  newMember = { email: '', role: 'developer' };
  memberBusy = false;
  memberError = '';
  /**
   * Member management: the API (PUT/POST/DELETE /projects/:id/members) needs the project owner
   * role, or the global admin/devops role.
   */
  canManageAccess = false;
  /** The signed-in person's role in this project (from the member list), or null. */
  myProjectRole: string | null = null;
  /** Deleting needs the devops (or admin) role; the API also asks for a recent step-up. */
  canDeleteProject = false;
  deleteDialogProject: { id: string; name: string } | null = null;
  newFileCategoryRoute = { category: '', provider: 'local' };
  searchLogQuery = { level: '', search: '' };

  // Timer for logs & heartbeats refresh
  private refreshTimer?: any;

  private router = inject(Router);

  private toast = inject(ToastService);
  private dialog = inject(DialogService);

  constructor(private route: ActivatedRoute, private api: ApiService, private auth: AuthService) {}

  /**
   * ?tab= deep link. Pre-#185 tab names (and the #29 config/secrets aliases) map
   * onto the new sections; the URL is rewritten to the canonical section id and
   * the page scrolls to the panel the old tab pointed at.
   */
  private applyTabParam(qp: ParamMap | undefined = this.route.snapshot?.queryParamMap, resetWhenMissing = false) {
    const tab = qp?.get('tab');
    this.monitoringCheck = qp?.get('check') || '';
    if (!tab) {
      if (resetWhenMissing) { this.section = 'overview'; this.monitoringIssue = ''; }
      return;
    }
    this.section = sectionForTab(tab);
    this.pendingAnchor = anchorForTab(tab);
    const view = qp?.get('view');
    const legacyView = monitoringViewForTab(tab);
    if (isMonitoringView(view)) this.monitoringView = view;
    else if (legacyView && isMonitoringView(legacyView)) this.monitoringView = legacyView;
    this.monitoringIssue = qp?.get('issue') || '';
    if (tab !== this.section) this.writeTabParam(this.section, legacyView ? { view: this.monitoringView } : {});
  }

  private writeTabParam(section: ProjectSection, extra: Record<string, string | null> = {}) {
    this.router.navigate([], { relativeTo: this.route, queryParams: { tab: section, ...extra }, queryParamsHandling: 'merge', replaceUrl: true });
  }

  /** Switch the Monitoring view; `writeUrl` false when the URL was already written (embedded panel links). */
  switchMonitoringView(view: MonitoringView, writeUrl = true, extra: Record<string, string> = {}) {
    this.monitoringIssue = view === 'errors' ? extra['issue'] || '' : '';
    const changed = view !== this.monitoringView;
    this.monitoringView = view;
    if ((changed || Object.keys(extra).length) && writeUrl) {
      const cleared = Object.fromEntries(MONITORING_PARAMS.map((k) => [k, null]));
      this.router.navigate([], { relativeTo: this.route, queryParams: { ...cleared, view, ...extra }, queryParamsHandling: 'merge', replaceUrl: true });
    }
    void this.loadMonitoringData();
  }

  /** Overview "Recent errors": open one issue (or the whole list) in the Errors view. */
  openErrorIssue(id: string | null) {
    this.switchMonitoringView('errors', true, id ? { issue: id } : {});
  }

  /** SDK data the current Monitoring view shows (heartbeats always; API latency and logs without full telemetry). */
  loadMonitoringData(): Promise<unknown> {
    const v = this.monitoringView;
    const jobs: Promise<unknown>[] = [];
    if (v === 'resources') jobs.push(this.loadMetrics());
    if (v === 'traces' && !this.observabilityEnabled) jobs.push(this.loadApiMetrics());
    if (v === 'logs' && !this.observabilityEnabled) jobs.push(this.loadLogs());
    return Promise.all(jobs);
  }

  async ngOnInit() {
    this.role = (this.auth.getRole() || 'developer').toLowerCase();
    this.canManageAccess = this.isGlobalProjectAdmin;
    this.canDeleteProject = this.role === 'admin' || this.role === 'devops';
    this.projectKey = this.route.snapshot?.paramMap?.get('id') || '';
    this.applyTabParam();
    this.watchRoute();
    this.api.getObservabilityStatus?.()?.subscribe({
      next: (s: any) => { this.observabilityEnabled = !!s?.enabled; this.observabilityChecked = true; },
      error: () => { this.observabilityChecked = true; },
    });

    await this.fetchData();
    if (this.section === 'monitoring') await this.loadMonitoringData();
    if (this.section === 'data') await this.loadBackups();
    this.refreshTimer = setInterval(() => this.pollData(), 5000);
  }

  ngOnDestroy() {
    if (this.refreshTimer) clearInterval(this.refreshTimer);
    if (this.logPollInterval) clearInterval(this.logPollInterval);
    this.routeSubs.forEach((s) => s.unsubscribe());
    this.routeSubs = [];
  }

  /**
   * Angular reuses this page when only the URL changes (search, the bell, links to
   * another project, section, issue or check), so follow the route instead of the
   * first snapshot.
   */
  private watchRoute() {
    const params = this.route.paramMap?.subscribe?.((pm) => {
      const id = pm.get('id') || '';
      if (!id || id === this.projectKey) return;
      this.projectKey = id;
      this.resetProjectState();
      void this.fetchData().then(() => this.loadSectionData());
    });
    // The first value is the snapshot ngOnInit already applied.
    const query = this.route.queryParamMap?.pipe?.(skip(1)).subscribe((qp) => {
      const before = this.section;
      const beforeView = this.monitoringView;
      this.applyTabParam(qp, true);
      if (this.section !== before) this.scrollActiveTabIntoView();
      if (this.pendingAnchor) {
        const anchor = this.pendingAnchor;
        this.pendingAnchor = null;
        setTimeout(() => this.scrollToAnchor(anchor));
      }
      // URLs this page wrote itself (switchSection, switchMonitoringView) already loaded;
      // a new project id loads its own data once fetched.
      const moved = this.section !== before || this.monitoringView !== beforeView;
      if (moved && (this.route.snapshot?.paramMap?.get('id') || this.projectKey) === this.projectKey && this.project) void this.loadSectionData();
    });
    for (const s of [params, query]) if (s) this.routeSubs.push(s);
  }

  /** Data the current section shows beyond the project fetch. */
  private loadSectionData(): Promise<unknown> {
    if (this.section === 'monitoring') return this.loadMonitoringData();
    if (this.section === 'data') return this.loadBackups();
    return Promise.resolve();
  }

  /** Clear everything that belongs to the previous project before loading another one. */
  private resetProjectState() {
    this.project = null;
    this.loaded = false;
    this.deployments = []; this.allDeployments = []; this.files = []; this.logs = []; this.metrics = [];
    this.aggregatedMetrics = { cpuAvg: null, memoryAvg: null, errorRate: null, samples: 0 };
    this.storageAnalytics = { totalBytes: 0, count: 0, providerBreakdown: {} };
    this.dbConnections = []; this.tokens = []; this.generatedKeyPlaintext = '';
    this.argoStatuses = {}; this.argoStatus = null; this.apiMetrics = [];
    this.provisionedCreds = null; this.provisionEnv = ''; this.testingDbId = '';
    this.dbBackups = []; this.coverage = null; this.coverageError = ''; this.backupDbName = '';
    this.deployDto = { version: '', branch: '', environmentId: '', commitSha: '', imageTag: 'latest', gitPath: '' };
    this.deployCheckErrors = []; this.deployFitWarning = ''; this.deployOperationId = null;
    this.gitBranches = []; this.gitCommits = []; this.gitReleases = []; this.latestRelease = null;
    this.updateAvailable = false; this.currentDeployedVersion = null; this.gitError = ''; this.gitMeta = {};
    this.projectSettings = { repositoryUrl: '', domain: '', gitRevision: '' };
    this.members = []; this.memberError = '';
    this.canManageAccess = this.role === 'admin' || this.role === 'devops' || this.auth.canManageUsers?.() === true;
    this.deleteDialogProject = null;
    this.domainDnsReport = null; this.domainDnsMessage = '';
    this.webhookStatus = null; this.webhookError = '';
    this.closePodLogsState();
  }

  private closePodLogsState() {
    if (this.logPollInterval) clearInterval(this.logPollInterval);
    this.logPollInterval = undefined;
    this.showLogsModal = false; this.podLogsText = ''; this.selectedPodName = ''; this.selectedPodNamespace = ''; this.selectedPodEnvironmentId = '';
  }

  async fetchData() {
    const id = this.projectKey || this.route.snapshot.paramMap.get('id')!;
    try {
      const project = await firstValueFrom(this.api.getProject(id));
      if (id !== (this.projectKey || id)) return; // another project was opened meanwhile
      this.project = project;
      if (this.project?.environments?.length) {
        this.deployDto.environmentId = this.project.environments[0].id;
        this.onDeployEnvChange(false);
      }
      const envNames = (this.project?.environments || []).map((e: any) => e.name);
      if (!envNames.includes(this.provisionEnv)) this.provisionEnv = defaultArgoEnvironment(this.project?.environments);
      this.projectSettings = {
        repositoryUrl: this.project?.repositoryUrl || '',
        gitRevision: this.project?.gitRevision || '',
        domain: this.project?.domain || '',
      };
      await this.loadGitInfo();
    } catch { this.project = null; }

    await this.loadDeployments();
    await this.loadFiles();
    await this.loadLogs();
    await this.loadMetrics();
    await this.loadDbConnections();
    await this.loadTokens();
    await this.loadArgoStatus();
    await this.loadMembers();
    this.loaded = true;
  }

  async loadMembers() {
    if (!this.project?.id) return;
    try {
      this.members = await firstValueFrom(this.api.getProjectMembers(this.project.id));
      const me = this.auth.getUser?.();
      const myMembership = this.members.find((m: any) => (me?.id && m.userId === me.id) || (me?.email && m.user?.email === me.email));
      this.myProjectRole = myMembership?.role || null;
    } catch {
      this.members = [];
      this.myProjectRole = null;
    }
    // Project DevOps members cannot manage members: the API asks for owner (or global admin/devops).
    this.canManageAccess = this.isGlobalProjectAdmin || this.myProjectRole === 'owner';
  }

  async grantMember() {
    if (!this.project?.id || !this.newMember.email) return;
    this.memberBusy = true;
    this.memberError = '';
    try {
      await firstValueFrom(this.api.addProjectMember(this.project.id, {
        email: this.newMember.email.trim(),
        role: this.newMember.role,
      }));
      this.newMember = { email: '', role: 'developer' };
      await this.loadMembers();
    } catch (err: any) {
      this.memberError = errorText(err, 'Failed to grant access');
    } finally {
      this.memberBusy = false;
    }
  }

  async changeMemberRole(m: any, role: string) {
    if (!this.project?.id) return;
    try {
      await firstValueFrom(this.api.updateProjectMember(this.project.id, m.id, role));
      this.toast.ok('Role changed');
      await this.loadMembers();
    } catch (err: any) {
      this.toast.error('Role was not changed: ' + errorText(err));
      await this.loadMembers();
    }
  }

  async revokeMember(m: any) {
    if (!this.project?.id) return;
    const who = m.user?.email || m.userId;
    const ok = await this.dialog.confirm({
      title: `Remove ${who} from this project?`,
      message: 'They lose access to this project right away. You can add them again later.',
      confirmLabel: 'Remove access',
      danger: true,
    });
    if (!ok) return;
    try {
      await firstValueFrom(this.api.removeProjectMember(this.project.id, m.id));
      this.toast.ok(`Access removed for ${who}`);
      await this.loadMembers();
    } catch (err: any) {
      this.toast.error('Access was not removed: ' + errorText(err));
    }
  }

  async pollData() {
    const s = this.section;
    if (s === 'overview' || s === 'deployments' || this.hasInFlightDeploy()) {
      await this.loadDeployments();
    }
    if (s === 'monitoring') await this.loadMonitoringData();
    if (s === 'data') await this.loadBackups();
    if (s === 'deployments') await this.loadArgoStatus();
  }

  hasInFlightDeploy(): boolean {
    return this.deployments.some((d) =>
      ['pending', 'building', 'deploying'].includes(String(d.status || '').toLowerCase())
    );
  }

  /** DNS pre-check of a project domain change that is not ready yet (409 dns_not_ready). */
  domainDnsReport: DnsCheckReport | null = null;
  domainDnsMessage = '';

  async saveProjectSettings(confirmDns = false) {
    if (!this.project) return;
    this.savingSettings = true;
    try {
      this.project = await firstValueFrom(this.api.updateProject(this.project.id, {
        repositoryUrl: this.projectSettings.repositoryUrl || null,
        gitRevision: this.projectSettings.gitRevision || null,
        domain: this.projectSettings.domain || null,
        ...(confirmDns ? { confirmDns: true } : {}),
      }));
      this.domainDnsReport = null;
      this.projectSettings = {
        repositoryUrl: this.project?.repositoryUrl || '',
        gitRevision: this.project?.gitRevision || '',
        domain: this.project?.domain || '',
      };
      await this.loadGitInfo();
      this.toast.ok('Project settings saved');
    } catch (err: any) {
      if (err?.error?.code === 'dns_not_ready' && err.error.dns) {
        this.domainDnsReport = err.error.dns;
        this.domainDnsMessage = errorText(err, 'DNS for the new domain does not point to this server yet.');
      } else {
        this.toast.error('Project settings were not saved: ' + errorText(err));
      }
    } finally {
      this.savingSettings = false;
    }
  }

  async loadGitInfo() {
    this.gitError = '';
    this.gitBranches = [];
    this.gitCommits = [];
    this.gitReleases = [];
    this.latestRelease = null;
    this.updateAvailable = false;
    this.currentDeployedVersion = null;
    this.gitMeta = {};
    // #155: only call /git/branches when the project actually has a saved repository URL.
    // Unsaved projectSettings.repositoryUrl must not trigger provider API traffic.
    const repositoryUrl = (this.project?.repositoryUrl || '').trim();
    if (!repositoryUrl) {
      this.deployDto.branch = '';
      this.deployDto.commitSha = '';
      this.deployDto.version = '';
      return;
    }
    this.gitLoading = true;
    try {
      const data = await firstValueFrom(this.api.getProjectGitBranches(this.project.id));
      this.gitBranches = data.branches || [];
      this.gitMeta = {
        ownerRepo: data.ownerRepo,
        defaultBranch: data.defaultBranch,
        provider: data.provider,
      };
      if (data.defaultBranch && data.defaultBranch !== 'HEAD') this.project.defaultBranch = data.defaultBranch;
      const preferred =
        this.project.gitRevision ||
        this.gitBranches.find((b) => b.name === data.defaultBranch)?.name ||
        this.gitBranches[0]?.name ||
        '';
      if (preferred && !this.gitBranches.some(b => b.name === preferred)) this.gitBranches.unshift({ name: preferred, sha: '' });
      this.deployDto.branch = preferred;
      if (preferred) {
        await this.onBranchChange(preferred);
      }
      if (!this.deployDto.version) {
        this.deployDto.version = this.shortSha(this.deployDto.commitSha) || '0.0.1';
      }

      try {
        const rel = await firstValueFrom(this.api.getProjectGitReleases(this.project.id));
        this.gitReleases = rel.releases || [];
        this.latestRelease = rel.latestRelease || null;
        this.updateAvailable = !!rel.updateAvailable;
        this.currentDeployedVersion = rel.currentVersion || rel.currentTag || null;
      } catch {
        this.gitReleases = [];
      }
    } catch (err: any) {
      this.gitError = errorText(err, 'Failed to load branches from Git');
      if (!this.deployDto.branch) this.deployDto.branch = this.project?.gitRevision || this.project?.defaultBranch || 'HEAD';
    } finally {
      this.gitLoading = false;
    }
  }

  async onBranchChange(branch?: string) {
    const name = branch || this.deployDto.branch;
    if (!this.project || !name) return;
    const tip = this.gitBranches.find((b) => b.name === name);
    if (tip?.sha) {
      this.deployDto.commitSha = tip.sha;
      this.deployDto.version = this.shortSha(tip.sha);
      this.deployDto.imageTag = this.shortSha(tip.sha) || 'latest';
    }
    try {
      const data = await firstValueFrom(this.api.getProjectGitCommits(this.project.id, name, 15));
      this.gitCommits = data.commits || [];
      if (this.gitCommits.length) {
        this.deployDto.commitSha = this.gitCommits[0].sha;
        this.deployDto.version = this.shortSha(this.gitCommits[0].sha);
        this.deployDto.imageTag = this.shortSha(this.gitCommits[0].sha) || 'latest';
      }
    } catch {
      this.gitCommits = [];
    }
  }

  onCommitChange() {
    if (this.deployDto.commitSha) {
      this.deployDto.version = this.shortSha(this.deployDto.commitSha);
      this.deployDto.imageTag = this.shortSha(this.deployDto.commitSha) || 'latest';
    }
  }

  shortSha(sha?: string): string {
    if (!sha) return '';
    return sha.slice(0, 7);
  }

  /** One-click: select a GitHub release tag and deploy it. */
  async deployRelease(release: any) {
    if (!release?.tag) return;
    this.deployDto.branch = release.tag;
    this.deployDto.commitSha = release.sha || release.tag;
    this.deployDto.version = release.tag;
    this.deployDto.imageTag = release.tag;
    // Load commits for the tag if possible (non-blocking)
    try {
      await this.onBranchChange(release.tag);
      this.deployDto.version = release.tag;
      this.deployDto.imageTag = release.tag;
      if (release.sha) this.deployDto.commitSha = release.sha;
    } catch {}
    await this.deploy();
  }

  async loadDeployments() {
    if (!this.project) return;
    try {
      this.allDeployments = (await firstValueFrom(this.api.getProjectDeployments(this.project.id, { includeSkipped: true }))) || [];
    } catch { this.allDeployments = []; }
    this.deployments = historyRows(this.allDeployments, false, deploymentNeverRan);
  }

  async loadFiles() {
    if (!this.project) return;
    try {
      this.files = await firstValueFrom(this.api.getProjectFiles(this.project.id));
      this.storageAnalytics = await firstValueFrom(this.api.getStorageAnalytics(this.project.id));
    } catch { this.files = []; }
  }

  async loadLogs() {
    if (!this.project) return;
    try {
      const res = await firstValueFrom(this.api.searchLogs({
        projectId: this.project.id,
        level: this.searchLogQuery.level,
        search: this.searchLogQuery.search,
        limit: 100
      }));
      this.logs = res.logs || [];
    } catch { this.logs = []; }
  }

  async loadMetrics() {
    if (!this.project) return;
    try {
      this.metrics = await firstValueFrom(this.api.getMetrics(this.project.id));
      this.aggregatedMetrics = await firstValueFrom(this.api.getAggregatedMetrics(this.project.id));
    } catch { this.metrics = []; }
  }

  /** Name of a project environment by id, for the Databases table. */
  environmentName(id: string | null | undefined): string {
    if (!id) return '—';
    return (this.project?.environments || []).find((e: any) => e.id === id)?.name || '—';
  }

  async loadDbConnections() {
    if (!this.project) return;
    try {
      this.dbConnections = await firstValueFrom(this.api.getDbConnections(this.project.id));
    } catch { this.dbConnections = []; }
  }

  async deploy() {
    if (!this.project?.repositoryUrl && !this.projectSettings.repositoryUrl) {
      this.toast.warn('Add a Git repository URL under Configuration, Git and domain, then deploy.');
      return;
    }
    if (!this.project.repositoryUrl && this.projectSettings.repositoryUrl) {
      await this.saveProjectSettings();
    }
    const selectedEnv = this.project?.environments?.find((e: any) => e.id === this.deployDto.environmentId);
    if (this.role === 'developer' && selectedEnv?.name === 'production') {
      this.toast.warn('Developers cannot deploy to production. Ask a tech lead or DevOps to deploy it.');
      return;
    }
    this.deployInProgress = true;
    // Same checks as POST /deploy, shown in the form before anything starts.
    if (!(await this.checkDeploy())) {
      this.deployInProgress = false;
      return;
    }
    const gitPath = this.deployDto.gitPath.trim() || undefined;
    try {
      const payload = {
        projectId: this.project.id,
        environmentId: this.deployDto.environmentId,
        version: this.deployDto.version,
        branch: this.deployDto.branch || this.project?.gitRevision || this.project?.defaultBranch || 'HEAD',
        commitSha: this.deployDto.commitSha || undefined,
        imageTag: this.deployDto.imageTag || 'latest',
        // Empty keeps the environment's saved folder; a value is saved for this environment.
        gitPath,
        pullFromGit: true,
      };
      const started: any = await firstValueFrom(this.api.deploy(payload));
      if (gitPath && selectedEnv) selectedEnv.deployFolder = gitPath.replace(/^\.\/+/, '').replace(/\/+$/, '') || gitPath;
      this.deployOperationId = started?.operationId || null;
      await this.loadDeployments();
      this.section = 'deployments';
    } catch (err: any) {
      this.toast.error('Deployment did not start: ' + errorText(err));
    } finally {
      this.deployInProgress = false;
    }
  }

  async rollback(depId: string) {
    try {
      await firstValueFrom(this.api.rollback({ deploymentId: depId }));
      await this.loadDeployments();
    } catch (err: any) {
      this.toast.error('Rollback did not start: ' + errorText(err));
    }
  }

  async restartDeploy(depId: string) {
    try {
      await firstValueFrom(this.api.restartDeployment(depId));
      await this.loadDeployments();
      this.toast.ok('Restart started');
    } catch (err: any) {
      this.toast.error('Restart did not start: ' + errorText(err));
    }
  }

  openDeleteProject() {
    if (this.project) this.deleteDialogProject = { id: this.project.id, name: this.project.name };
  }

  onDeleteProjectClosed(result: DeleteDialogResult) {
    this.deleteDialogProject = null;
    if (result === 'deleted' || result === 'left') this.router.navigate(['/projects']);
  }

  async deleteFile(fileId: string) {
    const ok = await this.dialog.confirm({
      title: 'Delete this file?',
      message: 'The file is removed from storage. This cannot be undone.',
      confirmLabel: 'Delete file',
      danger: true,
    });
    if (!ok) return;
    try {
      await firstValueFrom(this.api.deleteFile(fileId));
      this.toast.ok('File deleted');
      await this.loadFiles();
    } catch (err: any) {
      this.toast.error('File was not deleted: ' + errorText(err));
    }
  }

  downloadingFileId = '';

  /** Fetches the file with the sign-in header and saves it under its own name. */
  async downloadFile(file: any) {
    if (!file?.id || !file.cdnUrl || this.downloadingFileId) return;
    this.downloadingFileId = file.id;
    try {
      const blob = await firstValueFrom(this.api.downloadFile(file.id));
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = file.originalName || 'download';
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err: any) {
      this.toast.error('File was not downloaded: ' + errorText(err));
    } finally {
      this.downloadingFileId = '';
    }
  }

  async loadTokens() {
    if (!this.project) return;
    try {
      this.tokens = await firstValueFrom(this.api.getProjectTokens(this.project.id));
    } catch { this.tokens = []; }
  }

  async createToken() {
    if (!this.project || !this.newKeyName.trim()) return;
    try {
      const res = await firstValueFrom(this.api.createProjectToken(this.project.id, this.newKeyName, this.newKeyKind));
      this.generatedKeyPlaintext = res.token;
      this.generatedKeyKind = res.kind === 'browser' ? 'browser' : 'server';
      this.newKeyName = '';
      this.newKeyKind = 'server';
      await this.loadTokens();
    } catch (err: any) {
      this.toast.error('SDK key was not created: ' + errorText(err));
    }
  }

  async revokeToken(tokenId: string) {
    if (!this.project) return;
    const ok = await this.dialog.confirm({
      title: 'Revoke this SDK key?',
      message: 'Apps using it stop sending data right away. This cannot be undone; create a new key to restore access.',
      confirmLabel: 'Revoke key',
      danger: true,
    });
    if (!ok) return;
    try {
      await firstValueFrom(this.api.deleteProjectToken(this.project.id, tokenId));
      this.toast.ok('SDK key revoked');
      await this.loadTokens();
    } catch (err: any) {
      this.toast.error('SDK key was not revoked: ' + errorText(err));
    }
  }

  clearGeneratedToken() {
    this.generatedKeyPlaintext = '';
  }

  /** Argo CD status of every environment; the overview shows the worst one. */
  async loadArgoStatus() {
    if (!this.project) return;
    const envs: any[] = this.project.environments || [];
    const results = await Promise.all(envs.map(async (env: any) => {
      try {
        return [env.name, await firstValueFrom(this.api.getArgoCDStatus(this.project.id, env.name))] as const;
      } catch {
        return [env.name, { ...ARGO_OFFLINE }] as const;
      }
    }));
    this.argoStatuses = Object.fromEntries(results);
    this.argoStatus = worstArgoStatus(this.argoStatuses) ?? { ...ARGO_OFFLINE };
  }

  async loadApiMetrics() {
    if (!this.project) return;
    try {
      const res = await firstValueFrom(this.api.getApiMetrics(this.project.id));
      this.apiMetrics = res.metrics || [];
    } catch {
      this.apiMetrics = [];
    }
  }

  getSlowestEndpoint(): number {
    if (!this.apiMetrics.length) return 0;
    return Math.max(...this.apiMetrics.map((m: any) => m.p95 || 0));
  }

  getHighestErrorRate(): string {
    if (!this.apiMetrics.length) return '0.0';
    const highest = Math.max(...this.apiMetrics.map((m: any) => {
      const total = m.count || 1;
      return ((m.errors4xx + m.errors5xx) / total) * 100;
    }));
    return highest.toFixed(1);
  }

  // Pod log streamer terminal on project detail
  showLogsModal = false;
  selectedPodName = '';
  selectedPodNamespace = '';
  podLogsText = '';
  loadingLogs = false;
  private logPollInterval?: any;

  private selectedPodEnvironmentId = '';

  /** Opened from the topology graph; reads logs through the project-scoped API. */
  async openPodLogs(pod: { name: string; namespace: string; environmentId: string }) {
    this.selectedPodName = pod.name;
    this.selectedPodNamespace = pod.namespace;
    this.selectedPodEnvironmentId = pod.environmentId;
    this.showLogsModal = true;
    this.podLogsText = 'Loading logs…';
    this.stopLogPolling();
    if (await this.fetchPodLogs()) {
      this.logPollInterval = setInterval(() => this.fetchPodLogs(), 3000);
    }
  }

  /** Returns false (and stops polling) when the logs could not be read. */
  async fetchPodLogs(): Promise<boolean> {
    if (!this.project) return false;
    this.loadingLogs = true;
    try {
      const res = await firstValueFrom(this.api.getContainerLogs(this.project.id, this.selectedPodEnvironmentId, this.selectedPodName));
      this.podLogsText = res.logs || 'This container has not written any logs yet.';
      return true;
    } catch (err: any) {
      this.stopLogPolling();
      this.podLogsText = errorText(err, 'Logs could not be loaded. Try again.');
      return false;
    } finally {
      this.loadingLogs = false;
    }
  }

  private stopLogPolling() {
    if (this.logPollInterval) {
      clearInterval(this.logPollInterval);
      this.logPollInterval = undefined;
    }
  }

  closeLogsModal() {
    this.showLogsModal = false;
    this.stopLogPolling();
  }

  // Databases Methods
  async provisionDb(environment: string) {
    if (!this.project) return;
    const ok = await this.dialog.confirm({
      title: `Create a PostgreSQL database for ${environment}?`,
      message: `Cairn creates a new, isolated database for ${this.project.name} in ${environment} and shows its credentials once.`,
      confirmLabel: 'Create database',
    });
    if (!ok) return;
    this.provisioningDb = true;
    this.provisionedCreds = null;
    try {
      const res = await firstValueFrom(this.api.provisionDatabase(this.project.id, environment));
      this.provisionedCreds = res;
      await this.loadDbConnections();
    } catch (err: any) {
      this.toast.error('Database was not created: ' + errorText(err));
    } finally {
      this.provisioningDb = false;
    }
  }

  dismissProvisionedCreds() {
    this.provisionedCreds = null;
  }

  async loadBackups() {
    if (!this.project) return;
    const id = this.project.id;
    await Promise.all([
      (async () => {
        try {
          this.dbBackups = await firstValueFrom(this.api.getDbBackups(id, ''));
        } catch {
          this.dbBackups = [];
        }
      })(),
      (async () => {
        try {
          this.coverage = coverageView(await firstValueFrom(this.api.getProjectBackupCoverage(id)));
          this.coverageError = '';
        } catch {
          this.coverage = null;
          this.coverageError = 'Nightly backup status is unavailable right now.';
        }
      })(),
    ]);
  }

  async triggerBackup() {
    if (!this.project || !this.backupDbName.trim()) {
      this.toast.warn('Enter the name of the database to back up.');
      return;
    }
    const ok = await this.dialog.confirm({
      title: `Back up ${this.backupDbName}?`,
      message: 'The backup runs in the background and can take a while for large databases. The app keeps running.',
      confirmLabel: 'Start backup',
    });
    if (!ok) return;
    this.backupInProgress = true;
    try {
      await firstValueFrom(this.api.triggerBackup(this.project.id, this.backupDbName));
      this.toast.ok('Backup started. It appears in the list when it finishes.');
      setTimeout(() => this.loadBackups(), 3000);
    } catch (err: any) {
      this.toast.error('Backup did not start: ' + errorText(err));
    } finally {
      this.backupInProgress = false;
    }
  }

  async restoreBackup(backup: any) {
    if (!this.project) return;
    const ok = await this.dialog.confirm({
      title: `Restore ${backup.dbName} from this backup?`,
      message: `The current contents of ${backup.dbName} are replaced with the backup from ${new Date(backup.createdAt).toLocaleString()}. Changes made since then are lost.`,
      confirmLabel: 'Restore backup',
      danger: true,
    });
    if (!ok) return;
    try {
      await firstValueFrom(this.api.restoreBackup(this.project.id, 'db', backup.id));
      this.toast.ok('Restore started');
      setTimeout(() => this.loadBackups(), 3000);
    } catch (err: any) {
      this.toast.error('Restore did not start: ' + errorText(err));
    }
  }

  async addDbConnection() {
    if (!this.project) return;
    try {
      const payload = {
        projectId: this.project.id,
        dbType: this.newDb.dbType,
        poolSize: this.newDb.poolSize
      };
      await firstValueFrom(this.api.createDbConnection(payload));
      await this.loadDbConnections();
      this.toast.ok('Database connection added');
    } catch (err: any) {
      this.toast.error('Database connection was not added: ' + errorText(err));
    }
  }

  async testDbConnection(id: string) {
    this.testingDbId = id;
    try {
      const res = await firstValueFrom(this.api.testDbConnection(id));
      const seen = res.lastHeartbeat ? `, reported ${new Date(res.lastHeartbeat).toLocaleString()}` : '';
      if (res.status === 'connected') this.toast.ok(`The SDK reports this connection as connected${seen}.`);
      else this.toast.error(`The SDK reports this connection as ${res.status || 'unknown'}${seen}.`);
      await this.loadDbConnections();
    } catch (err: any) {
      this.toast.error('Connection test failed: ' + errorText(err));
    } finally {
      this.testingDbId = '';
    }
  }

  async deleteDbConnection(id: string) {
    const ok = await this.dialog.confirm({
      title: 'Disconnect this database?',
      message: 'The saved connection is removed from this project. The database and its data are not deleted.',
      confirmLabel: 'Disconnect database',
      danger: true,
    });
    if (!ok) return;
    try {
      await firstValueFrom(this.api.deleteDbConnection(id));
      this.toast.ok('Database disconnected');
      await this.loadDbConnections();
    } catch (err: any) {
      this.toast.error('Database was not disconnected: ' + errorText(err));
    }
  }

  ngAfterViewInit() {
    this.scrollActiveTabIntoView();
    if (this.pendingAnchor) {
      const anchor = this.pendingAnchor;
      this.pendingAnchor = null;
      this.scrollToAnchor(anchor);
    }
  }

  get projectStatusView(): StatusView {
    return projectStatus(this.project);
  }

  depStatus(status: string): StatusView {
    return deploymentStatus(status);
  }

  /** Status shown in the deployment history; records that never ran read "Skipped". */
  depRowStatus(dep: any): StatusView {
    return deploymentNeverRan(dep) ? { label: 'Skipped', tone: 'neutral' } : deploymentStatus(dep?.status);
  }

  /** History table rows: skipped pushes only with the toggle on. */
  get historyDeployments(): any[] { return historyRows(this.allDeployments, this.showSkipped, deploymentNeverRan); }

  /** How many history rows are pushes that started nothing. */
  get skippedCount(): number { return this.allDeployments.filter((d) => deploymentNeverRan(d)).length; }

  /** A record that never ran has no image to roll back to or restart. */
  depNeverRan(dep: any): boolean {
    return deploymentNeverRan(dep);
  }

  /** The environment's current release; Rollback and Restart are offered on it only. */
  isCurrentDep(dep: any): boolean {
    return isCurrentDeployment(dep, this.allDeployments);
  }

  // ── Push webhook (Configuration) ──
  webhookStatus: any = null;
  webhookError = '';
  webhookBusy = false;

  get isGitlabRepo(): boolean {
    const url = String(this.project?.repositoryUrl || '').toLowerCase();
    return !!url && !/^(https:\/\/|git@)github\.com[/:]/.test(url);
  }

  get webhookText(): string {
    if (this.webhookBusy) return 'Checking…';
    if (this.webhookError) return this.webhookError;
    const s = this.webhookStatus;
    if (!s) return 'Not checked yet.';
    if (s.provider === 'github') {
      return s.registered ? 'The GitHub App covers this repository. Events arrive on its webhook.' : 'The GitHub App is not installed on this repository. Install it to receive pushes.';
    }
    if (!s.registered) return 'Not registered. Pushes will not start builds or previews.';
    if (!s.pushEvents || !s.mergeRequestEvents) return 'Registered, but some events are off. Register it again to fix this.';
    return 'Registered. Pushes and merge requests reach Cairn.';
  }

  async checkWebhook() {
    if (!this.project?.id) return;
    this.webhookBusy = true;
    this.webhookError = '';
    try {
      this.webhookStatus = await firstValueFrom(this.api.getWebhookStatus(this.project.id));
    } catch (err: any) {
      this.webhookStatus = null;
      this.webhookError = errorText(err, 'The webhook could not be checked. Try again.');
    } finally {
      this.webhookBusy = false;
    }
  }

  async registerWebhook() {
    if (!this.project?.id) return;
    this.webhookBusy = true;
    this.webhookError = '';
    try {
      this.webhookStatus = await firstValueFrom(this.api.registerWebhook(this.project.id));
      this.toast.ok(this.webhookStatus?.action === 'updated' ? 'Webhook updated' : 'Webhook registered');
    } catch (err: any) {
      this.webhookError = errorText(err, 'The webhook was not registered. Try again.');
    } finally {
      this.webhookBusy = false;
    }
  }

  /** Failure summary and Argo CD / pod reasons of a failed deployment. */
  depFailure(dep: any) { return deploymentFailure(dep); }

  /** "Argo CD auto-sync" for history rows recorded from Argo CD's own syncs. */
  depSource(dep: any) { return deploymentSourceLabel(dep); }

  /** The selected environment's saved deploy folder fills the form (empty keeps the current one). */
  onDeployEnvChange(check = true) {
    const env = this.project?.environments?.find((e: any) => e.id === this.deployDto.environmentId);
    this.deployDto.gitPath = env?.deployFolder || '';
    this.deployCheckErrors = [];
    this.deployFitWarning = '';
    if (check) void this.checkDeploy();
  }

  /** POST /projects/:id/deploy/validate; false when the deploy would be refused. */
  async checkDeploy(): Promise<boolean> {
    if (!this.project?.id || !this.deployDto.environmentId) return true;
    const local = deployFolderError(this.deployDto.gitPath);
    if (local) { this.deployCheckErrors = [`Deploy folder: ${local}`]; return false; }
    try {
      const result = await firstValueFrom(this.api.validateDeploy(this.project.id, {
        environmentId: this.deployDto.environmentId, gitPath: this.deployDto.gitPath.trim() || undefined,
      }));
      this.deployCheckErrors = deployCheckErrors(result);
      this.deployFitWarning = fitWarning(result) || '';
      return this.deployCheckErrors.length === 0;
    } catch {
      this.deployCheckErrors = [];
      this.deployFitWarning = '';
      return true; // POST /deploy checks again
    }
  }

  /** Newest live deployment for an environment (else the newest attempt). */
  envCurrent(environmentId: string): any | null {
    return currentDeployment(this.deployments, environmentId);
  }

  get appUrl(): string | null {
    const d = String(this.project?.domain || '').trim();
    if (!d) return null;
    return /^https?:\/\//.test(d) ? d : `https://${d}`;
  }

  get repoHref(): string | null {
    const url = String(this.project?.repositoryUrl || '').trim();
    return /^https?:\/\//.test(url) ? url.replace(/\.git$/, '') : null;
  }

  /** `owner/repo` for the header line, or the URL without the scheme. */
  get repoLabel(): string {
    const href = this.repoHref || '';
    return href.replace(/^https?:\/\/(www\.)?(github\.com|gitlab\.com)\//, '').replace(/^https?:\/\//, '');
  }

  dbTypeLabel(t: string): string {
    const map: Record<string, string> = { postgres: 'PostgreSQL', mongo: 'MongoDB', redis: 'Redis', mysql: 'MySQL' };
    return map[String(t || '').toLowerCase()] || String(t || 'Unknown');
  }

  /** Header "Deploy": open the Deployments section and bring the deploy form into view. */
  openDeployForm() {
    this.switchSection('deployments');
    this.scrollToAnchor('deploy-form', true);
  }

  private scrollToAnchor(id: string, focus = false) {
    setTimeout(() => {
      const el = typeof document !== 'undefined' ? document.getElementById(id) : null;
      if (!el) return;
      el.scrollIntoView?.({ behavior: 'smooth', block: 'start' });
      if (focus) el.querySelector<HTMLElement>('select, input')?.focus({ preventScroll: true });
    });
  }

  /** Global admin and devops pass every project check (requireProjectAccess). */
  get isGlobalProjectAdmin(): boolean {
    return this.role === 'admin' || this.role === 'devops';
  }

  /** Project role devops or owner (requireProjectAccess with ProjectAccessRole.DEVOPS). */
  private get hasProjectDevopsRole(): boolean {
    return this.myProjectRole === 'owner' || this.myProjectRole === 'devops';
  }

  /** SDK token list: GET /projects/:id/tokens needs project devops/owner, or global admin/devops. */
  get canListSdkTokens(): boolean {
    return this.isGlobalProjectAdmin || this.hasProjectDevopsRole;
  }

  /**
   * SDK token create and revoke: the API needs the global role admin, devops or tech_lead, and
   * project access at devops level (global admin/devops always have it).
   */
  get canCreateSdkTokens(): boolean {
    return this.isGlobalProjectAdmin || (this.role === 'tech_lead' && this.hasProjectDevopsRole);
  }

  /** Same rule as create: whoever can mint an SDK token can revoke it. */
  get canRevokeSdkTokens(): boolean {
    return this.canCreateSdkTokens;
  }

  /** Environment secrets and deploy folders panels: unchanged role rule. */
  get canManageProjectConfig(): boolean {
    return this.isGlobalProjectAdmin || this.role === 'tech_lead';
  }

  /** Keep the active tab visible in the horizontally scrolling tab bar. */
  scrollActiveTabIntoView() {
    setTimeout(() => {
      const bar = this.tabBar?.nativeElement;
      const active = bar?.querySelector<HTMLElement>('.active');
      if (!bar || !active) return;
      const left = active.offsetLeft; // .subnav is position:relative here (the offsetParent)
      const right = left + active.offsetWidth;
      if (left < bar.scrollLeft) bar.scrollLeft = Math.max(0, left - 16);
      else if (right > bar.scrollLeft + bar.clientWidth) bar.scrollLeft = right - bar.clientWidth + 16;
    });
  }

  switchSection(section: ProjectSection) {
    const changed = section !== this.section;
    const leavingMonitoring = changed && this.section === 'monitoring';
    this.section = section;
    if (changed) {
      const extra: Record<string, string | null> = leavingMonitoring ? Object.fromEntries(MONITORING_PARAMS.map((k) => [k, null])) : {};
      if (section === 'monitoring') extra['view'] = this.monitoringView;
      this.writeTabParam(section, extra);
    }
    this.scrollActiveTabIntoView();
    if (section === 'overview' || section === 'deployments') this.loadDeployments();
    if (section === 'deployments') this.loadArgoStatus();
    if (section === 'monitoring') this.loadMonitoringData();
    if (section === 'data') this.loadBackups();
    if (section === 'settings') this.loadMembers();
  }

  formatBytes(bytes: number): string {
    if (bytes === 0) return '0 Bytes';
    const k = 1024;
    const sizes = ['Bytes', 'KB', 'MB', 'GB'];
    const i = Math.floor(Math.log(bytes) / Math.log(k));
    return parseFloat((bytes / Math.pow(k, i)).toFixed(2)) + ' ' + sizes[i];
  }
}
