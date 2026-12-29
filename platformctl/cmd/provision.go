package cmd

import (
	"bufio"
	"context"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"runtime"
	"strconv"
	"strings"
	"sync"
	"time"

	"github.com/fatih/color"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/bundle"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/components"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/helm"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/ingressha"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/installlog"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/k3s"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/ocifetch"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/preflight"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/runner"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/shell"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/stack"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/state"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/versions"
)

// childEnv marks a platformctl process started by provision to run one step.
// Children skip the provision lock (the parent holds it).
const childEnv = "PLATFORMCTL_CHILD"

// defaultParallel is how many cluster steps run at once. With images preloaded
// from the platform stack the steps are mostly waiting on pod starts, so all
// first-wave steps start at once and a minimum-spec box (4 cores / 8 GB) stays
// responsive.
const defaultParallel = 8

var (
	parallelFlag int
	profileFlag  string
	bundleFlag   string
)

// installBundle installs an offline bundle from a local path, or downloads the
// one matching this release when path is "auto".
func installBundle(path string) error {
	if path == "auto" {
		dir := "/var/lib/platform/bundles"
		if err := os.MkdirAll(dir, 0755); err != nil {
			return err
		}
		color.Cyan("  ■ Downloading offline bundle %s (%s)...", config.DefaultImageTag, runtime.GOARCH)
		p, err := bundle.Fetch(context.Background(), config.DefaultImageTag, runtime.GOARCH, dir)
		if err != nil {
			return fmt.Errorf("fetch bundle: %w", err)
		}
		path = p
	}
	color.Cyan("  ■ Installing offline bundle %s...", path)
	if err := bundle.Install(path); err != nil {
		return err
	}
	color.Green("  ✓ Offline bundle installed (images → k3s, charts → %s)", versions.ChartCacheDir)
	return nil
}

func isChild() bool { return os.Getenv(childEnv) == "1" }

func resolveParallel() int {
	if parallelFlag > 0 {
		return parallelFlag
	}
	if v, err := strconv.Atoi(os.Getenv("PLATFORMCTL_PARALLEL")); err == nil && v > 0 {
		return v
	}
	return defaultParallel
}

// stepDef is one cluster step in the provision graph.
type stepDef struct {
	name string
	deps []string
	skip bool
	// args run the step as a child: `platformctl <args...>`.
	args []string
	// fn runs the step in-process (used when parallel == 1).
	fn func(*config.Config) error
	// warnOnly: failure is reported but does not fail provision.
	warnOnly bool
}

// provisionGraph is the dependency graph of cluster steps. Order matters: when
// several steps are ready, earlier ones start first, so long steps (monitoring)
// and critical-path steps (databases → platform) come first.
//
// Nothing here creates Ingress objects except routing, so only routing must
// wait for ingress-nginx (its admission webhook rejects Ingress creates until
// the controller is ready).
func provisionGraph(c *config.Config) []stepDef {
	install := func(name string) []string { return []string{"install", name} }
	// Ready steps start in this order, so the critical path comes first:
	// databases -> platform -> routing, plus Portainer (slowest to become ready).
	return []stepDef{
		// k3s is a host step before this graph. Set the default StorageClass before any PVC is created.
		{name: "longhorn", skip: !c.IsHA(), args: install("longhorn"), fn: components.InstallLonghorn},
		{name: "postgresql", deps: []string{"longhorn"}, args: install("postgresql"), fn: components.InstallPostgreSQL},
		{name: "mongodb", deps: []string{"longhorn"}, args: install("mongodb"), fn: components.InstallMongoDB},
		{name: "redis", deps: []string{"longhorn"}, args: install("redis"), fn: components.InstallRedis},
		{name: "ingress-nginx", args: install("ingress-nginx"), fn: components.InstallIngressNginx},
		{name: "cert-manager", skip: !c.InstallCertManager, args: install("cert-manager"), fn: components.InstallCertManager},
		{name: "minio", skip: c.ObjectStorageExternal(), deps: []string{"longhorn", "cert-manager"}, args: install("minio"), fn: components.InstallMinIO},
		{name: "portainer", deps: []string{"longhorn"}, skip: !c.InstallPortainer, args: install("portainer"), fn: components.InstallPortainer},
		{name: "argocd", skip: !c.InstallArgoCD, args: install("argocd"), fn: components.InstallArgoCD},
		{name: "monitoring", deps: []string{"longhorn"}, skip: !c.InstallMonitoring, args: install("monitoring"), fn: components.InstallMonitoring},
		// Kyverno is opt-in (full + INSTALL_KYVERNO); skipped nodes satisfy deps.
		{name: "kyverno", skip: !c.InstallKyverno, args: install("kyverno"), fn: components.InstallKyverno},
		{name: "platform", deps: []string{"longhorn", "postgresql", "mongodb", "redis", "minio", "kyverno"},
			args: install("platform"), fn: components.InstallPlatform},
		// Ingresses (and so the TLS certificate request) right after the ingress
		// controller and cert-manager: the certificate issues in parallel with
		// the databases and the platform instead of at the end.
		{name: "ingress", deps: []string{"ingress-nginx", "cert-manager"},
			args: install("ingress"), fn: components.InstallIngress, warnOnly: true},
		// Routing creates every Ingress (backends may still be starting) and
		// patches Argo CD; it does not wait for monitoring or Portainer, which
		// finish on their own. That kept ~1 minute off the critical path.
		{name: "routing", deps: []string{
			"ingress-nginx", "cert-manager", "platform", "argocd", "minio", "ingress",
		}, args: install("routing"), fn: components.InstallRouting},
		// oauth2-proxy discovers OIDC at https://DOMAIN/api/oauth, which only exists
		// once routing has created the platform Ingress, so it runs after routing.
		{name: "oauth2-proxy", deps: []string{"routing"}, args: install("oauth2-proxy"), fn: components.InstallOAuthProxy},
		{name: "auto-update", deps: []string{"argocd", "platform"}, skip: !c.AutoUpdate && !c.AutoUpgrade,
			args: install("auto-update"), fn: components.InstallAutoUpdate},
		{name: "telemetry", deps: []string{"longhorn", "platform", "monitoring", "routing"}, skip: !components.FullTelemetry(c), args: install("telemetry"), fn: components.InstallTelemetry},
		// Platform alerts (no project label) to the API webhook. Standard installs
		// only: the full profile layers the same values in telemetry.
		{name: "alert-routing", deps: []string{"monitoring"}, skip: !c.InstallMonitoring || components.FullTelemetry(c), args: install("alert-routing"), fn: components.ReconcileAlertRouting, warnOnly: true},
		// Synthetic monitoring (#42): namespace, quotas, egress policies, API RBAC (full profile).
		{name: "synthetics", deps: []string{"telemetry"}, skip: !components.FullTelemetry(c), args: install("synthetics"), fn: components.InstallSynthetics},
		{name: "keda", deps: []string{"telemetry"}, skip: !components.KEDAEnabled(c), args: install("keda"), fn: components.InstallKEDA},
		// Ingress bandwidth for the usage page (and KEDA's request rate): scrape
		// ingress-nginx once the monitoring CRDs exist.
		{name: "ingress-metrics", deps: []string{"ingress-nginx", "monitoring", "telemetry"}, skip: !components.IngressMetricsEnabled(c), args: install("ingress-metrics"), fn: components.InstallIngressMetrics, warnOnly: true},
		{name: "longhorn-monitoring", deps: []string{"longhorn", "monitoring", "telemetry"}, skip: !c.IsHA() || !c.InstallMonitoring, args: install("longhorn-monitoring"), fn: components.InstallLonghornMonitoring, warnOnly: true},
		// WAL archiving and base backups to the backup target on every profile
		// that runs CloudNativePG (#186); installs still on the Bitnami release
		// skip it until `platformctl postgres migrate`.
		{name: "postgresql-backup", deps: []string{"postgresql", "minio", "platform", "cert-manager"}, skip: !components.PostgresUsesCNPG(c), args: install("postgresql-backup"), fn: components.InstallPostgresBackup},
		{name: "postgresql-monitoring", deps: []string{"postgresql", "monitoring", "telemetry"}, skip: !components.PostgresUsesCNPG(c) || !c.InstallMonitoring, args: install("postgresql-monitoring"), fn: components.InstallPostgresMonitoring, warnOnly: true},
		{name: "seed", deps: []string{"platform"}, args: []string{"seed"}, fn: components.SeedAdmin, warnOnly: true},
		// MinIO IAM needs the platform API (its OpenID issuer), so the API's scoped
		// storage user is created after "platform"; the API restarts with it.
		{name: "storage-scoped", skip: c.ObjectStorageExternal(), deps: []string{"platform", "minio"}, args: install("storage-scoped"), fn: components.SetupBundledStorage},
		{name: "builds", deps: []string{"storage-scoped", "ingress", "platform"}, skip: !components.BuildsEnabled(c), args: install("builds"), fn: components.InstallBuilds},
	}
}

// runProvision runs the install with its output (and the output of the
// commands it starts) redacted and kept in a private log.
func runProvision() (err error) {
	if err := loadBackupCredentialsFile(backupCredentialsFile, cfg); err != nil {
		return err
	}
	cfg.RegisterSecrets()
	if !isChild() {
		sess := startRunLog("provision")
		defer func() {
			if err != nil {
				sess.Note(fmt.Sprintf("provision failed: %v", err))
			}
			sess.Close()
		}()
	}
	return redact.Err(provisionSteps())
}

func provisionSteps() error {
	unlock, err := state.AcquireLock("provision")
	if err != nil {
		return err
	}
	defer unlock()
	if err := state.ReconcileHardening(); err != nil {
		return err
	}
	started := time.Now()
	state.ResetTimings()

	color.Cyan("\n  ========================================")
	color.Cyan("   Platform Server Bootstrap v%s", Version)
	color.Cyan("  ========================================\n")
	color.Cyan("  Images: %s/*:%s\n", cfg.ImageRegistry, cfg.ImageTag)
	color.Cyan("  Resume: %s (%s)\n", state.StatusLine(), state.DefaultPath)

	os.Setenv("KUBECONFIG", "/etc/rancher/k3s/k3s.yaml")

	if profileFlag != "" {
		if err := cfg.ApplyProfile(profileFlag); err != nil {
			return err
		}
		color.Cyan("  Profile: %s\n", profileFlag)
	}

	if err := checkObjectStorageFlags(cfg); err != nil {
		return err
	}
	if !cfg.NonInteractive {
		if err := cfg.PromptInteractive(); err != nil {
			return err
		}
		cfg.RegisterSecrets()
	} else {
		color.Yellow("  · non-interactive (--auto): using /etc/platform/.env and environment\n")
	}

	confirmHardening(os.Stdin, os.Stdout, !cfg.NonInteractive)
	if err := checkHAProvision(cfg); err != nil {
		return err
	}
	if err := resolvePostgresReplication(cfg, os.Stdin, os.Stdout); err != nil {
		return err
	}
	if err := resolveObjectStorage(cfg, os.Stdin); err != nil {
		return err
	}
	// The backup target is checked before anything is installed (#186).
	if err := resolveBackupTarget(cfg); err != nil {
		return err
	}
	cfg.RegisterSecrets()
	if err := offerNightlyBackups(cfg); err != nil {
		return err
	}
	resolvePortalHostOperations(cfg)
	cfg.PostgresEngine = components.ResolvePostgresEngine(cfg)

	cfg.GenerateSecrets()
	cfg.RegisterSecrets()
	for _, v := range objectCredentials {
		redact.Register(v)
	}
	if cfg.PasswordGenerated {
		// The value is shown once at the end, on the terminal only.
		color.Green("  ✓ Admin password auto-generated (saved to /etc/platform/.env as ADMIN_PASSWORD)")
	}

	if err := cfg.ValidateIngressHA(); err != nil {
		return err
	}

	// A local bundle carries this release's Cairn images: use their tag before
	// it is saved (`--bundle auto` fetches the bundle of this release, whose tag
	// is checked once it is installed).
	if bundleFlag != "" && bundleFlag != "auto" {
		if m, err := provisionReadManifest(bundleFlag); err != nil {
			color.Yellow("  ⚠ could not read the bundle manifest: %v", err)
		} else {
			applyBundleImageTag(cfg, m)
		}
	}

	// Child steps load their config from this file — it must be written before
	// any cluster step starts.
	if err := cfg.SaveEnvFile("/etc/platform/.env"); err != nil {
		color.Yellow("  ⚠ could not write /etc/platform/.env yet: %v", err)
	} else {
		color.Cyan("  · config saved → /etc/platform/.env (domain=%s email=%s)\n", cfg.Domain, cfg.AdminEmail)
	}

	if !cfg.SkipPreflight {
		hardeningPreflight()
		color.Cyan("\n  ■ Pre-flight Checks\n")
		result := preflight.Check()
		preflight.PrintResult(result)
		if !result.Passed {
			return fmt.Errorf("pre-flight checks failed")
		}
	}
	// SSH goes first: key-only login must not depend on the rest of the
	// install (or the firewall confirmation) succeeding. The background
	// hardening below then leaves sshd alone.
	if sshHardeningEnabled() {
		sshBaseline()
		sshHandledEarly = true
	}

	fail := func(step string, err error) error {
		color.Red("  ✗ %s failed: %v", step, err)
		printResumeHint()
		return fmt.Errorf("%s failed: %w", step, err)
	}
	hostStep := func(name string, fn func() error) error {
		_ = state.MarkInProgress(name)
		done := state.Track(name)
		if err := fn(); err != nil {
			done("failed")
			return fail(name, err)
		}
		done("ok")
		return nil
	}

	// ── Wave 0: host. Docker is no longer installed: k3s ships containerd.
	// The platform stack (every third-party image, chart and k3s in one GHCR
	// artifact) downloads while the prerequisites install. It must land
	// before k3s starts, which imports the image tarballs at start-up.
	stackDone := startStackDownload()
	// Offline bundle must land before k3s starts: k3s imports airgap image
	// tarballs from its images dir at start-up, and cached charts make the
	// prefetch below a no-op. It also carries the node packages, Helm and
	// k3s, so an offline provision downloads nothing (hostSources).
	var sources hostSources
	if bundleFlag != "" {
		if err := hostStep("bundle", func() error { return installBundle(bundleFlag) }); err != nil {
			return err
		}
		sources = bundleSources(provisionStackPaths, runtime.GOARCH)
		sources.warnMissing()
		if bundleFlag == "auto" {
			if m, ok, err := bundle.ReadStagedManifest(provisionStackPaths.Staging); err != nil {
				color.Yellow("  ⚠ could not read the bundle manifest: %v", err)
			} else if ok && applyBundleImageTag(cfg, m) {
				_ = cfg.SaveEnvFile("/etc/platform/.env")
			}
		}
	}
	if err := hostStep("license", func() error { return licenseProvision(os.Stdout, bundleFlag != "") }); err != nil {
		return err
	}
	_ = cfg.SaveEnvFile(envFilePath)
	// Prerequisites (apt) are only needed by the cluster steps, not by helm or
	// k3s: install them in the background too, and wait before the cluster steps.
	prereqsDone := make(chan error, 1)
	go func() {
		_ = state.MarkInProgress("prereqs")
		track := state.Track("prereqs (background)")
		err := installPrereqs(sources)
		if err != nil {
			track("failed")
		} else {
			track("ok")
		}
		prereqsDone <- err
	}()
	if err := hostStep("helm", func() error { return installHelm(sources) }); err != nil {
		return err
	}

	waitForStack(stackDone)

	// Charts missing from the stack (or without one) download while k3s
	// installs; with the stack this is a no-op.
	prefetchDone := make(chan map[string]error, 1)
	go func() {
		done := state.Track("chart-prefetch (background)")
		errs := helm.PrefetchCharts(resolveParallel())
		if len(errs) > 0 {
			done(fmt.Sprintf("%d failed, using remote", len(errs)))
		} else {
			done("ok")
		}
		prefetchDone <- errs
	}()

	if !cfg.SkipK8s {
		// Ingress HA (#54): the k3s config fragment (ServiceLB off, API VIP in
		// tls-san) and the kube-vip auto-deploy manifest must exist before k3s
		// starts, so kube-vip already runs when ingress-nginx waits for its
		// LoadBalancer address.
		if cfg.IsHA() {
			if err := hostStep("ingress-ha", func() error {
				host := ingressha.Default()
				restart, err := host.Prepare(cfg)
				if err != nil || !restart {
					return err
				}
				if err := shell.RunBash("systemctl restart k3s"); err != nil {
					return fmt.Errorf("restart k3s: %w", err)
				}
				if err := k3s.WaitReady(); err != nil {
					return err
				}
				host.CleanupServiceLB(cfg)
				return nil
			}); err != nil {
				return err
			}
		}
		k3sOpts := k3sServerOptions(cfg)
		k3sOpts.Offline = sources.k3s
		if err := hostStep("k3s", func() error { return k3s.InstallWith(cfg.Domain, cfg.GitHubToken, k3sOpts) }); err != nil {
			return err
		}
		// k3s imported the bundle's archives before it started the kubelet.
		if bundleFlag != "" {
			if err := hostStep("bundle-images", provisionNameImages); err != nil {
				return err
			}
		}
	}
	// Load the stack's images into containerd in parallel before any workload
	// starts. Not fatal: pods pull missing images from their registries.
	importImagesFromStack(stackDone)

	// ── Wave 1: cluster basics.
	if err := hostStep("namespaces", func() error { return components.Namespace(cfg) }); err != nil {
		return err
	}
	// Target credentials (held in memory since the prompt) go to Kubernetes
	// Secrets before any step that archives to the target starts.
	if err := hostStep("object-storage", func() error { return components.EnsureObjectStorage(cfg, objectCredentials) }); err != nil {
		return err
	}
	if err := hostStep("backup-target", func() error { return components.EnsureBackupTarget(cfg) }); err != nil {
		return err
	}
	if err := <-prereqsDone; err != nil {
		return fail("prereqs", err)
	}
	// Host hardening (packages, SSH, fail2ban, chrony) runs alongside the
	// cluster install; only the firewall step waits for the platform below.
	hardenPrepared := startHardenPrepare()
	startBackgroundPrePull()

	if errs := <-prefetchDone; len(errs) > 0 {
		for name, e := range errs {
			color.Yellow("  ⚠ chart prefetch %s: %v (will download during install)", name, e)
		}
	}

	// ── Waves 2–4: cluster steps as a dependency graph.
	parallel := resolveParallel()
	color.Cyan("\n  ■ Installing cluster components (parallel=%d, logs: %s)\n", parallel, state.DefaultLogDir)
	if err := runGraph(provisionGraph(cfg), parallel); err != nil {
		printResumeHint()
		printTimings(started)
		return err
	}

	_ = cfg.SaveEnvFile("/etc/platform/.env")
	// The firewall goes last: its automatic confirmation checks live local
	// ports and the API through ingress (rollback timer armed meanwhile).
	if !cfg.SkipHardening {
		if err := <-hardenPrepared; err != nil {
			return fail("harden", err)
		}
		if err := hostStep("harden-firewall", hardenFirewall); err != nil {
			return err
		}
	}
	printTimings(started)
	finishLicenseSetup(os.Stdout)
	components.ProvisionComplete(cfg)
	finishBackupSetup(os.Stdout, cfg)
	printJoinHint(os.Stdout, cfg)
	return nil
}

// stackParallel is how many stack files download at once.
const stackParallel = 8

// startStackDownload installs the platform stack in the background unless an
// offline bundle was given, PLATFORM_STACK=off, it is already installed, or
// k3s is already running (its images directory is only read at start-up).
// The channel or version comes from PLATFORM_STACK (default "stable").
//
// It is a pipeline: the small base files (k3s, charts) come first so k3s can
// start while the image tarballs are still downloading, and each tarball is
// imported as soon as it arrives (importImagesFromStack).
func startStackDownload() *stack.Download {
	tag := stack.Tag(os.Getenv("PLATFORM_STACK"), runtime.GOARCH)
	if bundleFlag != "" || tag == "" || state.IsDone("platform-stack") || k3s.IsInstalled() {
		return nil
	}
	color.Cyan("  ■ Downloading the platform stack %s:%s in the background...", stack.Repo, tag)
	return stack.Start(ocifetch.New("ghcr.io"), tag, stack.DefaultPaths, stackParallel)
}

// waitForStack blocks until the stack's base files (k3s, charts) are in
// place. A failure is not fatal: k3s, charts and images are then downloaded
// individually, as before.
func waitForStack(dl *stack.Download) {
	if dl == nil {
		return
	}
	track := state.Track("platform-stack base (k3s, charts)")
	if err := <-dl.Base; err != nil {
		track("failed")
		color.Yellow("  ⚠ platform stack unavailable (%v); k3s, charts and images will be downloaded individually", err)
		return
	}
	track("ok")
}

// importParallel is how many image tarballs load into containerd at once.
const importParallel = 4

// importImagesFromStack imports the stack's image tarballs as they finish
// downloading, then reports the whole download. Not fatal: pods pull any
// missing image from its registry.
func importImagesFromStack(dl *stack.Download) {
	if dl == nil {
		return
	}
	track := state.Track("image download + import (overlapped)")
	n, ierr := stack.ImportFrom(dl.Images, importParallel)
	res, derr := dl.Wait()
	switch {
	case derr != nil:
		track("partial")
		color.Yellow("  ⚠ %v; missing images will be pulled from their registries", derr)
	case ierr != nil:
		track("partial")
		color.Yellow("  ⚠ %v; missing images will be pulled from their registries", ierr)
	default:
		track("ok")
		_ = state.MarkDone("platform-stack")
		color.Green("  ✓ Platform stack %s (%s): %d files, %.1f GB downloaded in %.0fs, %d image archive(s) imported",
			res.Version, shortDigest(res.Digest), res.Files, float64(res.Bytes)/1e9, res.Seconds, n)
	}
}

func shortDigest(d string) string {
	if len(d) > 19 {
		return d[:19]
	}
	return d
}

func printResumeHint() {
	color.Red("\n  Provision stopped. Fix the error and re-run:")
	color.Red("    sudo platformctl provision --auto")
	color.Red("  Progress saved in %s — completed steps are skipped", state.DefaultPath)
	color.Red("  Only one provision can run at a time (lock: %s)", state.DefaultLockPath)
}

func printTimings(started time.Time) {
	total := time.Since(started)
	color.Cyan("\n  ■ Step timings\n")
	state.WriteTimingTable(os.Stdout, total)
	if p, err := state.SaveTimingTable(state.DefaultLogDir, total); err == nil {
		fmt.Printf("  (saved to %s)\n", p)
	}
}

// runGraph executes cluster steps. parallel == 1 runs them in-process in graph
// order with live output (the classic serial install). parallel > 1 runs each
// step as a child platformctl process logging to its own file.
func runGraph(steps []stepDef, parallel int) error {
	// Step logs can quote command output: root-only directory, 0600 files.
	_ = installlog.EnsurePrivateDir(stepLogDir)
	exe, exeErr := os.Executable()
	if parallel > 1 && exeErr != nil {
		color.Yellow("  ⚠ cannot locate platformctl binary (%v) — running serially", exeErr)
		parallel = 1
	}

	byName := map[string]stepDef{}
	nodes := make([]runner.Node, 0, len(steps))
	for _, s := range steps {
		s := s
		byName[s.name] = s
		nodes = append(nodes, runner.Node{
			Name: s.name,
			Deps: s.deps,
			Skip: s.skip,
			Run: func(ctx context.Context) error {
				// Components record their own progress under their own state keys
				// (e.g. "ingress", not "ingress-nginx"); writing the graph node name
				// here left stale "in_progress" entries that never cleared.
				var err error
				if parallel == 1 {
					err = s.fn(cfg)
				} else {
					err = runChild(ctx, exe, s)
				}
				if err != nil && s.warnOnly {
					color.Yellow("  ⚠ %s: %v (non-fatal)", s.name, err)
					return nil
				}
				return err
			},
		})
	}

	var outMu sync.Mutex
	say := func(f func()) { outMu.Lock(); defer outMu.Unlock(); f() }

	_, err := runner.Run(context.Background(), nodes, runner.Options{
		Concurrency: parallel,
		OnStart: func(name string) {
			if parallel > 1 {
				say(func() { color.Cyan("  ▶ %-14s started  (log: %s)", name, logPath(name)) })
			}
		},
		OnFinish: func(r runner.Result) {
			state.RecordTiming(state.StepTiming{
				Step: r.Name, Start: time.Now().Add(-r.Duration), Duration: r.Duration, Status: string(r.Status),
			})
			say(func() {
				switch r.Status {
				case runner.StatusOK:
					color.Green("  ✓ %-14s %s", r.Name, r.Duration.Round(time.Second))
				case runner.StatusSkipped:
					color.Yellow("  ○ %-14s skipped", r.Name)
				case runner.StatusBlocked:
					color.Yellow("  · %-14s not started (stopped after an earlier failure)", r.Name)
				case runner.StatusFailed:
					color.Red("  ✗ %-14s failed after %s: %v", r.Name, r.Duration.Round(time.Second), r.Err)
					if parallel > 1 {
						printLogTail(logPath(r.Name), 30)
					}
				}
			})
		},
	})
	return err
}

// stepLogDir holds the per-step logs (tests point it elsewhere).
var stepLogDir = state.DefaultLogDir

func logPath(step string) string { return filepath.Join(stepLogDir, step+".log") }

func runChild(ctx context.Context, exe string, s stepDef) error {
	f, err := installlog.OpenPrivate(logPath(s.name), os.O_TRUNC)
	if err != nil {
		return err
	}
	defer f.Close()
	fmt.Fprintf(f, "# platformctl %s — %s\n", strings.Join(s.args, " "), time.Now().UTC().Format(time.RFC3339))

	// Every line of the step's output is redacted before it reaches the file.
	w := redact.NewWriter(f)
	defer w.Flush()
	c := exec.CommandContext(ctx, exe, s.args...)
	c.Stdout, c.Stderr = w, w
	// A process the step leaves running must not keep the copy open.
	c.WaitDelay = 30 * time.Second
	c.Env = append(childEnviron(os.Environ(), envFileKeys(envFilePath)),
		childEnv+"=1", "PLATFORMCTL_AUTO=true", "KUBECONFIG=/etc/rancher/k3s/k3s.yaml")
	if err := c.Run(); err != nil {
		return fmt.Errorf("%w (see %s)", err, logPath(s.name))
	}
	return nil
}

const envFilePath = "/etc/platform/.env"

// childSecretEnv are credentials the parent stores in Kubernetes Secrets;
// child steps read the Secrets and never inherit them.
var childSecretEnv = map[string]bool{"BACKUP_S3_ACCESS_KEY": true, "BACKUP_S3_SECRET_KEY": true, "CAIRN_LICENSE_KEY": true}

// childEnviron drops variables that the saved .env defines. config.Load never
// overrides an existing env var with the file's value, so an inherited stale
// value (e.g. a DOMAIN changed at the interactive prompt, or a secret generated
// this run) would otherwise beat what the parent just saved.
func childEnviron(environ []string, fileKeys map[string]bool) []string {
	out := make([]string, 0, len(environ))
	for _, kv := range environ {
		k, _, _ := strings.Cut(kv, "=")
		if fileKeys[k] || k == childEnv || childSecretEnv[k] {
			continue
		}
		out = append(out, kv)
	}
	return out
}

func envFileKeys(path string) map[string]bool {
	keys := map[string]bool{}
	data, err := os.ReadFile(path)
	if err != nil {
		return keys
	}
	for _, line := range strings.Split(string(data), "\n") {
		line = strings.TrimSpace(line)
		if line == "" || strings.HasPrefix(line, "#") {
			continue
		}
		if k, _, ok := strings.Cut(line, "="); ok && strings.TrimSpace(k) != "" {
			keys[strings.TrimSpace(k)] = true
		}
	}
	return keys
}

func printLogTail(path string, n int) {
	f, err := os.Open(path)
	if err != nil {
		return
	}
	defer f.Close()
	var lines []string
	sc := bufio.NewScanner(f)
	sc.Buffer(make([]byte, 64*1024), 1024*1024)
	for sc.Scan() {
		lines = append(lines, sc.Text())
		if len(lines) > n {
			lines = lines[1:]
		}
	}
	color.Red("    ── last %d lines of %s ──", len(lines), path)
	for _, l := range lines {
		fmt.Printf("    %s\n", l)
	}
}
