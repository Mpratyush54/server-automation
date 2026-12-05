package cmd

import (
	"bytes"
	"encoding/json"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"
	"time"

	"filippo.io/age"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/backup"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/components"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/shell"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/state"
	"github.com/fatih/color"
	"github.com/spf13/cobra"
)

var backupAll, backupVerbose bool
var backupConfigPath, backupTarget, restoreID, restoreComponent string
var restoreConfirm bool
var restorePITR, restoreSourceServer string

func backupSettings() (backup.Config, error) {
	c, e := backup.ReadConfig(backupConfigPath)
	if e != nil {
		return c, e
	}
	if backupTarget != "" {
		c.Target = backupTarget
	}
	if c.Target, e = resolveArchiveTarget(c.Target); e != nil {
		return c, e
	}
	return c, c.Validate()
}

// readResolvedBackupConfig reads backup.json and resolves the "external"
// target to the off-site target's archive URL, loading its credentials into
// memory for the built-in S3 client.
func readResolvedBackupConfig(file string) (backup.Config, error) {
	c, e := backup.ReadConfig(file)
	if e != nil {
		return c, e
	}
	c.Target, e = resolveArchiveTarget(c.Target)
	return c, e
}

func warnLocal(c backup.Config) {
	t, _ := backup.ParseTarget(c.Target)
	if !t.Remote {
		fmt.Fprintln(os.Stderr, "WARNING: local backups do not protect against server or disk loss; use an off-site S3/R2/B2 target.")
	} else if !strings.HasPrefix(c.Target, "s3://"+backup.MCAlias+"/") {
		// The off-site backup target (#186) needs no reminder.
		fmt.Fprintln(os.Stderr, "Ensure the configured S3 alias is off-site; bundled MinIO does not protect against node loss.")
	}
}
func hostKubeconfig() {
	if os.Getenv("KUBECONFIG") == "" {
		os.Setenv("KUBECONFIG", "/etc/rancher/k3s/k3s.yaml")
	}
}

func captureTools(c backup.Config) []string {
	t, _ := backup.ParseTarget(c.Target)
	tools := backup.RequiredTools(c.Components, t.Remote, false)
	if _, e := os.Stat("/var/lib/rancher/k3s/server/db/etcd"); e == nil {
		// embedded etcd: snapshots use `k3s etcd-snapshot`, not sqlite3
		out := tools[:0]
		for _, v := range tools {
			if v != "sqlite3" {
				out = append(out, v)
			}
		}
		tools = out
	}
	return tools
}

func runFullBackup() error {
	c, e := backupSettings()
	if e != nil {
		return e
	}
	warnLocal(c)
	if e = backup.CheckTools(captureTools(c)); e != nil {
		return e
	}
	unlock, e := state.AcquireLock("backup")
	if e != nil {
		return e
	}
	defer unlock()
	start := time.Now()
	// Progress goes to stderr: stdout carries only the backup ID (scripts read it).
	m, e := backup.Create(c, Version, backup.HostDriver{MinioAlias: c.MinioAlias, Quiet: !backupVerbose, Progress: os.Stderr})
	if se := backup.PublishStatus("backup", m.ID, start, m, e); se != nil {
		fmt.Fprintln(os.Stderr, "backup status publication failed:", se)
	}
	if e != nil {
		return e
	}
	fmt.Println(m.ID)
	return nil
}

var provisionRestoreFrom, provisionRestoreID string

// wrapProvisionRestore adds `provision --restore-from <target> <id>`: the age
// identity is read from stdin BEFORE provisioning (so a bad key fails fast),
// kept in memory only, and used for a full logical restore once the fresh
// cluster is healthy.
func wrapProvisionRestore() {
	provision := provisionCmd.RunE
	provisionCmd.Args = cobra.MaximumNArgs(1)
	provisionCmd.Use = "provision [backup-id]"
	provisionCmd.RunE = func(cmd *cobra.Command, args []string) error {
		if provisionRestoreFrom == "" {
			if len(args) > 0 || provisionRestoreID != "" {
				return fmt.Errorf("a backup ID needs --restore-from <target>")
			}
			return provision(cmd, args)
		}
		id := provisionRestoreID
		if len(args) == 1 {
			if id != "" && id != args[0] {
				return fmt.Errorf("conflicting backup IDs %q and %q", id, args[0])
			}
			id = args[0]
		}
		if id == "" {
			return fmt.Errorf("--restore-from needs a backup ID (positional or --restore-id); on a configured server, list them with `platformctl backup list`; on a fresh server, inspect the target with `ls <backup-directory>/` (file://) or the AWS CLI against the S3 prefix (see docs/operations/backups.md) and choose a backup ID directory containing backup.json")
		}
		if !cfg.NonInteractive {
			return fmt.Errorf("--restore-from requires --auto: stdin carries the age identity, not interactive answers")
		}
		// "external" is the off-site target configured by this provision.
		if provisionRestoreFrom != backup.ExternalTargetKeyword {
			if _, e := backup.ParseTarget(provisionRestoreFrom); e != nil {
				return e
			}
		}
		identity, e := readIdentity(cmd.InOrStdin())
		if e != nil {
			return e
		}
		defer clear(identity)
		if e = provision(cmd, args[:0]); e != nil {
			return e
		}
		color.Cyan("\n  ■ Restoring backup %s from %s", id, provisionRestoreFrom)
		return runRestore(provisionRestoreFrom, id, "", identity)
	}
	provisionCmd.Flags().StringVar(&provisionRestoreFrom, "restore-from", "", "after provisioning, restore a backup from this target (external = the off-site target set up by this provision, or file:///...); age identity on stdin, requires --auto")
	provisionCmd.Flags().StringVar(&provisionRestoreID, "restore-id", "", "backup ID to restore with --restore-from (or pass it as the positional argument)")
}

func init() {
	wrapProvisionRestore()
	backupCmd.Short = "Back up credentials locally, or all configured components encrypted with --all"
	backupCmd.Args = cobra.NoArgs
	backupCmd.PersistentFlags().StringVar(&backupConfigPath, "backup-config", "/etc/platform/backup.json", "backup configuration (contains only the public age recipient)")
	backupCmd.PersistentFlags().StringVar(&backupTarget, "target", "", "override the configured target: external (the off-site target) or file:///path")
	backupCmd.Flags().BoolVar(&backupAll, "all", false, "create encrypted component backup and enforce retention")
	backupCmd.Flags().BoolVar(&backupVerbose, "verbose", false, "with --all, show the raw kubectl, database dump and snapshot output (shown on failure anyway)")
	backupCmd.AddCommand(&cobra.Command{Use: "list", Short: "List complete backups on the target", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		c, e := backupSettings()
		if e != nil {
			return e
		}
		t, e := backup.ParseTarget(c.Target)
		if e != nil {
			return e
		}
		items, incomplete, e := (backup.Store{Target: t}).ListWithIncomplete()
		if e != nil {
			return e
		}
		warnIncompleteBackups(cmd.ErrOrStderr(), incomplete)
		return json.NewEncoder(cmd.OutOrStdout()).Encode(items)
	}})
	var recipient string
	var componentNames []string
	var keep backup.Retention
	initCmd := &cobra.Command{Use: "init", Short: "Configure backups; print a new private identity once without saving it", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		var private string
		if recipient == "" {
			key, e := age.GenerateX25519Identity()
			if e != nil {
				return e
			}
			recipient = key.Recipient().String()
			private = key.String()
		}
		if e := backup.ValidateRecipient(recipient); e != nil {
			return e
		}
		target := backupTarget
		if target == "" {
			target = defaultArchiveTarget(cfg)
		}
		c := backup.Config{Target: target, Recipient: recipient, Retention: keep, Components: objectBackupComponents(cfg, componentNames)}
		if e := c.Validate(); e != nil {
			return e
		}
		if c.Target != backup.ExternalTargetKeyword {
			warnLocal(c)
		}
		if e := saveBackupConfigFile(backupConfigPath, c, initReplace); e != nil {
			if os.IsExist(e) {
				return fmt.Errorf("%s already exists; pass --replace to write new settings (archives made with the old key still need the old identity)", backupConfigPath)
			}
			return e
		}
		publishBackupSettings(cmd.ErrOrStderr(), c, backup.InstalledScheduleAt())
		if private != "" {
			_, e := fmt.Fprintln(cmd.OutOrStdout(), "Save this identity OFF the server. It will not be shown again:\n"+private)
			return e
		}
		return nil
	}}
	initCmd.Flags().IntVar(&keep.Daily, "keep-daily", 7, "retention: newest backup of each of the last N days (>= 1)")
	initCmd.Flags().IntVar(&keep.Weekly, "keep-weekly", 4, "retention: newest backup of each of the last M ISO weeks")
	initCmd.Flags().IntVar(&keep.Monthly, "keep-monthly", 12, "retention: newest backup of each of the last K months")
	initCmd.Flags().StringVar(&recipient, "recipient", "", "existing age public recipient; recommended to generate keys off-server")
	initCmd.Flags().StringSliceVar(&componentNames, "components", []string{"config", "postgres", "mongo", "redis", "minio", "k3s"}, "installed components to protect (config,postgres required)")
	initCmd.Flags().BoolVar(&initReplace, "replace", false, "overwrite existing backup settings (new key or retention); older archives still need their old identity")
	backupCmd.AddCommand(initCmd)
	var scheduleAt string
	var scheduleOff bool
	var scheduleKeep backup.Retention
	schedule := &cobra.Command{Use: "schedule", Short: "Install the opt-in nightly low-priority backup CronJob", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		if backupTarget != "" || backupConfigPath != "/etc/platform/backup.json" {
			return fmt.Errorf("schedule uses /etc/platform/backup.json; save target overrides there first")
		}
		raw, e := backup.ReadConfig(backupConfigPath)
		if e != nil {
			return e
		}
		if scheduleOff {
			if cmd.Flags().Changed("at") {
				return fmt.Errorf("choose one: --at or --off")
			}
			if e = removeSchedule(); e != nil {
				return e
			}
			publishBackupSettings(cmd.ErrOrStderr(), raw, "")
			return nil
		}
		if raw, e = applyRetentionFlags(cmd, raw, scheduleKeep); e != nil {
			return e
		}
		c, e := backupSettings()
		if e != nil {
			return e
		}
		warnLocal(c)
		if _, e = os.Stat("/usr/local/bin/platformctl"); e != nil {
			return fmt.Errorf("the CronJob runs /usr/local/bin/platformctl on the host: install the binary there first")
		}
		at := scheduleAt
		if !cmd.Flags().Changed("at") {
			// Keep the time already chosen; the default only for a first schedule.
			if at = backup.InstalledScheduleAt(); at == "" {
				at = backup.DefaultScheduleAt
			}
		}
		if e = installSchedule(c, at); e != nil {
			return e
		}
		publishBackupSettings(cmd.ErrOrStderr(), raw, at)
		return nil
	}}
	schedule.Flags().StringVar(&scheduleAt, "at", backup.DefaultScheduleAt, "nightly backup time, HH:MM in UTC (default: keep the current time, or 02:15)")
	schedule.Flags().BoolVar(&scheduleOff, "off", false, "remove the nightly CronJob (settings and existing archives are kept)")
	schedule.Flags().IntVar(&scheduleKeep.Daily, "keep-daily", 7, "change retention: newest backup of each of the last N days (>= 1)")
	schedule.Flags().IntVar(&scheduleKeep.Weekly, "keep-weekly", 4, "change retention: newest backup of each of the last M ISO weeks")
	schedule.Flags().IntVar(&scheduleKeep.Monthly, "keep-monthly", 12, "change retention: newest backup of each of the last K months")
	backupCmd.AddCommand(schedule)
	restore := &cobra.Command{Use: "restore", Short: "Restore into a provisioned server; reads the age identity from stdin", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		if !restoreConfirm {
			return fmt.Errorf("restore replaces data: stop project workloads, then pass --confirm")
		}
		if restorePITR != "" {
			opts, err := pitrOptions(restorePITR, restoreSourceServer)
			if err != nil {
				return err
			}
			unlock, err := state.AcquireLock("restore-pitr")
			if err != nil {
				return err
			}
			defer unlock()
			return components.RestorePostgresPITRWith(cfg, opts)
		}
		if restoreSourceServer != "" {
			return fmt.Errorf("--source-server is only used with --pitr")
		}
		if restoreID == "" {
			return fmt.Errorf("--from backup ID is required")
		}
		identity, e := readIdentity(cmd.InOrStdin())
		if e != nil {
			return e
		}
		defer clear(identity)
		return runRestore(backupTarget, restoreID, restoreComponent, identity)
	}}
	restore.Flags().StringVar(&restorePITR, "pitr", "", "PostgreSQL recovery point: an RFC3339 time, or latest (all archived WAL); every profile on CloudNativePG; does not read an age identity")
	restore.Flags().StringVar(&restoreSourceServer, "source-server", "", "with --pitr: recover from another server's archive in the backup target (for a rebuilt server; names: platformctl backup target show)")
	restore.Flags().StringVar(&backupConfigPath, "backup-config", "/etc/platform/backup.json", "backup config")
	restore.Flags().StringVar(&backupTarget, "target", "", "target override")
	restore.Flags().StringVar(&restoreID, "from", "", "backup ID")
	restore.Flags().StringVar(&restoreComponent, "component", "", "restore one component (default: logical data/config; k3s is offline recovery only)")
	restore.Flags().BoolVar(&restoreConfirm, "confirm", false, "confirm writers are stopped and existing data may be replaced")
	rootCmd.AddCommand(restore)
	restore.PersistentPreRun = func(*cobra.Command, []string) { hostKubeconfig() }
	backupCmd.PersistentPreRun = func(*cobra.Command, []string) { hostKubeconfig() }
	var testID string
	testCmd := &cobra.Command{Use: "restore-test", Short: "Decrypt a backup from stdin identity and test Postgres in a disposable database", Args: cobra.NoArgs, RunE: func(cmd *cobra.Command, args []string) error {
		c, e := backupSettings()
		if e != nil {
			return e
		}
		id := testID
		if id == "" {
			t, e := backup.ParseTarget(c.Target)
			if e != nil {
				return e
			}
			items, e := (backup.Store{Target: t}).List()
			if e != nil {
				return e
			}
			for _, m := range items {
				if id == "" || m.ID > id {
					id = m.ID
				}
			}
			if id == "" {
				return fmt.Errorf("no complete backups")
			}
		}
		var key []byte
		if testIdentityFromEnv {
			key, e = identityFromEnv()
		} else {
			key, e = io.ReadAll(io.LimitReader(cmd.InOrStdin(), 64<<10))
		}
		if e != nil {
			return e
		}
		defer clear(key)
		unlock, e := state.AcquireLock("restore-test")
		if e != nil {
			return e
		}
		defer unlock()
		return runRestoreTest(cmd.OutOrStdout(), c.Target, id, key)
	}}
	testCmd.Flags().StringVar(&testID, "from", "", "backup ID (default latest complete)")
	testCmd.Flags().BoolVar(&testIdentityFromEnv, "identity-from-env", false, "read the age identity from "+identityEnv+" instead of stdin (used by the portal's restore test Job)")
	backupCmd.AddCommand(testCmd)
}

var initReplace, testIdentityFromEnv bool

// identityEnv carries the age identity into a portal-started restore test.
// The Job maps it from a short-lived Secret; nsenter keeps the environment.
const identityEnv = "PLATFORMCTL_AGE_IDENTITY"

// identityFromEnv reads and validates the age identity from identityEnv and
// removes it from this process's environment, so child processes do not
// inherit it.
func identityFromEnv() ([]byte, error) {
	v, ok := os.LookupEnv(identityEnv)
	os.Unsetenv(identityEnv)
	if !ok || strings.TrimSpace(v) == "" {
		return nil, fmt.Errorf("%s is empty: it must contain the backup's age identity (AGE-SECRET-KEY-...)", identityEnv)
	}
	return readIdentity(strings.NewReader(v))
}

// saveBackupConfigFile writes backup.json (mode 0600). Without replace it
// refuses an existing file (os.IsExist); with replace it swaps the file
// atomically, so a crash never leaves half a config.
func saveBackupConfigFile(path string, c backup.Config, replace bool) error {
	b, e := json.MarshalIndent(c, "", "  ")
	if e != nil {
		return e
	}
	if e = os.MkdirAll(filepath.Dir(path), 0700); e != nil {
		return e
	}
	if !replace {
		f, e := os.OpenFile(path, os.O_CREATE|os.O_EXCL|os.O_WRONLY, 0600)
		if e != nil {
			return e
		}
		_, e = f.Write(b)
		if ce := f.Close(); e == nil {
			e = ce
		}
		return e
	}
	f, e := os.CreateTemp(filepath.Dir(path), ".backup-*.json")
	if e != nil {
		return e
	}
	defer os.Remove(f.Name())
	if e = f.Chmod(0600); e == nil {
		_, e = f.Write(b)
	}
	if e == nil {
		e = f.Sync()
	}
	if ce := f.Close(); e == nil {
		e = ce
	}
	if e != nil {
		return e
	}
	return os.Rename(f.Name(), path)
}

// applyRetentionFlags saves any --keep-* flag given to `backup schedule`
// into backup.json, keeping the key and everything else.
func applyRetentionFlags(cmd *cobra.Command, c backup.Config, keep backup.Retention) (backup.Config, error) {
	changed := false
	for _, f := range []struct {
		name string
		v    int
		dst  *int
	}{{"keep-daily", keep.Daily, &c.Retention.Daily}, {"keep-weekly", keep.Weekly, &c.Retention.Weekly}, {"keep-monthly", keep.Monthly, &c.Retention.Monthly}} {
		if cmd.Flags().Changed(f.name) {
			*f.dst, changed = f.v, true
		}
	}
	if !changed {
		return c, nil
	}
	if e := c.Validate(); e != nil {
		return c, e
	}
	if e := saveBackupConfigFile(backupConfigPath, c, true); e != nil {
		return c, e
	}
	fmt.Fprintf(cmd.OutOrStdout(), "Retention saved: %d daily, %d weekly, %d monthly\n", c.Retention.Daily, c.Retention.Weekly, c.Retention.Monthly)
	return c, nil
}

// publishBackupSettings shows the non-secret settings in the portal. A
// failure is reported but does not undo the change.
func publishBackupSettings(w io.Writer, c backup.Config, scheduleAt string) {
	if e := backup.PublishSettings(backup.SettingsFromConfig(c, scheduleAt)); e != nil {
		fmt.Fprintln(w, "Warning: the portal will not show the new backup settings:", e)
	}
}

// removeSchedule deletes the nightly CronJob; archives and settings stay.
var removeSchedule = func() error {
	if _, e := shell.RunWithInput("kubectl", []string{"-n", "platform", "delete", "cronjob", backup.ScheduleCronJob, "--ignore-not-found"}, ""); e != nil {
		return e
	}
	color.Yellow("  · nightly backups turned off (CronJob %s removed; archives are kept)", backup.ScheduleCronJob)
	return nil
}

// warnIncompleteBackups flags folders without backup.json on stderr; stdout
// keeps carrying only the JSON list of complete backups.
func warnIncompleteBackups(w io.Writer, ids []string) {
	for _, id := range ids {
		fmt.Fprintf(w, "Warning: %s/ has no backup.json: a failed or interrupted backup, or one still uploading. It is not listed and cannot be restored.\n", id)
	}
}

// Swapped in tests.
var (
	restoreTestPostgres  = backup.TestPostgres
	publishRestoreStatus = backup.PublishStatus
)

// runRestoreTest restores backup id's PostgreSQL dumps into a scratch
// database, publishes the result and, on success, says what was checked and
// how long it took.
func runRestoreTest(w io.Writer, target, id string, key []byte) error {
	start := time.Now()
	tested, e := restoreTestPostgres(target, id, key)
	if se := publishRestoreStatus("restore-test", id, start, tested, e); se != nil {
		fmt.Fprintln(os.Stderr, "restore-test status publication failed:", se)
	}
	if e != nil {
		return e
	}
	fmt.Fprintf(w, "Restore test passed: backup %s decrypted, its PostgreSQL databases restored into a scratch database and the platform data (users, projects) read back in %s. The scratch database was dropped.\n",
		id, time.Since(start).Round(time.Second))
	return nil
}

// readIdentity reads and validates an age identity from r (stdin). It is held
// only in memory; callers clear it when done.
func readIdentity(r io.Reader) ([]byte, error) {
	identity, e := io.ReadAll(io.LimitReader(r, 64<<10))
	if e != nil {
		return nil, e
	}
	ids, e := age.ParseIdentities(bytes.NewReader(identity))
	if e != nil || len(ids) == 0 {
		clear(identity)
		return nil, fmt.Errorf("stdin must contain the backup's age identity (AGE-SECRET-KEY-...)")
	}
	return identity, nil
}

// restoreConfig uses /etc/platform/backup.json when present; on a fresh VM an
// explicit --target is enough (the public config itself is restored).
func restoreConfig(target string) (backup.Config, error) {
	c, e := backup.ReadConfig(backupConfigPath)
	if e != nil {
		if target == "" || !os.IsNotExist(e) {
			return c, fmt.Errorf("read %s (or pass --target): %w", backupConfigPath, e)
		}
		c = backup.Config{}
	}
	if target != "" {
		c.Target = target
	}
	if c.Target, e = resolveArchiveTarget(c.Target); e != nil {
		return c, e
	}
	if _, e = backup.ParseTarget(c.Target); e != nil {
		return c, e
	}
	return c, nil
}

func runRestore(target, id, component string, identity []byte) error {
	hostKubeconfig()
	c, e := restoreConfig(target)
	if e != nil {
		return e
	}
	t, _ := backup.ParseTarget(c.Target)
	comps := []string{"config", "postgres", "mongo", "redis", "minio"}
	if component != "" {
		comps = []string{component}
	}
	if e = backup.CheckTools(backup.RequiredTools(comps, t.Remote, true)); e != nil {
		return e
	}
	unlock, e := state.AcquireLock("restore")
	if e != nil {
		return e
	}
	defer unlock()
	if e = backup.Restore(c.Target, id, component, identity, backup.HostDriver{MinioAlias: c.MinioAlias}); e != nil {
		return fmt.Errorf("%w; if credentials no longer match after a partial restore, run `sudo platformctl recover` and retry", e)
	}
	color.Green("  ✓ Restored backup %s", id)
	return nil
}

// installSchedule installs the nightly CronJob and, where monitoring exists,
// the backup alert rules.
func installSchedule(c backup.Config, at string) error {
	manifest, e := backup.ScheduleManifest(at)
	if e != nil {
		return e
	}
	if _, e := os.Stat("/usr/local/bin/platformctl"); e != nil {
		return fmt.Errorf("the CronJob runs /usr/local/bin/platformctl on the host: install the binary there first")
	}
	if e := backup.CheckTools(captureTools(c)); e != nil {
		return e
	}
	if _, e := shell.RunWithInput("kubectl", []string{"apply", "-f", "-"}, manifest); e != nil {
		return e
	}
	color.Green("  ✓ CronJob %s installed (%s UTC)", backup.ScheduleCronJob, at)
	// Alert rules only where the monitoring stack (and its CRDs) exist.
	if shell.RunSilent("kubectl", "get", "crd", "prometheusrules.monitoring.coreos.com") == nil {
		if _, e := shell.RunWithInput("kubectl", []string{"apply", "-f", "-"}, backup.AlertsYAML); e != nil {
			return fmt.Errorf("apply backup alert rules: %w", e)
		}
		color.Green("  ✓ PrometheusRule monitoring/platform-backups installed")
	} else {
		color.Yellow("  · monitoring not installed: backup failures are reported via portal notifications only")
	}
	return nil
}

// pitrOptions parses --pitr (RFC3339 or "latest") and --source-server.
func pitrOptions(raw, source string) (components.PITROptions, error) {
	o := components.PITROptions{SourceServer: strings.TrimSpace(source)}
	if strings.EqualFold(strings.TrimSpace(raw), "latest") {
		o.Latest = true
		return o, nil
	}
	t, err := time.Parse(time.RFC3339, strings.TrimSpace(raw))
	if err != nil {
		return o, fmt.Errorf("--pitr must be an RFC3339 time (for example 2026-11-12T10:00:00Z) or latest: %w", err)
	}
	o.Target = t
	return o, nil
}
