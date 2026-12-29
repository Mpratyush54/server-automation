import { Injectable } from '@angular/core';
import { HttpClient } from '@angular/common/http';
import { Observable } from 'rxjs';
import type {
  AlertDto, ApiMetricsDto, BackupOverview, BootstrapStatusDto, ClusterCapacityDto, ContainerLogsDto, CreatedSdkTokenDto,
  DeploymentDto, DeployResponse, DnsChecklistDto, EmailSettingsDto, EnvironmentAutoscalingDto, EnvironmentCertificatesDto,
  EnvironmentDomainDto, EnvironmentEventsDto, EnvironmentPodsDto, FleetUsageDto, HeartbeatAggregateDto, HeartbeatDto,
  IntegrationSettingsDto, LogSearchDto, ProjectBackupCoverage, ProjectDetailDto, ProjectListItemDto, ProjectMemberDto,
  ProjectUsageDto, RestartResponse, RollbackResponse, SdkTokenDto, ServiceRegistrationDto, SuccessMessage, TemplateContentDto,
  UsageQuotaDto,
} from '../contracts';

@Injectable({ providedIn: 'root' })
export class ApiService {
  private base = '/api';

  constructor(private http: HttpClient) {}

  getBackupStatus(): Observable<BackupOverview> { return this.http.get<BackupOverview>(`${this.base}/settings/backups`); }
  getLicense(): Observable<any> { return this.http.get(`${this.base}/license`); }

  // Projects
  getProjects(): Observable<ProjectListItemDto[]> { return this.http.get<ProjectListItemDto[]>(`${this.base}/projects`); }
  getProject(id: string): Observable<ProjectDetailDto> { return this.http.get<ProjectDetailDto>(`${this.base}/projects/${id}`); }
  createProject(data: any): Observable<any> { return this.http.post(`${this.base}/projects`, data); }
  updateProject(id: string, data: any): Observable<any> { return this.http.put(`${this.base}/projects/${id}`, data); }
  /** Starts deleting the project in the background (needs the exact name and a recent step-up). */
  deleteProject(id: string, body: { confirmName: string; deleteDatabases?: boolean }): Observable<any> {
    return this.http.delete(`${this.base}/projects/${id}`, { body });
  }
  getProjectDeletion(id: string): Observable<any> { return this.http.get(`${this.base}/projects/${id}/deletion`); }
  getProjectMembers(projectId: string): Observable<ProjectMemberDto[]> { return this.http.get<ProjectMemberDto[]>(`${this.base}/projects/${projectId}/members`); }
  addProjectMember(projectId: string, data: { email?: string; userId?: string; role: string }): Observable<any> {
    return this.http.post(`${this.base}/projects/${projectId}/members`, data);
  }
  updateProjectMember(projectId: string, memberId: string, role: string): Observable<any> {
    return this.http.put(`${this.base}/projects/${projectId}/members/${memberId}`, { role });
  }
  removeProjectMember(projectId: string, memberId: string): Observable<any> {
    return this.http.delete(`${this.base}/projects/${projectId}/members/${memberId}`);
  }

  // Deployments
  getEnvironmentAutoscaling(projectId: string, environmentId: string): Observable<EnvironmentAutoscalingDto> {
    return this.http.get<EnvironmentAutoscalingDto>(`${this.base}/projects/${projectId}/environments/${environmentId}/autoscaling`);
  }
  putEnvironmentAutoscaling(projectId: string, environmentId: string, settings: any): Observable<EnvironmentAutoscalingDto> {
    return this.http.put<EnvironmentAutoscalingDto>(`${this.base}/projects/${projectId}/environments/${environmentId}/autoscaling`, settings);
  }
  // Container CPU/memory and runtime status of one environment
  getEnvironmentResources(projectId: string, environmentId: string): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/environments/${environmentId}/resources`);
  }
  putEnvironmentResources(projectId: string, environmentId: string, resources: any): Observable<any> {
    return this.http.put(`${this.base}/projects/${projectId}/environments/${environmentId}/resources`, resources);
  }
  resetEnvironmentResources(projectId: string, environmentId: string): Observable<any> {
    return this.http.delete(`${this.base}/projects/${projectId}/environments/${environmentId}/resources`);
  }
  /** Checks CPU/memory without saving: `quotaError` and the cluster fit warning (`capacity`). */
  validateEnvironmentResources(projectId: string, environmentId: string, resources: any): Observable<any> {
    return this.http.post(`${this.base}/projects/${projectId}/environments/${environmentId}/resources/validate`, resources);
  }
  /** Checks autoscaling without saving: `quotaError` and whether the maximum fits the cluster. */
  validateEnvironmentAutoscaling(projectId: string, environmentId: string, settings: any): Observable<any> {
    return this.http.post(`${this.base}/projects/${projectId}/environments/${environmentId}/autoscaling/validate`, settings);
  }
  /** CPU/memory the servers can hand out vs reserved, and pods waiting for room. */
  getClusterCapacity(): Observable<ClusterCapacityDto> { return this.http.get<ClusterCapacityDto>(`${this.base}/cluster/capacity`); }
  getEnvironmentPods(projectId: string, environmentId: string): Observable<EnvironmentPodsDto> {
    return this.http.get<EnvironmentPodsDto>(`${this.base}/projects/${projectId}/environments/${environmentId}/pods`);
  }
  getEnvironmentEvents(projectId: string, environmentId: string, filter: { object?: string; type?: string } = {}): Observable<EnvironmentEventsDto> {
    const params: Record<string, string> = {};
    if (filter.object) params['object'] = filter.object;
    if (filter.type) params['type'] = filter.type;
    return this.http.get<EnvironmentEventsDto>(`${this.base}/projects/${projectId}/environments/${environmentId}/events`, { params });
  }
  getContainerLogs(projectId: string, environmentId: string, pod: string, opts: { container?: string; previous?: boolean; tailLines?: number } = {}): Observable<ContainerLogsDto> {
    const params: Record<string, string> = {};
    if (opts.container) params['container'] = opts.container;
    if (opts.previous) params['previous'] = 'true';
    if (opts.tailLines) params['tailLines'] = String(opts.tailLines);
    return this.http.get<ContainerLogsDto>(`${this.base}/projects/${projectId}/environments/${environmentId}/pods/${encodeURIComponent(pod)}/logs`, { params });
  }
  getEnvironmentVariableStatus(projectId: string, environmentId: string): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/environments/${environmentId}/env-status`);
  }
  deploy(data: any): Observable<DeployResponse> { return this.http.post<DeployResponse>(`${this.base}/deploy`, data); }
  /** Deploy form pre-check: deploy folder and hosts other environments own. */
  validateDeploy(projectId: string, body: { environmentId: string; gitPath?: string }): Observable<any> {
    return this.http.post(`${this.base}/projects/${projectId}/deploy/validate`, body);
  }
  setEnvironmentDeployFolder(projectId: string, environmentId: string, deployFolder: string | null): Observable<any> {
    return this.http.put(`${this.base}/projects/${projectId}/environments/${environmentId}/deploy-folder`, { deployFolder });
  }
  /** Custom domain per environment; 409 dns_not_ready until DNS points here, unless confirmDns. */
  setEnvironmentDomain(projectId: string, environmentId: string, customDomain: string | null, confirmDns = false): Observable<EnvironmentDomainDto> {
    return this.http.put<EnvironmentDomainDto>(`${this.base}/projects/${projectId}/environments/${environmentId}/domain`, { customDomain, ...(confirmDns ? { confirmDns: true } : {}) });
  }
  getEnvironmentCertificates(projectId: string, environmentId: string): Observable<EnvironmentCertificatesDto> {
    return this.http.get<EnvironmentCertificatesDto>(`${this.base}/projects/${projectId}/environments/${environmentId}/certificates`);
  }
  /** "Records to add": every DNS record this install needs, with the last live check. */
  getDnsRecords(): Observable<DnsChecklistDto> { return this.http.get<DnsChecklistDto>(`${this.base}/dns/records`); }
  recheckDnsRecords(): Observable<DnsChecklistDto> { return this.http.post<DnsChecklistDto>(`${this.base}/dns/records/check`, {}); }
  rollback(data: any): Observable<RollbackResponse> { return this.http.post<RollbackResponse>(`${this.base}/rollback`, { reason: 'Manual rollback from deployment view', ...data }, { headers: { 'Idempotency-Key': crypto.randomUUID() } }); }
  restartDeployment(id: string): Observable<RestartResponse> { return this.http.post<RestartResponse>(`${this.base}/deployments/${id}/restart`, {}); }
  // Run command: one-off commands in an app's container, with history
  getCommandTargets(projectId: string, environmentId: string): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/environments/${environmentId}/commands/targets`);
  }
  getCommandRuns(projectId: string, environmentId: string): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/environments/${environmentId}/commands`);
  }
  getCommandRun(projectId: string, environmentId: string, runId: string): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/environments/${environmentId}/commands/${runId}`);
  }
  runCommand(projectId: string, environmentId: string, body: any): Observable<any> {
    return this.http.post(`${this.base}/projects/${projectId}/environments/${environmentId}/commands`, body);
  }
  cancelCommandRun(projectId: string, environmentId: string, runId: string): Observable<any> {
    return this.http.post(`${this.base}/projects/${projectId}/environments/${environmentId}/commands/${runId}/cancel`, {});
  }
  /** Deploy history; `includeSkipped` adds the pushes that started nothing (hidden by default). */
  getProjectDeployments(projectId: string, opts: { includeSkipped?: boolean } = {}): Observable<DeploymentDto[]> {
    return opts.includeSkipped
      ? this.http.get<DeploymentDto[]>(`${this.base}/deployments/${projectId}`, { params: { includeSkipped: 'true' } })
      : this.http.get<DeploymentDto[]>(`${this.base}/deployments/${projectId}`);
  }
  getDeployment(id: string): Observable<any> { return this.http.get(`${this.base}/deployments/${id}`); }
  terminateDeployment(id: string): Observable<DeploymentDto> { return this.http.post<DeploymentDto>(`${this.base}/deployments/${id}/terminate`, {}); }

  // SDK
  /** Services the SDKs registered, in projects the caller may see. */
  getServiceRegistrations(): Observable<ServiceRegistrationDto[]> { return this.http.get<ServiceRegistrationDto[]>(`${this.base}/sdk/registrations`); }
  registerService(data: any): Observable<any> { return this.http.post(`${this.base}/sdk/register`, data); }
  sendHeartbeat(data: any): Observable<any> { return this.http.post(`${this.base}/sdk/heartbeat`, data); }
  getSdkConfig(projectId: string, envId?: string): Observable<any> { return this.http.get(`${this.base}/sdk/config`, { params: { projectId, ...(envId ? { environmentId: envId } : {}) } }); }
  getDbCredentials(projectId: string, dbTypes: string): Observable<any> { return this.http.get(`${this.base}/sdk/db-credentials`, { params: { projectId, dbTypes } }); }

  // Metrics
  getMetrics(projectId: string, serviceName?: string): Observable<HeartbeatDto[]> { return this.http.get<HeartbeatDto[]>(`${this.base}/metrics`, { params: { projectId, ...(serviceName ? { serviceName } : {}) } }); }
  getAggregatedMetrics(projectId: string): Observable<HeartbeatAggregateDto> { return this.http.get<HeartbeatAggregateDto>(`${this.base}/metrics/aggregated`, { params: { projectId } }); }
  getObservabilityStatus(): Observable<any> { return this.http.get(`${this.base}/observability/status`); } // #48

  // Logs
  searchLogs(params: any): Observable<LogSearchDto> { return this.http.get<LogSearchDto>(`${this.base}/logs/search`, { params }); }

  // Config
  getConfig(projectId: string, envId?: string): Observable<any> { return this.http.get(`${this.base}/config`, { params: { projectId, ...(envId ? { environmentId: envId } : {}) } }); }
  setConfig(data: any): Observable<any> { return this.http.post(`${this.base}/config`, data); }
  deleteConfig(projectId: string, key: string): Observable<any> { return this.http.delete(`${this.base}/config`, { params: { projectId, key } }); }
  setFeatureFlag(data: any): Observable<any> { return this.http.post(`${this.base}/config/feature-flags`, data); }

  // Environment tab (#29): merged plain config + secrets; reveal stays on revealSecret()
  getEnvironmentVars(projectId: string, environmentId?: string): Observable<any> { return this.http.get(`${this.base}/projects/${projectId}/environment`, { params: environmentId !== undefined ? { environmentId } : {} }); }
  setEnvironmentVar(projectId: string, key: string, data: { environmentId: string | null; value?: string; secret: boolean }): Observable<any> { return this.http.put(`${this.base}/projects/${projectId}/environment/${encodeURIComponent(key)}`, data); }
  deleteEnvironmentVar(projectId: string, key: string, type: 'plain' | 'secret', environmentId: string | null): Observable<any> { return this.http.delete(`${this.base}/projects/${projectId}/environment/${encodeURIComponent(key)}`, { params: { type, ...(environmentId ? { environmentId } : {}) } }); }

  // Secrets
  getSecrets(projectId: string): Observable<any> { return this.http.get(`${this.base}/projects/${projectId}/secrets`); }
  revealSecret(projectId: string, data: { environmentId: string | null; key: string }): Observable<any> { return this.http.post(`${this.base}/projects/${projectId}/secrets/reveal`, data); }
  createOrUpdateSecret(projectId: string, data: { key: string; value: string; environmentId: string | null }): Observable<any> { return this.http.post(`${this.base}/projects/${projectId}/secrets`, data); }
  deleteSecret(projectId: string, secretId: string): Observable<any> { return this.http.delete(`${this.base}/projects/${projectId}/secrets/${secretId}`); }
  exportSecrets(projectId: string, environmentId: string): Observable<any> { return this.http.get(`${this.base}/projects/${projectId}/secrets/export/${environmentId}`); }
  bulkImportSecrets(projectId: string, data: { environmentId: string | null; secrets: { key: string; value: any }[] }): Observable<any> { return this.http.post(`${this.base}/projects/${projectId}/secrets/bulk`, data); }
  getSecretVersions(projectId: string, secretId: string): Observable<any> { return this.http.get(`${this.base}/projects/${projectId}/secrets/${secretId}/versions`); }
  rollbackSecret(projectId: string, secretId: string, version: number): Observable<any> { return this.http.post(`${this.base}/projects/${projectId}/secrets/${secretId}/rollback/${version}`, {}); }

  // Storage
  getUploadUrl(data: any): Observable<any> { return this.http.post(`${this.base}/storage/upload-url`, data); }
  deleteFile(fileId: string): Observable<any> { return this.http.post(`${this.base}/storage/delete`, { fileId }); }
  getFile(id: string): Observable<any> { return this.http.get(`${this.base}/storage/file/${id}`); }
  /** The file's bytes, sent with the sign-in header (a plain link would get 401). */
  downloadFile(id: string): Observable<Blob> { return this.http.get(`${this.base}/storage/file/${encodeURIComponent(id)}`, { responseType: 'blob' }); }
  getProjectFiles(projectId: string): Observable<any> { return this.http.get(`${this.base}/storage/project/${projectId}`); }
  getStorageAnalytics(projectId: string): Observable<any> { return this.http.get(`${this.base}/storage/analytics/${projectId}`); }

  // Usage metering (#57)
  getProjectUsage(projectId: string, from?: string, to?: string): Observable<ProjectUsageDto> {
    const params: Record<string, string> = {};
    if (from) params['from'] = from;
    if (to) params['to'] = to;
    return this.http.get<ProjectUsageDto>(`${this.base}/projects/${projectId}/usage`, { params });
  }
  exportProjectUsageCsv(projectId: string, from?: string, to?: string): Observable<Blob> {
    const params: Record<string, string> = {};
    if (from) params['from'] = from;
    if (to) params['to'] = to;
    return this.http.get(`${this.base}/projects/${projectId}/usage/export.csv`, { params, responseType: 'blob' });
  }
  getProjectUsageQuota(projectId: string): Observable<UsageQuotaDto> {
    return this.http.get<UsageQuotaDto>(`${this.base}/projects/${projectId}/usage/quota`);
  }
  updateProjectUsageQuota(projectId: string, data: any): Observable<UsageQuotaDto> {
    return this.http.put<UsageQuotaDto>(`${this.base}/projects/${projectId}/usage/quota`, data);
  }
  getFleetUsage(from?: string, to?: string): Observable<FleetUsageDto> {
    const params: Record<string, string> = {};
    if (from) params['from'] = from;
    if (to) params['to'] = to;
    return this.http.get<FleetUsageDto>(`${this.base}/usage`, { params });
  }
  exportFleetUsageCsv(from?: string, to?: string): Observable<Blob> {
    const params: Record<string, string> = {};
    if (from) params['from'] = from;
    if (to) params['to'] = to;
    return this.http.get(`${this.base}/usage/export.csv`, { params, responseType: 'blob' });
  }
  getUsageSettings(): Observable<any> { return this.http.get(`${this.base}/usage/settings`); }
  updateUsageSettings(data: any): Observable<any> { return this.http.put(`${this.base}/usage/settings`, data); }

  // Bootstrap & Kubernetes
  bootstrapInit(data: any): Observable<any> { return this.http.post(`${this.base}/bootstrap/init`, data); }
  getBootstrapStatus(): Observable<BootstrapStatusDto> { return this.http.get<BootstrapStatusDto>(`${this.base}/bootstrap/status`); }
  getNodes(): Observable<any> { return this.http.get(`${this.base}/bootstrap/nodes`); }
  getNodeMetrics(): Observable<any> { return this.http.get(`${this.base}/bootstrap/node-metrics`); }
  getBootstrapHistory(): Observable<any> { return this.http.get(`${this.base}/bootstrap/history`); }
  getNamespaces(): Observable<any> { return this.http.get(`${this.base}/bootstrap/namespaces`); }
  getPods(namespace?: string): Observable<any> { return this.http.get(`${this.base}/bootstrap/pods`, { params: namespace ? { namespace } : {} }); }
  getPodLogs(namespace: string, name: string): Observable<any> { return this.http.get(`${this.base}/bootstrap/pods/${namespace}/${name}/logs`); }
  deletePod(namespace: string, name: string): Observable<any> { return this.http.delete(`${this.base}/bootstrap/pods/${namespace}/${name}`); }

  // SDK Project Tokens
  getProjectTokens(projectId: string): Observable<SdkTokenDto[]> { return this.http.get<SdkTokenDto[]>(`${this.base}/projects/${projectId}/tokens`); }
  createProjectToken(projectId: string, name: string, kind: 'server' | 'browser' = 'server'): Observable<CreatedSdkTokenDto> { return this.http.post<CreatedSdkTokenDto>(`${this.base}/projects/${projectId}/tokens`, { name, kind }); }
  deleteProjectToken(projectId: string, tokenId: string): Observable<SuccessMessage> { return this.http.delete<SuccessMessage>(`${this.base}/projects/${projectId}/tokens/${tokenId}`); }
  // Per-environment secrets: registry pull credential (cairn-registry) and the cairn-sdk token.
  getRegistryCredential(projectId: string): Observable<any> { return this.http.get(`${this.base}/projects/${projectId}/registry-credential`); }
  saveRegistryCredential(projectId: string, data: { registryHost: string; username: string; token?: string; extraSecretNames?: string | string[] }): Observable<any> {
    return this.http.put(`${this.base}/projects/${projectId}/registry-credential`, data);
  }
  deleteRegistryCredential(projectId: string): Observable<any> { return this.http.delete(`${this.base}/projects/${projectId}/registry-credential`); }
  rotateEnvironmentSdkSecret(projectId: string, environmentId: string): Observable<any> {
    return this.http.post(`${this.base}/projects/${projectId}/environments/${environmentId}/sdk-secret/rotate`, {});
  }
  // Moving from hand-made Secrets to the ones Cairn manages (found from the workloads only).
  getSecretMigration(projectId: string, environmentId: string): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/environments/${environmentId}/secret-migration`);
  }
  adoptRegistryAliases(projectId: string, names: string[], dryRun: boolean): Observable<any> {
    return this.http.post(`${this.base}/projects/${projectId}/secret-migration/adopt-aliases`, { names, dryRun });
  }
  getArgoCDStatus(projectId: string, env?: string): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/argocd-status`, env ? { params: { env } } : {});
  }
  getProjectGitBranches(projectId: string): Observable<any> { return this.http.get(`${this.base}/projects/${projectId}/git/branches`); }
  getProjectGitCommits(projectId: string, branch: string, limit = 20): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/git/commits`, { params: { branch, limit: String(limit) } });
  }
  getProjectGitReleases(projectId: string, limit = 10): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/git/releases`, { params: { limit: String(limit) } });
  }

  // API Metrics (from Node.js SDK middleware)
  getApiMetrics(projectId: string, environment?: string): Observable<ApiMetricsDto> {
    return this.http.get<ApiMetricsDto>(`${this.base}/sdk/api-metrics`, { params: { projectId, ...(environment ? { environment } : {}) } });
  }

  // Database Provisioning
  provisionDatabase(projectId: string, environment: string): Observable<any> { return this.http.post(`${this.base}/projects/${projectId}/databases/provision`, { environment }); }
  /** Whether the project's databases are in the nightly backup and point-in-time recovery (project viewers). */
  getProjectBackupCoverage(projectId: string): Observable<ProjectBackupCoverage> { return this.http.get<ProjectBackupCoverage>(`${this.base}/projects/${projectId}/backups/coverage`); }
  getDbBackups(projectId: string, dbName?: string): Observable<any> {
    return this.http.get(`${this.base}/projects/${projectId}/databases/backups`, { params: dbName ? { dbName } : {} });
  }
  triggerBackup(projectId: string, dbName: string): Observable<any> { return this.http.post(`${this.base}/projects/${projectId}/databases/backup`, { dbName }); }
  restoreBackup(projectId: string, _dbId: string, backupId: string): Observable<any> { return this.http.post(`${this.base}/projects/${projectId}/databases/backups/${backupId}/restore`, {}); }

  // Settings -> Email (admin) and own notification preferences
  getEmailSettings(): Observable<EmailSettingsDto> { return this.http.get<EmailSettingsDto>(`${this.base}/settings/email`); }
  saveEmailSettings(data: any): Observable<any> { return this.http.put(`${this.base}/settings/email`, data); }
  removeEmailSettings(): Observable<any> { return this.http.delete(`${this.base}/settings/email`); }
  sendTestEmail(): Observable<any> { return this.http.post(`${this.base}/settings/email/test`, {}); }
  getNotificationPrefs(): Observable<any> { return this.http.get(`${this.base}/users/me/notification-prefs`); }
  saveNotificationPrefs(prefs: Record<string, boolean>): Observable<any> { return this.http.put(`${this.base}/users/me/notification-prefs`, prefs); }

  // Storage Settings
  getStorageProviders(): Observable<any> { return this.http.get(`${this.base}/settings/storage`); }
  createStorageProvider(data: any): Observable<any> { return this.http.post(`${this.base}/settings/storage`, data); }
  testStorageProvider(id: string): Observable<any> { return this.http.post(`${this.base}/settings/storage/${id}/test`, {}); }
  setDefaultStorage(id: string): Observable<any> { return this.http.patch(`${this.base}/settings/storage/${id}/set-default`, {}); }
  deleteStorageProvider(id: string): Observable<any> { return this.http.delete(`${this.base}/settings/storage/${id}`); }

  getAuthProviders(): Observable<any> { return this.http.get(`${this.base}/auth/providers`); }
  getIntegrations(): Observable<IntegrationSettingsDto> { return this.http.get<IntegrationSettingsDto>(`${this.base}/settings/integrations`); }
  saveIntegrations(data: any): Observable<any> { return this.http.put(`${this.base}/settings/integrations`, data); }
  rotateSecrets(confirm: string, idempotencyKey?: string): Observable<any> {
    const headers: Record<string, string> = idempotencyKey ? { 'Idempotency-Key': idempotencyKey } : {};
    return this.http.post(`${this.base}/settings/rotate-secrets`, { confirm }, { headers });
  }

  // Multi-step operations (deploys, secret rotation, DB provisioning)
  getOperation(id: string): Observable<any> { return this.http.get(`${this.base}/operations/${id}`); }
  listOperations(params: { projectId?: string; type?: string; limit?: number } = {}): Observable<any> {
    const q: Record<string, string> = {};
    if (params.projectId) q['projectId'] = params.projectId;
    if (params.type) q['type'] = params.type;
    if (params.limit) q['limit'] = String(params.limit);
    return this.http.get(`${this.base}/operations`, { params: q });
  }

  getNotifications(unread = false): Observable<any> {
    return this.http.get(`${this.base}/notifications`, { params: unread ? { unread: 'true' } : {} });
  }
  markNotificationRead(id: string): Observable<any> { return this.http.post(`${this.base}/notifications/${id}/read`, {}); }
  markAllNotificationsRead(): Observable<any> { return this.http.post(`${this.base}/notifications/read-all`, {}); }

  getMe(): Observable<any> { return this.http.get(`${this.base}/users/me`); }
  updateMe(data: any): Observable<any> { return this.http.patch(`${this.base}/users/me`, data); }
  setPassword(data: { currentPassword?: string; newPassword: string }): Observable<any> {
    return this.http.post(`${this.base}/auth/set-password`, data);
  }

  // Privacy / GDPR (#47)
  getProjectPrivacy(projectId: string): Observable<any> { return this.http.get(`${this.base}/projects/${projectId}/privacy`); }
  updateProjectPrivacyScrubbing(projectId: string, data: { scrubIps?: boolean; rules?: any[] }): Observable<any> {
    return this.http.put(`${this.base}/projects/${projectId}/privacy/scrubbing`, data);
  }
  updateProjectPrivacyRetention(projectId: string, data: Record<string, number | null>): Observable<any> {
    return this.http.put(`${this.base}/projects/${projectId}/privacy/retention`, data);
  }
  updateProjectPrivacyConsentDefaults(projectId: string, data: { replay?: boolean; analytics?: boolean }): Observable<any> {
    return this.http.put(`${this.base}/projects/${projectId}/privacy/consent-defaults`, data);
  }
  gdprDelete(projectId: string, data: { userId?: string; sessionId?: string; email?: string }): Observable<any> {
    return this.http.post(`${this.base}/projects/${projectId}/privacy/gdpr-delete`, data);
  }

  // AI agents (MCP). Tokens and commands are platform-wide, not per project.
  getAgentTokens(): Observable<any> { return this.http.get(`${this.base}/agent-tokens`); }
  createAgentToken(data: { name: string; scopes?: string[]; expiresAt?: string | null }): Observable<any> {
    return this.http.post(`${this.base}/agent-tokens`, data);
  }
  revokeAgentToken(id: string): Observable<any> { return this.http.delete(`${this.base}/agent-tokens/${id}`); }
  getPendingAgentCommands(): Observable<any> { return this.http.get(`${this.base}/agent/commands/pending`); }
  approveAgentCommand(id: string): Observable<any> { return this.http.post(`${this.base}/agent/commands/${id}/approve`, {}); }
  rejectAgentCommand(id: string, reason?: string): Observable<any> {
    return this.http.post(`${this.base}/agent/commands/${id}/reject`, reason ? { reason } : {});
  }
  // Typed agent actions (deploy, rollback, variables, deploy folder, autoscaling) waiting for a person.
  getPendingAgentActions(): Observable<any> { return this.http.get(`${this.base}/agent/actions/pending`); }
  getAgentPendingCount(): Observable<any> { return this.http.get(`${this.base}/agent/pending-count`); }
  // Personal agent tokens: every signed-in person manages their own.
  getMyAgentTokens(): Observable<any> { return this.http.get(`${this.base}/agent-tokens/mine`); }
  createMyAgentToken(data: { name: string; scopes?: string[]; expiresInDays?: number }): Observable<any> {
    return this.http.post(`${this.base}/agent-tokens/mine`, data);
  }
  revokeMyAgentToken(id: string): Observable<any> { return this.http.delete(`${this.base}/agent-tokens/mine/${id}`); }
  approveAgentAction(id: string): Observable<any> { return this.http.post(`${this.base}/agent/actions/${id}/approve`, {}); }
  rejectAgentAction(id: string, reason?: string): Observable<any> {
    return this.http.post(`${this.base}/agent/actions/${id}/reject`, reason ? { reason } : {});
  }
  // Connected AI assistants (remote MCP, #193): own connections; admins and devops see all.
  getMcpConnections(): Observable<any> { return this.http.get(`${this.base}/mcp/connections`); }
  disconnectMcpConnection(id: string): Observable<any> { return this.http.delete(`${this.base}/mcp/connections/${id}`); }

  // Bug Reporting
  submitBugReport(data: any): Observable<any> { return this.http.post(`${this.base}/sdk/bug-report`, data); }

  // CI/CD
  getGitlabCiYml(projectName: string, stack: string): Observable<TemplateContentDto> { return this.http.get<TemplateContentDto>(`${this.base}/cicd/gitlab-ci`, { params: { projectName, stack } }); }
  getDockerfile(stack: string): Observable<TemplateContentDto> { return this.http.get<TemplateContentDto>(`${this.base}/cicd/dockerfile`, { params: { stack } }); }
  getHelmChart(projectName: string, stack: string): Observable<TemplateContentDto> { return this.http.get<TemplateContentDto>(`${this.base}/cicd/helm`, { params: { projectName, stack } }); }
  getK8sManifests(projectName: string): Observable<TemplateContentDto> { return this.http.get<TemplateContentDto>(`${this.base}/cicd/kubernetes`, { params: { projectName } }); }

  // Alerts
  getAlerts(projectId?: string): Observable<AlertDto[]> { return this.http.get<AlertDto[]>(`${this.base}/alerts`, { params: projectId ? { projectId } : {} }); }
  createAlert(data: any): Observable<any> { return this.http.post(`${this.base}/alerts`, data); }
  updateAlert(id: string, data: any): Observable<any> { return this.http.put(`${this.base}/alerts/${id}`, data); }
  deleteAlert(id: string): Observable<any> { return this.http.delete(`${this.base}/alerts/${id}`); }
  evaluateAlerts(projectId: string, metrics: any): Observable<any> { return this.http.post(`${this.base}/alerts/evaluate`, { projectId, metrics }); }

  // DB Connections
  getDbConnections(projectId?: string): Observable<any> { return this.http.get(`${this.base}/db-connections`, { params: projectId ? { projectId } : {} }); }
  createDbConnection(data: any): Observable<any> { return this.http.post(`${this.base}/db-connections`, data); }
  testDbConnection(id: string): Observable<any> { return this.http.post(`${this.base}/db-connections/${id}/test`, {}); }
  deleteDbConnection(id: string): Observable<any> { return this.http.delete(`${this.base}/db-connections/${id}`); }

  // Platform / Version
  getPlatformVersion(): Observable<any> { return this.http.get(`${this.base}/platform/version`); }

  // Authentication & Users
  login(email: string, password: string): Observable<any> { return this.http.post(`${this.base}/auth/login`, { email, password }); }
  getUsers(): Observable<any> { return this.http.get(`${this.base}/users`); }
  createUser(data: any): Observable<any> { return this.http.post(`${this.base}/users`, data); }
  updateUser(id: string, data: any): Observable<any> { return this.http.put(`${this.base}/users/${id}`, data); }
  deleteUser(id: string): Observable<any> { return this.http.delete(`${this.base}/users/${id}`); }
}
