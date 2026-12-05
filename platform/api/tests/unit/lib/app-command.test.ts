import {
  CommandRunError, DEFAULT_TIMEOUT_SECONDS, OUTPUT_CAP_BYTES, RUN_LABEL, capOutput, parseCommandInput, renderCommandJob, runState, splitCommandLine,
} from '../../../src/lib/app-command';

describe('parseCommandInput (argv handling)', () => {
  const base = { workload: 'web', container: 'app' };

  it('passes argv through unchanged, without a shell', () => {
    const input = parseCommandInput({ ...base, argv: ['npm', 'run', 'seed', '--', '--force; rm -rf /'] });
    expect(input).toEqual({ workload: 'web', container: 'app', argv: ['npm', 'run', 'seed', '--', '--force; rm -rf /'], shell: false, timeoutSeconds: DEFAULT_TIMEOUT_SECONDS });
  });

  it('runs a script with /bin/sh -c only when the shell is chosen explicitly', () => {
    expect(parseCommandInput({ ...base, shell: true, script: 'npm run seed && echo done' }).argv).toEqual(['/bin/sh', '-c', 'npm run seed && echo done']);
    expect(() => parseCommandInput({ ...base, script: 'echo hi' })).toThrow(/Run in shell/);
    expect(() => parseCommandInput({ ...base, shell: true, argv: ['echo'] })).toThrow(/script, not argv/);
    expect(() => parseCommandInput({ ...base, shell: 'yes', argv: ['echo'] })).toThrow(/true or false/);
  });

  it.each([
    [{ ...base, argv: 'npm run seed' }, /array of strings/],
    [{ ...base, argv: [] }, /array of strings/],
    [{ ...base, argv: ['npm', 3] }, /must be a string/],
    [{ ...base, argv: [''] }, /program to run/],
    [{ ...base, argv: Array(65).fill('x') }, /At most 64/],
    [{ ...base, argv: ['echo', 'a'.repeat(4097)] }, /at most 4096/],
    [{ ...base, argv: ['echo', 'a\u0000b'] }, /NUL/],
    [{ ...base, argv: Array(10).fill('a'.repeat(2000)) }, /too long/],
    [{ ...base, argv: ['echo'], timeoutSeconds: 5 }, /between 10 and 3600/],
    [{ ...base, argv: ['echo'], timeoutSeconds: 7200 }, /between 10 and 3600/],
    [{ ...base, argv: ['echo'], extra: true }, /Unknown field/],
    [{ workload: 'Web!', container: 'app', argv: ['echo'] }, /workload/],
    [{ workload: 'web', container: '', argv: ['echo'] }, /container/],
  ])('rejects %#', (body, message) => {
    expect(() => parseCommandInput(body)).toThrow(message);
  });

  it('splits a typed command line without shell expansion', () => {
    expect(splitCommandLine('npm run seed')).toEqual(['npm', 'run', 'seed']);
    expect(splitCommandLine(`node -e "console.log('a b')" 'x y' z\\ w`)).toEqual(['node', '-e', "console.log('a b')", 'x y', 'z w']);
    expect(splitCommandLine('echo $HOME | cat > /tmp/x')).toEqual(['echo', '$HOME', '|', 'cat', '>', '/tmp/x']);
    expect(splitCommandLine('echo ""')).toEqual(['echo', '']);
    expect(() => splitCommandLine('echo "open')).toThrow(CommandRunError);
  });
});

describe('renderCommandJob', () => {
  const deployment = { metadata: { name: 'web' }, spec: { template: { metadata: { labels: { app: 'web' } }, spec: {
    serviceAccountName: 'app-sa',
    imagePullSecrets: [{ name: 'source-registry' }],
    securityContext: { runAsNonRoot: true, seccompProfile: { type: 'RuntimeDefault' } },
    initContainers: [{ name: 'migrate', image: 'registry/app:1', command: ['migrate'] }],
    volumes: [
      { name: 'cfg', configMap: { name: 'app-config' } },
      { name: 'data', persistentVolumeClaim: { claimName: 'data' } },
      { name: 'host', hostPath: { path: '/var/run' } },
      { name: 'token', projected: { sources: [{ serviceAccountToken: { path: 'token' } }] } },
      { name: 'tmp', emptyDir: {} },
    ],
    containers: [{
      name: 'app', image: 'registry/app@sha256:abc', imagePullPolicy: 'Always', command: ['node', 'server.js'],
      env: [{ name: 'PORT', value: '8080' }], envFrom: [{ secretRef: { name: 'cairn-sdk', optional: true } }],
      resources: { limits: { memory: '512Mi' } }, securityContext: { allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } },
      volumeMounts: [{ name: 'cfg', mountPath: '/cfg' }, { name: 'data', mountPath: '/data' }, { name: 'tmp', mountPath: '/tmp' }],
      readinessProbe: { tcpSocket: { port: 8080 } }, ports: [{ containerPort: 8080 }],
    }, { name: 'proxy', image: 'proxy:1' }],
  } } } };
  const input = { workload: 'web', container: 'app', argv: ['npm', 'run', 'seed'], shell: false, timeoutSeconds: 300 };
  const job: any = renderCommandJob({ runId: 'run-1', jobName: 'cairn-run-x', namespace: 'p1-staging', projectId: 'p1', deployment, input });
  const pod = job.spec.template.spec;
  const container = pod.containers[0];

  it('runs the argv as the container command with the app image, env and envFrom', () => {
    expect(container.command).toEqual(['npm', 'run', 'seed']);
    expect(container.args).toBeUndefined();
    expect(container.image).toBe('registry/app@sha256:abc');
    expect(container.env).toEqual([{ name: 'PORT', value: '8080' }]);
    expect(container.envFrom).toEqual([{ secretRef: { name: 'cairn-sdk', optional: true } }]);
    expect(pod.imagePullSecrets).toEqual([{ name: 'source-registry' }]);
  });

  it('keeps the security context and drops the ServiceAccount token, probes, ports and init containers', () => {
    expect(pod.securityContext).toEqual(deployment.spec.template.spec.securityContext);
    expect(container.securityContext).toEqual({ allowPrivilegeEscalation: false, capabilities: { drop: ['ALL'] } });
    expect(pod.automountServiceAccountToken).toBe(false);
    expect(pod.containers).toHaveLength(1);
    expect(pod.initContainers).toBeUndefined();
    expect(container.readinessProbe).toBeUndefined();
    expect(container.ports).toBeUndefined();
  });

  it('reuses only Secret, ConfigMap and scratch volumes', () => {
    expect(pod.volumes.map((v: any) => v.name)).toEqual(['cfg', 'tmp']);
    expect(container.volumeMounts.map((m: any) => m.name)).toEqual(['cfg', 'tmp']);
  });

  it('has a time limit, no retries, a cleanup TTL, and labels that do not match the app', () => {
    expect(job.spec).toMatchObject({ backoffLimit: 0, activeDeadlineSeconds: 300, ttlSecondsAfterFinished: 86400 });
    expect(pod.restartPolicy).toBe('Never');
    expect(job.spec.template.metadata.labels).toEqual({ [RUN_LABEL]: 'run-1', 'platform.io/project': 'p1' });
    expect(job.spec.template.metadata.labels.app).toBeUndefined();
  });

  it('refuses an unknown container', () => {
    expect(() => renderCommandJob({ runId: 'r', jobName: 'j', namespace: 'n', projectId: 'p', deployment, input: { ...input, container: 'db' } })).toThrow(/not found/);
  });
});

describe('runState and output cap', () => {
  const pod = (state: any) => ({ status: { containerStatuses: [{ name: 'run', state }] } });
  it('reads success, failure with exit code, time limit and pending reasons', () => {
    expect(runState({ status: { conditions: [{ type: 'Complete', status: 'True' }] } }, pod({ terminated: { exitCode: 0, finishedAt: '2026-12-01T00:00:00Z' } }))).toMatchObject({ status: 'succeeded', exitCode: 0 });
    expect(runState({ status: { conditions: [{ type: 'Failed', status: 'True', reason: 'BackoffLimitExceeded' }] } }, pod({ terminated: { exitCode: 2, reason: 'Error' } }))).toMatchObject({ status: 'failed', exitCode: 2, reason: 'Error' });
    expect(runState({ status: { conditions: [{ type: 'Failed', status: 'True', reason: 'DeadlineExceeded' }] } }, undefined)).toMatchObject({ status: 'timed_out', reason: 'Stopped at the time limit' });
    expect(runState({ status: {} }, pod({ running: { startedAt: '2026-12-01T00:00:00Z' } }))).toMatchObject({ status: 'running' });
    expect(runState({ status: {} }, pod({ waiting: { reason: 'ImagePullBackOff', message: 'not found' } }))).toMatchObject({ status: 'pending', reason: 'ImagePullBackOff: not found' });
  });
  it('caps output at the byte limit', () => {
    expect(capOutput('hello')).toEqual({ logs: 'hello', truncated: false });
    const big = capOutput('x'.repeat(OUTPUT_CAP_BYTES + 10));
    expect(big.truncated).toBe(true);
    expect(Buffer.byteLength(big.logs)).toBe(OUTPUT_CAP_BYTES);
  });
});
