/**
 * Error codes the API sends to people (the portal), as `{ error: '<code>' }`, `{ code: '<code>' }`
 * or `readonly code = '<code>'` on an error class.
 *
 * The portal turns each one into a plain sentence (platform/portal/src/app/shared/error-messages.ts)
 * and never shows the bare code. tests/unit/lib/error-codes.test.ts scans the source: a new code
 * fails the test until it is listed here and has a portal message.
 */
export const API_ERROR_CODES = [
  // Sign-in, MFA and step-up
  'auth_unavailable',
  'step_up_required',
  'mfa_enrollment_required',
  'mfa_not_enrolled',
  'mfa_required_by_policy',
  'mfa_unavailable',
  'invalid_code',
  'invalid_challenge',
  'too_many_attempts',
  'already_enabled',
  'no_pending_enrollment',
  'not_enrolled',
  'current_password_incorrect',
  'account_inactive',
  // Approvals
  'four_eyes_required',
  'approver_role',
  // Projects
  'project_name_taken',
  'project_name_deleting',
  'project_deleting',
  'project_already_deleted',
  'repository_in_use',
  'confirm_name_mismatch',
  'last_owner',
  // Deploys and hosts
  'invalid_deploy_folder',
  'host_conflict',
  'rollback_target_unpinned',
  // Git webhooks
  'gitlab_hook_not_configured',
  'gitlab_hook_failed',
  'gitlab_repository_unsupported',
  // Domains and DNS
  'invalid_domain',
  'invalid_custom_domain',
  'preview_custom_domain',
  'reserved_domain',
  'dns_not_ready',
  // E-mail settings
  'smtp_password_required',
  // Databases
  'unknown_environment',
  // Server (host) operations and backups
  'host_operations_disabled',
  'HOST_OPERATION_RUNNING',
  'BACKUP_KEY_EXISTS',
  // Locks and retries
  'OPERATION_IN_PROGRESS',
  'IDEMPOTENCY_KEY_REUSED',
  'IDEMPOTENCY_IN_PROGRESS',
  // Object storage
  'presign_unsupported',
  // Observability
  'observability_disabled',
  'invalid_query',
  // Audit log
  'invalid_cursor',
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/**
 * OAuth 2.0 / MCP protocol answers (RFC 6749, 6750, 7591, 8707). They go to OAuth and MCP clients,
 * which act on the code itself, so they are not part of the portal's message map.
 */
export const OAUTH_PROTOCOL_CODES = [
  'invalid_request',
  'invalid_client',
  'invalid_client_metadata',
  'invalid_redirect_uri',
  'invalid_grant',
  'invalid_scope',
  'invalid_target',
  'invalid_token',
  'unauthorized_client',
  'unsupported_grant_type',
  'unsupported_response_type',
  'access_denied',
  'temporarily_unavailable',
  'too_many_requests',
  'server_error',
] as const;
