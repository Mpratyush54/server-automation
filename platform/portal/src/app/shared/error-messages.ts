/**
 * Plain messages for the error codes the API sends (`{ error: '<code>' }` or `{ code: '<code>' }`).
 *
 * The API lists its codes in platform/api/src/lib/error-codes.ts; its test fails when a code has no
 * entry here. Every error toast and banner goes through `describeApiError` (via `errorText` or
 * `ToastService.apiError`), so a bare code is never shown.
 */

export type ErrorAction = 'step-up' | { label: string; link: string };

export interface ErrorMessage {
  message: string;
  action?: ErrorAction;
  /** The server's own sentence names specifics (a host, a folder, a project): show it instead. */
  useServerText?: boolean;
}

const PROFILE: ErrorAction = { label: 'Open profile', link: '/profile' };
const SETTINGS: ErrorAction = { label: 'Open settings', link: '/settings' };

export const ERROR_MESSAGES: Record<string, ErrorMessage> = {
  // Sign-in, MFA and step-up
  auth_unavailable:
    { message: 'Sign-in is unavailable right now. Try again in a minute.' },
  step_up_required:
    { message: "Confirm it's you to continue.", action: 'step-up' },
  mfa_enrollment_required:
    { message: 'Set up two-factor sign-in to continue.', action: { label: 'Set up', link: '/mfa/enroll' } },
  mfa_not_enrolled:
    { message: 'Set up an authenticator app on your profile first.', action: PROFILE },
  mfa_required_by_policy:
    { message: 'Your role requires two-factor sign-in, so it cannot be turned off.' },
  mfa_unavailable:
    { message: 'Two-factor sign-in is unavailable right now. Try again in a minute.' },
  invalid_code:
    { message: 'That code is not valid. Check the time on your device and try again.' },
  invalid_challenge:
    { message: 'Sign-in expired. Enter your password again.' },
  too_many_attempts:
    { message: 'Too many attempts. Wait a few minutes and try again.' },
  already_enabled:
    { message: 'Two-factor sign-in is already on.' },
  no_pending_enrollment:
    { message: 'Start the authenticator setup again.', action: PROFILE },
  not_enrolled:
    { message: 'Set up an authenticator app on your profile first.', action: PROFILE },
  current_password_incorrect:
    { message: 'That is not your current password.' },
  account_inactive:
    { message: 'Your account is inactive. Ask an administrator to turn it back on.' },

  // Approvals
  four_eyes_required:
    { message: 'Someone other than the requester must approve this.', useServerText: true },
  approver_role:
    { message: 'Your role cannot approve this action.', useServerText: true },

  // Projects
  project_name_taken:
    { message: 'A project with this name already exists. Choose another name.' },
  project_name_deleting:
    { message: 'A project with this name is still being deleted. Try again when it is gone.' },
  project_deleting:
    { message: 'This project is deleted or being deleted.' },
  project_already_deleted:
    { message: 'This project is already deleted.' },
  repository_in_use:
    { message: 'Another project already uses this repository.', useServerText: true },
  confirm_name_mismatch:
    { message: 'Type the exact project name to confirm.' },
  last_owner:
    { message: 'A project needs at least one owner. Make someone else an owner first.' },

  // Deploys and hosts
  invalid_deploy_folder:
    { message: 'The deploy folder is not valid.', useServerText: true },
  host_conflict:
    { message: 'This address is already used by another environment.', useServerText: true },
  rollback_target_unpinned:
    { message: 'The earlier release has no recorded commit, so it cannot be restored. Deploy a branch or commit instead.' },

  // Git webhooks
  gitlab_hook_not_configured:
    { message: 'Cairn has no GitLab token to add the webhook. Reconnect GitLab and keep the token, or add a GitLab token under Git linking.' },
  gitlab_hook_failed:
    { message: 'GitLab refused the webhook request. Check that the token can manage this project\'s webhooks.', useServerText: true },
  gitlab_repository_unsupported:
    { message: 'This repository is not on the connected GitLab server.' },

  // Domains and DNS
  invalid_domain:
    { message: 'Enter a domain such as example.com.' },
  invalid_custom_domain:
    { message: 'That custom domain is not valid. Enter a host such as app.example.com.', useServerText: true },
  reserved_domain:
    { message: 'That address belongs to Cairn itself. Enter a host for this app, such as app.your-domain.com.', useServerText: true },
  preview_custom_domain:
    { message: 'Preview environments get one address per branch and cannot have a custom domain.' },
  dns_not_ready:
    { message: 'DNS does not point to this server yet. Add the records shown, or save anyway.', useServerText: true },

  // E-mail settings
  smtp_password_required:
    { message: 'Enter the password again. It is needed when the server, port or username changes.' },
  // Databases
  unknown_environment:
    { message: 'This project has no environment with that name. Pick one from the list.', useServerText: true },

  // Server (host) operations and backups
  host_operations_disabled:
    { message: 'Portal actions on the server are off. Run the command on the server instead.', useServerText: true, action: SETTINGS },
  HOST_OPERATION_RUNNING:
    { message: 'Another server task is running. Try again when it finishes.', useServerText: true },
  BACKUP_KEY_EXISTS:
    { message: 'A backup key is already set up. Replace it to make a new one.' },

  // Locks and retries
  OPERATION_IN_PROGRESS:
    { message: 'Another change to this project is running. Try again when it finishes.', useServerText: true },
  IDEMPOTENCY_KEY_REUSED:
    { message: 'This request was already sent with different details. Reload the page and try again.' },
  IDEMPOTENCY_IN_PROGRESS:
    { message: 'This request is still being processed. Wait a moment.' },

  // Object storage
  presign_unsupported:
    { message: 'This file store cannot make signed links. Download the file instead.' },

  // Observability
  observability_disabled:
    { message: 'Logs, metrics and traces need the full install profile.' },
  invalid_query:
    { message: 'The query is not valid.', useServerText: true },
  invalid_cursor:
    { message: 'This page of the list is out of date. Reload the page.' },
};

/** Looks like an error code (`step_up_required`, `HOST_OPERATION_RUNNING`), not a sentence. */
export function isErrorCode(value: unknown): value is string {
  return typeof value === 'string' && /^[A-Za-z][A-Za-z0-9]*(_[A-Za-z0-9]+)+$/.test(value);
}

/** Text a person can read: a non-empty string that is not a bare code. */
function readable(value: unknown): string {
  return typeof value === 'string' && value.trim() && !isErrorCode(value.trim()) ? value.trim() : '';
}

/** Angular's own "Http failure response for <url>: 500 ..." says nothing useful. */
function usefulClientMessage(err: any): string {
  const m = readable(err?.message);
  if (!m || /^Http failure/i.test(m) || err?.name === 'HttpErrorResponse') return '';
  return m;
}

export interface DescribedError {
  code?: string;
  text: string;
  action?: ErrorAction;
}

/** Plain text (and an action, when there is one) for an HttpErrorResponse, Error or string. */
export function describeApiError(err: any, fallback = 'Something went wrong. Try again.'): DescribedError {
  if (typeof err === 'string') {
    const entry = isErrorCode(err) ? ERROR_MESSAGES[err] : undefined;
    return entry ? { code: err, text: entry.message, action: entry.action } : { text: readable(err) || fallback };
  }
  const body = err?.error && typeof err.error === 'object' ? err.error : null;
  const rawBody = typeof err?.error === 'string' ? err.error : '';
  const code = isErrorCode(body?.code) ? body.code : isErrorCode(body?.error) ? body.error : undefined;
  const entry = code ? ERROR_MESSAGES[code] : undefined;
  const serverText = readable(body?.error) || readable(body?.message) || readable(body?.error_description);
  let text: string;
  if (entry) text = (entry.useServerText && serverText) || entry.message;
  else text = serverText || readable(rawBody.length < 300 && !rawBody.trim().startsWith('<') ? rawBody : '') || usefulClientMessage(err) || fallback;
  return { ...(code ? { code } : {}), text, ...(entry?.action ? { action: entry.action } : {}) };
}
