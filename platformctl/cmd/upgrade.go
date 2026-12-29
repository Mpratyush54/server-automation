package cmd

import (
	"bufio"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"os"
	"os/exec"
	"regexp"
	"strconv"
	"strings"
	"time"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/backup"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/components"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/diagnostics"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/helm"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/state"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/upgrade"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/versions"
	"github.com/spf13/cobra"
)

var upgradeTo, applyFrom string
var upgradeYes, upgradeDry, upgradeHistory, upgradePatch, upgradeRestore, upgradeUnreleased bool

// upgradeDelegated is set when the run is handed to the target release binary.
var upgradeDelegated bool

const upgradeState = "/var/lib/platformctl/state/upgrade-history.json"

// Every command is bounded, including kubectl exec health requests.
var upgradeRun = func(name string, args ...string) (string, error) {
	ctx, cancel := context.WithTimeout(context.Background(), 25*time.Minute)
	defer cancel()
	c := exec.CommandContext(ctx, name, args...)
	b, e := c.CombinedOutput()
	if e != nil {
		return "", fmt.Errorf("%s failed: %w: %s", name, e, b)
	}
	return strings.TrimSpace(string(b)), nil
}

func uk(args ...string) (string, error) { return upgradeRun("kubectl", args...) }

func init() {
	c := &cobra.Command{Use: "upgrade", Short: "Upgrade a release with backup, health gates and rollback", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		err := redact.Err(runUpgrade(cmd, args))
		if !upgradeDelegated && !upgradeHistory && !upgradeDry {
			sendDiagnostics(diagnostics.KindUpgrade, err)
		}
		return err
	}}
	c.Flags().StringVar(&upgradeTo, "to", "", "target release (default latest stable)")
	c.Flags().StringVar(&applyFrom, "apply-from", "", "internal target-binary handoff")
	_ = c.Flags().MarkHidden("apply-from")
	c.Flags().BoolVar(&upgradeYes, "yes", false, "confirm the displayed release plan")
	c.Flags().BoolVar(&upgradeDry, "dry-run", false, "show plan without changing the install")
	c.Flags().BoolVar(&upgradePatch, "patch-only", false, "allow stable patches in the installed minor only")
	c.Flags().BoolVar(&upgradeHistory, "history", false, "print local upgrade history")
	c.Flags().BoolVar(&upgradeUnreleased, "allow-unreleased", false, "accept a --to release that is not published (testing a local build whose binary and images are on this host)")
	c.Flags().StringVar(&licenseKeyFile, "license-key-file", "", "file holding the Cairn license key (or set CAIRN_LICENSE_KEY)")
	c.Flags().BoolVar(&upgradeRestore, "restore-failed-migration", false, "explicitly permit restoring configured PostgreSQL backup after an irreversible migration fails; age identity on stdin")
	rootCmd.AddCommand(c)
}
func runUpgrade(cmd *cobra.Command, _ []string) (runErr error) {
	if !upgradeHistory {
		if _, e := upgrade.Parse(Version); e != nil {
			return fmt.Errorf("this platformctl was not built as a release; install a release binary (install.sh) to use upgrade")
		}
	}
	hostKubeconfig()
	if upgradeHistory {
		h, e := upgrade.ReadHistory(upgradeState)
		if e != nil {
			return e
		}
		return json.NewEncoder(cmd.OutOrStdout()).Encode(h)
	}
	current := Version
	if _, e := upgrade.Parse(cfg.ImageTag); e == nil {
		current = cfg.ImageTag
	}
	history, e := upgrade.ReadHistory(upgradeState)
	if e != nil {
		return e
	}
	for _, record := range history {
		if record.Status == "succeeded" {
			current = record.To
		}
	}
	if applyFrom != "" {
		current = applyFrom
	}
	upgrade.AllowUnreleased = upgradeUnreleased
	var r upgrade.Release
	if upgradePatch && upgradeTo == "" {
		r, e = upgrade.PatchMetadata(current)
	} else {
		r, e = upgrade.Metadata(upgradeTo)
	}
	if e != nil {
		return e
	}
	if e = upgrade.Compatible(current, r.Tag, r.Rules, upgradePatch); e != nil {
		return e
	}
	fmt.Fprintf(cmd.OutOrStdout(), "Upgrade %s -> %s\n%s\nBreaking notes: %s\n", current, r.Tag, r.Notes, r.Rules.BreakingNotes)
	if applyFrom == "" && strings.TrimPrefix(Version, "v") != strings.TrimPrefix(r.Tag, "v") {
		dir, e := os.MkdirTemp("", "platformctl-upgrade-")
		if e != nil {
			return e
		}
		defer os.RemoveAll(dir)
		binary, e := upgrade.Download(r.Tag, dir)
		if e != nil {
			return e
		}
		args := []string{"upgrade", "--to", r.Tag, "--apply-from", current}
		if upgradeYes {
			args = append(args, "--yes")
		}
		if upgradeDry {
			args = append(args, "--dry-run")
		}
		if upgradePatch {
			args = append(args, "--patch-only")
		}
		if upgradeRestore {
			args = append(args, "--restore-failed-migration")
		}
		if upgradeUnreleased {
			args = append(args, "--allow-unreleased")
		}
		if licenseKeyFile != "" {
			args = append(args, "--license-key-file", licenseKeyFile)
		}
		upgradeDelegated = true
		child := exec.Command(binary, args...)
		child.Stdin = cmd.InOrStdin()
		child.Stdout = cmd.OutOrStdout()
		child.Stderr = cmd.ErrOrStderr()
		return child.Run()
	}
	if strings.TrimPrefix(Version, "v") != strings.TrimPrefix(r.Tag, "v") {
		return fmt.Errorf("target binary version does not match release")
	}
	unlock, e := state.AcquireLock("upgrade")
	if e != nil {
		return e
	}
	defer unlock()
	if !upgradeDry {
		cfg.RegisterSecrets()
		sess := startRunLog("upgrade")
		defer func() {
			if runErr != nil {
				sess.Note(fmt.Sprintf("upgrade failed: %v", runErr))
			}
			sess.Close()
		}()
	}
	if e = upgradePreflight(); e != nil {
		return fmt.Errorf("preflight refused upgrade: %w", e)
	}
	if !upgradeDry {
		if e = licenseGate(cmd.OutOrStdout()); e != nil {
			return e
		}
	}
	if e = components.SyncCredentialsFromCluster(cfg); e != nil {
		return fmt.Errorf("read current cluster credentials before taking database backup: %w", e)
	}
	if !upgradeDry {
		cfg.RegisterSecrets()
		// Console logs and backup env files of earlier installs (docs/operations/upgrades.md).
		cleanupLegacyFiles(cmd.OutOrStdout(), cmd.InOrStdin(), upgradeYes)
	}
	cfg.ImageTag = strings.TrimPrefix(r.Tag, "v")
	api, portal, e := components.ResolveUpgradeImages(cfg)
	if e != nil {
		return e
	}
	plan, e := upgradePlan(api, portal)
	if e != nil {
		return e
	}
	b, _ := json.MarshalIndent(plan, "", "  ")
	fmt.Fprintf(cmd.OutOrStdout(), "Plan: backup -> target migrations -> changed charts (atomic) -> images -> health gates\n%s\n", b)
	compPlan := componentPlan(cfg)
	printComponentPlan(cmd.OutOrStdout(), profileLabel(cfg), compPlan)
	if upgradeDry {
		return nil
	}
	reader := bufio.NewReader(cmd.InOrStdin())
	if len(plan.Charts) == 0 && len(plan.Images) == 0 && strings.TrimPrefix(current, "v") == strings.TrimPrefix(r.Tag, "v") {
		fmt.Fprintln(cmd.OutOrStdout(), "Already at the requested release and pins.")
		if len(compPlan) > 0 && !upgradeYes {
			fmt.Fprint(cmd.OutOrStdout(), "Reconcile these components? [y/N] ")
			line, _ := reader.ReadString('\n')
			if strings.TrimSpace(strings.ToLower(line)) != "y" {
				return fmt.Errorf("upgrade cancelled")
			}
		}
		// Also repairs installs upgraded by a platformctl that kept the tag in memory only.
		if e := persistUpgradedTag(cfg.ImageTag); e != nil {
			return e
		}
		resume, e := suspendUpgradeUpdater()
		if e != nil {
			return e
		}
		components.UsePlatformImages(api, portal)
		e = applyComponentPlan(cfg, r.Tag, compPlan)
		if e == nil {
			e = finishUpgradeInstallation()
		}
		if e != nil {
			if re := resume(); re != nil {
				return fmt.Errorf("%w; resume updater: %v", e, re)
			}
			return e
		}
		return resume()
	}
	if !upgradeYes {
		fmt.Fprint(cmd.OutOrStdout(), "Apply this upgrade? [y/N] ")
		line, _ := reader.ReadString('\n')
		if strings.TrimSpace(strings.ToLower(line)) != "y" {
			return fmt.Errorf("upgrade cancelled")
		}
	}
	resumeUpdater, e := suspendUpgradeUpdater()
	if e != nil {
		return e
	}
	completed := false
	defer func() {
		if !completed {
			if e := resumeUpdater(); e != nil {
				fmt.Fprintln(cmd.ErrOrStderr(), "could not restore auto-update schedule:", e)
			}
		}
	}()
	var backupID string
	h := upgrade.Hooks{
		Backup: func() (string, error) { var e error; backupID, e = upgradeBackup(current); return backupID, e },
		Migrate: func() error {
			e := components.RunAPIMigrations(cfg, api)
			if e == nil || !r.Rules.Irreversible {
				return e
			}
			if !upgradeRestore {
				if upgradeYes {
					return fmt.Errorf("%w; irreversible migration failed; restore requires --restore-failed-migration and an age identity", e)
				}
				fmt.Fprint(cmd.OutOrStdout(), "Irreversible migration failed. Restore PostgreSQL from the pre-upgrade backup? [y/N] ")
				line, _ := reader.ReadString('\n')
				if strings.TrimSpace(strings.ToLower(line)) != "y" {
					return e
				}
			}
			bc, ce := readResolvedBackupConfig("/etc/platform/backup.json")
			if ce != nil {
				if os.IsNotExist(ce) {
					resume, re := (backup.HostDriver{}).Quiesce()
					if re != nil {
						return fmt.Errorf("%w; stop API writers before database restore: %v", e, re)
					}
					re = components.RestoreUpgradeDatabase(cfg, backupID)
					resumeErr := resume()
					if re != nil || resumeErr != nil {
						return fmt.Errorf("%w; local database restore=%v; resume API=%v", e, re, resumeErr)
					}
					if re = upgradeHealth(); re != nil {
						return fmt.Errorf("%w; local dump restored but recovery health failed: %v", e, re)
					}
					return fmt.Errorf("%w; pre-upgrade local database dump restored", e)
				}
				return fmt.Errorf("%w; encrypted restore unavailable: %v; use the recorded local dump with the recovery runbook", e, ce)
			}
			fmt.Fprintln(cmd.ErrOrStderr(), "Reading the backup age identity from stdin (finish with EOF).")
			identity, ce := readIdentity(reader)
			if ce != nil {
				return fmt.Errorf("%w; restore identity: %v", e, ce)
			}
			defer clear(identity)
			ce = backup.Restore(bc.Target, backupID, "postgres", identity, backup.HostDriver{MinioAlias: bc.MinioAlias})
			if ce != nil {
				return fmt.Errorf("%w; database restore failed: %v", e, ce)
			}
			if ce = upgradeHealth(); ce != nil {
				return fmt.Errorf("%w; database restored but recovery health failed: %v", e, ce)
			}
			return fmt.Errorf("%w; pre-upgrade PostgreSQL backup restored", e)
		},
		Chart: func(c upgrade.Chart) error {
			pin := versions.Get(c.Chart)
			if e := helm.CacheChart(pin); e != nil {
				return e
			}
			_, e := upgradeRun("helm", "upgrade", c.Name, pin.CacheFile(), "-n", c.Namespace, "--reuse-values", "--atomic", "--timeout", "10m")
			return e
		},
		RollbackChart: func(c upgrade.Chart) error {
			_, e := upgradeRun("helm", "rollback", c.Name, strconv.Itoa(c.Revision), "-n", c.Namespace, "--wait", "--timeout", "10m")
			return e
		},
		Image: func(i upgrade.Image, rollback bool) error {
			image := i.After
			if rollback {
				image = i.Before
			}
			_, e := uk("-n", "platform", "set", "image", "deployment/"+i.Deployment, i.Container+"="+image)
			return e
		},
		Health: upgradeHealth,
		Save:   saveUpgradeHistory,
		Commit: func() error { return persistUpgradedTag(cfg.ImageTag) },
	}
	backupContainerUploads(cmd.ErrOrStderr(), os.Getenv("PLATFORMCTL_BACKUP_ROOT"))
	// Re-applying the platform step after the transaction keeps these exact images.
	components.UsePlatformImages(api, portal)
	// RBAC the new API needs (alerting, synthetics) exists before it starts,
	// so its first requests do not fail with 403 until the telemetry step runs.
	if e = components.ApplyFullProfileAPIAccess(cfg); e != nil {
		return fmt.Errorf("apply API RBAC before the rollout (nothing changed yet): %w", e)
	}
	if e = upgrade.Apply(upgrade.Record{From: current, To: r.Tag, Plan: plan}, h); e != nil {
		return e
	}
	if e = applyComponentPlan(cfg, r.Tag, compPlan); e != nil {
		return e
	}
	if e = finishUpgradeInstallation(); e != nil {
		return e
	}
	if e = resumeUpdater(); e != nil {
		return fmt.Errorf("release is healthy; resume digest-refresh schedule: %w", e)
	}
	completed = true
	// Hand-made pull/SDK secrets that Cairn manages now: one line, never fails the upgrade.
	upgradeSecretsNotice(cmd.OutOrStdout())
	return nil
}

// upgradeEnvFile is the saved host configuration (tests override it).
var upgradeEnvFile = "/etc/platform/.env"

// persistUpgradedTag records the release in /etc/platform/.env (atomic
// write-and-rename) so later `install`/`provision` runs use the upgraded images
// instead of rolling the API back or pulling images that do not exist for the
// old tag. It runs only after the health gate passed; a rolled-back upgrade
// never changes the file, so it keeps the previous tag.
func persistUpgradedTag(tag string) error {
	tag = strings.TrimPrefix(tag, "v")
	if _, e := upgrade.Parse(tag); e != nil {
		return fmt.Errorf("refusing to persist image tag %q: %w", tag, e)
	}
	if e := config.UpsertEnvKey(upgradeEnvFile, "PLATFORM_IMAGE_TAG", tag); e != nil {
		return fmt.Errorf("record PLATFORM_IMAGE_TAG=%s in %s: %w", tag, upgradeEnvFile, e)
	}
	return nil
}

func finishUpgradeInstallation() error {
	executable, e := os.Executable()
	if e != nil {
		return e
	}
	if e = upgrade.InstallBinary(executable, "/usr/local/bin/platformctl"); e != nil {
		return fmt.Errorf("release is healthy; install target platformctl in /usr/local/bin before enabling auto-update: %w", e)
	}
	if e = components.InstallAutoUpdate(cfg); e != nil {
		return fmt.Errorf("release is healthy; auto-update schedule needs repair: %w", e)
	}
	// This server only; the others refresh theirs with `platformctl update`.
	refreshLocalKubeVIP(os.Stdout)
	return nil
}

// Only legacy digest-only schedules bypass the provision lock. Suspend them
// before taking the backup; schedules already using upgrade share our lock.
func suspendUpgradeUpdater() (func() error, error) {
	raw, e := uk("-n", "platform", "get", "cronjob", "platform-auto-update", "--ignore-not-found", "-o", "json")
	if e != nil {
		return nil, e
	}
	if raw == "" {
		return func() error { return nil }, nil
	}
	type jobSpec struct {
		Template struct {
			Spec struct{ Containers []struct{ Command []string } }
		}
	}
	var cron struct {
		Spec struct {
			Suspend     bool
			JobTemplate struct{ Spec jobSpec }
		}
		Status struct{ Active []json.RawMessage }
	}
	if e = json.Unmarshal([]byte(raw), &cron); e != nil {
		return nil, e
	}
	for _, c := range cron.Spec.JobTemplate.Spec.Template.Spec.Containers {
		for _, arg := range c.Command {
			if arg == "--patch-only" {
				return func() error { return nil }, nil
			}
		}
	}
	prior := cron.Spec.Suspend
	resume := func() error {
		_, e := uk("-n", "platform", "patch", "cronjob", "platform-auto-update", "--type=merge", "-p", fmt.Sprintf(`{"spec":{"suspend":%t}}`, prior))
		return e
	}
	// Suspend first so no new run starts, then wait for a run already in
	// progress (it fires every 15 minutes) instead of refusing the upgrade.
	if _, e = uk("-n", "platform", "patch", "cronjob", "platform-auto-update", "--type=merge", "-p", `{"spec":{"suspend":true}}`); e != nil {
		return nil, e
	}
	for attempt := 0; ; attempt++ {
		raw, e = uk("-n", "platform", "get", "cronjob", "platform-auto-update", "-o", "json")
		if e == nil {
			cron.Status.Active = nil
			e = json.Unmarshal([]byte(raw), &cron)
		}
		if e == nil && len(cron.Status.Active) == 0 {
			return resume, nil
		}
		if e != nil || attempt >= legacyUpdaterWaitAttempts {
			re := resume()
			if e == nil {
				return nil, fmt.Errorf("the legacy platform-auto-update Job is still running after %s; retry when it finishes (resume=%v)", time.Duration(legacyUpdaterWaitAttempts)*legacyUpdaterWaitInterval, re)
			}
			return nil, fmt.Errorf("cannot read the auto-update schedule after suspending it (read=%v, resume=%v)", e, re)
		}
		if attempt == 0 {
			fmt.Println("  · Waiting for the running auto-update Job to finish")
		}
		time.Sleep(legacyUpdaterWaitInterval)
	}
}

var (
	legacyUpdaterWaitAttempts = 36
	legacyUpdaterWaitInterval = 5 * time.Second
)
func upgradePlan(api, portal string) (upgrade.Plan, error) {
	raw, e := upgradeRun("helm", "list", "-A", "-o", "json")
	if e != nil {
		return upgrade.Plan{}, e
	}
	var releases []struct{ Name, Namespace, Chart, Revision string }
	if e = json.Unmarshal([]byte(raw), &releases); e != nil {
		return upgrade.Plan{}, e
	}
	var installed []upgrade.Chart
	pins := map[string]string{}
	for _, p := range versions.All() {
		pins[p.Name] = p.Version
		for _, r := range releases {
			// Exact chart-name match: a "loki-" prefix also matches
			// "loki-stack-2.10.3", and upgrading that release to the loki chart
			// with --reuse-values fails (and would discard its data). The
			// loki-stack -> loki move is a migration done by the telemetry step.
			name, version, ok := versions.SplitChartRef(r.Chart)
			if !ok || name != p.BaseName() {
				continue
			}
			rev, e := strconv.Atoi(r.Revision)
			if e != nil || rev < 1 {
				return upgrade.Plan{}, fmt.Errorf("invalid Helm revision")
			}
			installed = append(installed, upgrade.Chart{Name: r.Name, Namespace: r.Namespace, Chart: p.Name, Version: version, Revision: rev})
		}
	}
	var images []upgrade.Image
	for _, x := range []struct{ d, c, target string }{{"platform-api", "api", api}, {"platform-portal", "portal", portal}} {
		old, e := uk("-n", "platform", "get", "deployment", x.d, "-o", "jsonpath={.spec.template.spec.containers[?(@.name=='"+x.c+"')].image}")
		if e != nil {
			return upgrade.Plan{}, e
		}
		if old == "" {
			return upgrade.Plan{}, fmt.Errorf("missing %s image", x.d)
		}
		if !strings.Contains(old, "@sha256:") && !upgrade.AllowUnreleased {
			// Installs from v1.2.0 and earlier run tag-only images. The pods report
			// the exact digest they run; pin the rollback target to it instead of
			// asking for a separate `platformctl update` first.
			if pinned, ok := runningDigest(x.d, x.c, old); ok {
				old = pinned
			}
		}
		if !strings.Contains(old, "@sha256:") && !unreleasedRollbackImage(old, x.target) {
			if upgrade.AllowUnreleased {
				return upgrade.Plan{}, fmt.Errorf("%s uses the mutable tag %s; with --allow-unreleased it must be in the same repository as %s and present on this node so a rollback can restore it", x.d, old, x.target)
			}
			return upgrade.Plan{}, fmt.Errorf("%s uses a mutable tag; run platformctl update to pin images before a release upgrade", x.d)
		}
		images = append(images, upgrade.Image{Deployment: x.d, Container: x.c, Before: old, After: x.target})
	}
	return upgrade.Compute(installed, pins, images), nil
}

var sha256Digest = regexp.MustCompile(`^sha256:[0-9a-f]{64}$`)

// runningDigest returns image pinned to the digest its running pods report
// (status.containerStatuses[].imageID), e.g. ghcr.io/x/platform-api:1.2.0 ->
// ghcr.io/x/platform-api:1.2.0@sha256:…. It succeeds only when every pod of
// the deployment reports the same digest from the same repository, so a
// rollback restores exactly what ran.
func runningDigest(deployment, container, image string) (string, bool) {
	out, e := uk("-n", "platform", "get", "pods", "-l", "app="+deployment, "-o",
		`jsonpath={range .items[*]}{.status.containerStatuses[?(@.name=='`+container+`')].imageID}{"\n"}{end}`)
	if e != nil {
		return "", false
	}
	repo := func(ref string) string {
		ref, _, _ = strings.Cut(ref, "@")
		if i := strings.LastIndex(ref, ":"); i > strings.LastIndex(ref, "/") {
			ref = ref[:i]
		}
		return ref
	}
	digest := ""
	for _, line := range strings.Split(strings.TrimSpace(out), "\n") {
		id := strings.TrimPrefix(strings.TrimSpace(line), "docker-pullable://")
		if id == "" {
			continue
		}
		r, d, ok := strings.Cut(id, "@")
		if !ok || !sha256Digest.MatchString(d) || r != repo(image) || (digest != "" && d != digest) {
			return "", false
		}
		digest = d
	}
	if digest == "" {
		return "", false
	}
	base, _, _ := strings.Cut(image, "@")
	return base + "@" + digest, true
}

// upgradeImageOnNode is swapped in tests.
var upgradeImageOnNode = components.ImagePresentLocally

// unreleasedRollbackImage accepts a deployed image without a registry digest
// only when testing a local build (--allow-unreleased): an install from local
// images runs a mutable tag such as platform-api:1.99.0-test.1, and the next
// local build has another tag. Rollback restores that tag, so it must name the
// same repository as the target and already be in containerd on this node
// (nothing is pulled). Release upgrades still require digest-pinned images.
func unreleasedRollbackImage(old, target string) bool {
	if !upgrade.AllowUnreleased {
		return false
	}
	if old == target {
		return true
	}
	repo := func(image string) string {
		image, _, _ = strings.Cut(image, "@")
		if i := strings.LastIndex(image, ":"); i > strings.LastIndex(image, "/") {
			image = image[:i]
		}
		return image
	}
	return repo(old) == repo(target) && upgradeImageOnNode(old)
}

func upgradePreflight() error {
	out, e := upgradeRun("sh", "-c", `df -Pk /var/lib | awk 'NR==2 {print $4}'; awk '/MemAvailable:/ {print $2}' /proc/meminfo`)
	if e != nil {
		return e
	}
	f := strings.Fields(out)
	if len(f) != 2 {
		return fmt.Errorf("cannot determine disk/RAM headroom")
	}
	disk, de := strconv.ParseInt(f[0], 10, 64)
	ram, re := strconv.ParseInt(f[1], 10, 64)
	if de != nil || re != nil {
		return fmt.Errorf("cannot determine disk/RAM headroom")
	}
	if e = headroomError(disk, ram); e != nil {
		return e
	}
	for _, ns := range []string{"platform", "databases", "storage"} {
		// A Job pod that is starting or finishing (the auto-update CronJob runs
		// every 15 minutes) is briefly not Ready. Wait for it instead of
		// refusing; a service pod that is not Ready still refuses at once.
		for attempt := 0; ; attempt++ {
			raw, e := uk("-n", ns, "get", "pods", "-o", "json")
			if e != nil {
				return e
			}
			e = healthyPods([]byte(raw))
			var jp *jobPodNotReady
			if e != nil && errors.As(e, &jp) && attempt < jobPodWaitAttempts {
				time.Sleep(jobPodWaitInterval)
				continue
			}
			if e != nil {
				return fmt.Errorf("repair pods in %s first: %w", ns, e)
			}
			break
		}
	}
	if e = checkActiveOperations(); e != nil {
		return e
	}
	if _, e = os.Stat("/etc/platform/backup.json"); e == nil {
		bc, e := readResolvedBackupConfig("/etc/platform/backup.json")
		if e != nil {
			return e
		}
		if e = bc.Validate(); e != nil {
			return e
		}
		if e = upgradeBackupTools(bc); e != nil {
			return e
		}
		t, e := backup.ParseTarget(bc.Target)
		if e != nil {
			return e
		}
		_, e = (backup.Store{Target: t}).List()
		if e != nil {
			return fmt.Errorf("backup target unreachable: %w", e)
		}
	} else if !os.IsNotExist(e) {
		return e
	}
	return nil
}

// upgradeBackupTools refuses before anything changes (and in --dry-run) when
// the encrypted pre-upgrade backup would fail for a missing host tool, e.g.
// sqlite3 for the k3s SQLite datastore, which provision does not install.
func upgradeBackupTools(bc backup.Config) error {
	if e := backup.CheckTools(captureTools(bc)); e != nil {
		return fmt.Errorf("the encrypted backup taken before the upgrade cannot run: %w; install them (for example: sudo apt-get install -y sqlite3 jq) and retry", e)
	}
	return nil
}

// headroomError names the resource that is short and how much is there
// (sizes in KiB, as df -k and /proc/meminfo report them).
func headroomError(diskKiB, ramKiB int64) error {
	const minDisk, minRAM = 2 * 1024 * 1024, 512 * 1024
	if diskKiB < minDisk {
		return fmt.Errorf("only %d MiB free under /var/lib; the backup and new images need at least 2 GiB: free space there (for example old local backups in /var/lib/platform/backups) and retry", diskKiB/1024)
	}
	if ramKiB < minRAM {
		return fmt.Errorf("only %d MiB of RAM available; the upgrade needs at least 512 MiB: stop other workloads on this server and retry", ramKiB/1024)
	}
	return nil
}

func healthyPods(raw []byte) error {
	var list struct {
		Items []struct {
			Metadata struct {
				Name            string
				OwnerReferences []struct{ Kind string } `json:"ownerReferences"`
			}
			Status struct {
				Phase      string
				Conditions []struct{ Type, Status string }
			}
		}
	}
	if e := json.Unmarshal(raw, &list); e != nil {
		return e
	}
	var jobPod *jobPodNotReady
	for _, p := range list.Items {
		if p.Status.Phase == "Succeeded" {
			continue
		}
		// A finished, failed Job pod (a nightly backup, or a backup or upgrade
		// started from the portal) is history, not an unhealthy service; it
		// would otherwise block every retry of a failed upgrade.
		if p.Status.Phase == "Failed" && len(p.Metadata.OwnerReferences) > 0 && p.Metadata.OwnerReferences[0].Kind == "Job" {
			continue
		}
		ready := false
		for _, c := range p.Status.Conditions {
			if c.Type == "Ready" && c.Status == "True" {
				ready = true
			}
		}
		if p.Status.Phase != "Running" || !ready {
			if len(p.Metadata.OwnerReferences) > 0 && p.Metadata.OwnerReferences[0].Kind == "Job" {
				jobPod = &jobPodNotReady{name: p.Metadata.Name}
				continue
			}
			return fmt.Errorf("pod %s is not Ready", p.Metadata.Name)
		}
	}
	if jobPod != nil {
		return jobPod
	}
	return nil
}

// jobPodNotReady reports a Job pod that is not Ready while every service pod
// is; the preflight waits for it rather than refusing straight away.
type jobPodNotReady struct{ name string }

func (e *jobPodNotReady) Error() string { return fmt.Sprintf("pod %s is not Ready", e.name) }

var (
	jobPodWaitAttempts = 24
	jobPodWaitInterval = 5 * time.Second
)

func upgradeBackup(source string) (string, error) {
	if _, e := os.Stat("/etc/platform/backup.json"); e == nil {
		c, e := readResolvedBackupConfig("/etc/platform/backup.json")
		if e != nil {
			return "", e
		}
		warnLocal(c)
		if e = backup.CheckTools(captureTools(c)); e != nil {
			return "", e
		}
		m, e := backup.Create(c, source, backup.HostDriver{MinioAlias: c.MinioAlias})
		return m.ID, e
	} else if !os.IsNotExist(e) {
		return "", e
	}
	fmt.Fprintln(os.Stderr, "WARNING: backups are not configured; taking a LOCAL ONLY database and credentials backup; this does not protect against disk loss.")
	return components.BackupPlatformDatabase(cfg, os.Getenv("PLATFORMCTL_BACKUP_ROOT"))
}
func upgradeHealth() error {
	for _, d := range []string{"platform-api", "platform-portal"} {
		if _, e := uk("-n", "platform", "rollout", "status", "deploy/"+d, "--timeout=300s"); e != nil {
			return e
		}
	}
	installed, e := uk("-n", "argocd", "get", "service", "argocd-server", "--ignore-not-found", "-o", "name")
	if e != nil {
		return e
	}
	for _, probe := range upgradeHealthProbes(installed != "") {
		var last error
		for i := 0; i < 12; i++ {
			_, last = uk("-n", "platform", "exec", "deploy/platform-api", "-c", "api", "--", "node", "-e", healthProbeScript, probe.URL, probe.On404)
			if last == nil {
				break
			}
			time.Sleep(5 * time.Second)
		}
		if last != nil {
			return fmt.Errorf("endpoint %s: %w", probe.URL, last)
		}
	}
	return nil
}

// healthProbe is one in-cluster endpoint that must answer 200 after an upgrade
// and after a rollback. On404 handles endpoints an older release lacks (the
// rollback target, e.g. v1.2.0): "" means 404 fails, "skip" accepts it, and a
// URL is probed instead (and must answer 200).
type healthProbe struct{ URL, On404 string }

// healthProbeScript runs inside the API container (node is always there):
// argv[1] = URL, argv[2] = On404.
const healthProbeScript = `(async()=>{const get=u=>fetch(u,{signal:AbortSignal.timeout(15000)});let r=await get(process.argv[1]);const f=process.argv[2]||"";if(r.status===404&&f==="skip")return;if(r.status===404&&f)r=await get(f);if(r.status!==200){console.error(r.url+" answered "+r.status);process.exit(1)}})().catch(e=>{console.error(String(e));process.exit(1)})`

const apiInternal = "http://platform-api.platform.svc.cluster.local:3000"

// upgradeHealthProbes lists the gate endpoints. /api/health/schema proves the
// database schema matches the API (a rolled-back schema with dropped columns
// passes /api/health/ready but fails every project query). Argo CD is served
// under a root path (/argocd), so its "/" is 404; /healthz answers regardless.
func upgradeHealthProbes(argoInstalled bool) []healthProbe {
	probes := []healthProbe{
		{URL: apiInternal + "/api/health/ready", On404: apiInternal + "/api/health"},
		{URL: apiInternal + "/api/health/schema", On404: "skip"},
		{URL: "http://platform-portal.platform.svc.cluster.local"},
		{URL: apiInternal + "/api/oauth/.well-known/openid-configuration"},
	}
	if argoInstalled {
		probes = append(probes, healthProbe{URL: "http://argocd-server.argocd.svc.cluster.local/healthz"})
	}
	return probes
}

func saveUpgradeHistory(r upgrade.Record) error {
	b, e := upgrade.AppendHistory(upgradeState, r)
	if e != nil {
		return e
	}
	// ConfigMaps are limited to 1 MiB. Keep the complete local audit log and
	// publish only its most recent events once the mirror approaches that cap.
	var recent []upgrade.Record
	if e = json.Unmarshal(b, &recent); e != nil {
		return e
	}
	for len(b) > 800*1024 && len(recent) > 1 {
		recent = recent[1:]
		b, e = json.Marshal(recent)
		if e != nil {
			return e
		}
	}
	manifest, _ := json.Marshal(map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]string{"name": "platform-upgrade-history", "namespace": "platform"}, "data": map[string]string{"history.json": string(b)}})
	ctx, cancel := context.WithTimeout(context.Background(), time.Minute)
	defer cancel()
	c := exec.CommandContext(ctx, "kubectl", "apply", "--server-side", "--field-manager=platformctl-upgrade", "-f", "-")
	c.Stdin = strings.NewReader(string(manifest))
	out, e := c.CombinedOutput()
	if e != nil {
		return fmt.Errorf("publish history ConfigMap: %w: %s", e, out)
	}
	return nil
}
