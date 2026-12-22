/**
 * Read-only app status tools: pods, events, container logs and environment variable status of one
 * project environment. They call the per-environment endpoints of the Cairn API
 * (/api/projects/:projectId/environments/:environmentId/...) with the caller's credential, so
 * project access, agent scopes (projects:read, and logs:read for logs) and redaction apply as for
 * any other client. The API returns Secret and ConfigMap names and key names, never values.
 */
import {
  jsonResult,
  k8sObjectName,
  safePathSegment,
  toolError,
  type RegisteredTool,
  type RequestOptions,
  type ToolDefinition,
} from '../shared/registry.js';

export interface RequestClient {
  request<T = unknown>(method: string, path: string, options?: RequestOptions): Promise<T>;
}

export function hasRequest(client: unknown): client is RequestClient {
  return typeof (client as { request?: unknown } | null)?.request === 'function';
}

const ENV_PROPERTIES = {
  projectId: { type: 'string', description: 'Project ID (from platform_list_projects).' },
  environmentId: { type: 'string', description: 'Environment ID (from platform_get_project: environments[].id).' },
};

function envPath(args: Record<string, unknown>, suffix: string): string {
  return `/projects/${safePathSegment(args.projectId, 'project id')}/environments/${safePathSegment(args.environmentId, 'environment id')}/${suffix}`;
}

function optionalText(value: unknown, name: string, max = 253): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || value.length > max) throw new Error(`Invalid ${name}`);
  return value;
}

export function registerAppStatusTools(client: RequestClient): RegisteredTool[] {
  const wrap = (fn: (args: Record<string, unknown>) => Promise<unknown>) => async (args: Record<string, unknown>) => {
    try {
      return jsonResult(await fn(args ?? {}));
    } catch (err) {
      return toolError(err, 'local');
    }
  };
  const schema = (extra: Record<string, unknown> = {}, required: string[] = []): ToolDefinition['inputSchema'] => ({
    type: 'object',
    properties: { ...ENV_PROPERTIES, ...extra },
    required: ['projectId', 'environmentId', ...required],
  });

  return [
    {
      name: 'platform_app_pods',
      description:
        'Read-only. Pods of one project environment with phase, ready state, restarts, and per-container state (running, waiting, terminated) with reasons, exit codes and the last termination. Use it first when an app is down or restarting.',
      inputSchema: schema(),
      handler: wrap((args) => client.request('GET', envPath(args, 'pods'))),
    },
    {
      name: 'platform_app_events',
      description:
        'Read-only. Kubernetes events of one project environment, newest first (scheduling, image pulls, probes, crashes, quota). Optionally only events about one object (a pod or deployment name) or only Warning events.',
      inputSchema: schema({
        object: { type: 'string', description: 'Only events about this object name (or objects whose name starts with it), e.g. a pod or deployment.' },
        type: { type: 'string', enum: ['Normal', 'Warning'], description: 'Only events of this type.' },
      }),
      handler: wrap((args) =>
        client.request('GET', envPath(args, 'events'), {
          query: { object: args.object ? k8sObjectName(args.object, 'object') : undefined, type: optionalText(args.type, 'type', 10) },
        }),
      ),
    },
    {
      name: 'platform_app_logs',
      description:
        'Read-only. Logs of one container in a pod of the environment (pod names come from platform_app_pods). Set previous=true to read the container that ran before the last restart, which is where a crash is logged. Output is capped at 512 KiB; needs the logs:read scope.',
      inputSchema: schema(
        {
          pod: { type: 'string', description: 'Pod name.' },
          container: { type: 'string', description: 'Container name (default: the first container).' },
          previous: { type: 'boolean', description: 'Read the previous (crashed) container instead of the current one.' },
          tailLines: { type: 'number', description: 'Last N lines, 1 to 5000 (default 500).' },
        },
        ['pod'],
      ),
      handler: wrap((args) => {
        const pod = k8sObjectName(args.pod, 'pod name');
        return client.request('GET', envPath(args, `pods/${encodeURIComponent(pod)}/logs`), {
          query: {
            container: args.container ? k8sObjectName(args.container, 'container') : undefined,
            previous: args.previous === true ? 'true' : undefined,
            tailLines: typeof args.tailLines === 'number' ? Math.trunc(args.tailLines) : undefined,
          },
        });
      }),
    },
    {
      name: 'platform_app_env_status',
      description:
        'Read-only. Environment variable status of each workload: variable names and their source, and every Secret or ConfigMap referenced, whether it exists and which keys are missing. Key names only, never values. Your own Secrets are not read: their state comes from pod status (missing when a pod failed on it, present when a running pod uses it). `overrides` lists Cairn variables that another source sets and that win over the cairn-env Secret (an env entry, an envFrom Secret or ConfigMap after cairn-env, or any source when cairn-env is not loaded): code reading process.env gets that value, platform.config() gets the Cairn value. Each has the workload, source, whether it is certain, and a fix. `cairnEnv` gives the cairn-env key names, names left out of it, and the workloads that load it and need a restart.',
      inputSchema: schema(),
      handler: wrap((args) => client.request('GET', envPath(args, 'env-status'))),
    },
  ];
}
