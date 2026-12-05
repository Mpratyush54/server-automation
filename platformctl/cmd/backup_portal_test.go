package cmd

import (
	"encoding/json"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"filippo.io/age"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/backup"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/spf13/cobra"
)

// Portal-driven backups (#6) run the same platformctl commands from a Job.

func TestIdentityFromEnvReadsAndClears(t *testing.T) {
	k, _ := age.GenerateX25519Identity()
	t.Setenv(identityEnv, k.String()+"\n")
	b, err := identityFromEnv()
	if err != nil || !strings.Contains(string(b), k.String()) {
		t.Fatalf("identity %q, %v", b, err)
	}
	if _, ok := os.LookupEnv(identityEnv); ok {
		t.Fatal("identity left in the environment for child processes")
	}
	if _, err := identityFromEnv(); err == nil {
		t.Fatal("missing identity accepted")
	}
	t.Setenv(identityEnv, k.Recipient().String())
	if _, err := identityFromEnv(); err == nil {
		t.Fatal("public recipient accepted as identity")
	}
}

func TestSaveBackupConfigFileReplace(t *testing.T) {
	path := filepath.Join(t.TempDir(), "platform", "backup.json")
	c := backup.Config{Target: "file:///var/lib/platform/encrypted-backups", Recipient: "age1one", Retention: backup.Retention{Daily: 7}, Components: []string{"config", "postgres"}}
	if err := saveBackupConfigFile(path, c, false); err != nil {
		t.Fatal(err)
	}
	c.Recipient = "age1two"
	if err := saveBackupConfigFile(path, c, false); !os.IsExist(err) {
		t.Fatalf("existing file overwritten without --replace: %v", err)
	}
	if err := saveBackupConfigFile(path, c, true); err != nil {
		t.Fatal(err)
	}
	got, err := backup.ReadConfig(path)
	if err != nil || got.Recipient != "age1two" {
		t.Fatalf("replaced config %+v, %v", got, err)
	}
	if fi, _ := os.Stat(path); fi != nil && fi.Mode().Perm() != 0600 && os.PathSeparator == '/' {
		t.Fatalf("mode %v, want 0600", fi.Mode().Perm())
	}
	left, _ := filepath.Glob(filepath.Join(filepath.Dir(path), ".backup-*"))
	if len(left) != 0 {
		t.Fatalf("temporary files left: %v", left)
	}
}

func TestApplyRetentionFlagsKeepsKey(t *testing.T) {
	old := backupConfigPath
	t.Cleanup(func() { backupConfigPath = old })
	backupConfigPath = filepath.Join(t.TempDir(), "backup.json")
	c := backup.Config{Target: "file:///x", Recipient: "age1keep", Retention: backup.Retention{Daily: 7, Weekly: 4, Monthly: 12}, Components: []string{"config", "postgres"}}
	if err := saveBackupConfigFile(backupConfigPath, c, false); err != nil {
		t.Fatal(err)
	}
	newCmd := func() *cobra.Command {
		cmd := &cobra.Command{}
		var keep backup.Retention
		cmd.Flags().IntVar(&keep.Daily, "keep-daily", 7, "")
		cmd.Flags().IntVar(&keep.Weekly, "keep-weekly", 4, "")
		cmd.Flags().IntVar(&keep.Monthly, "keep-monthly", 12, "")
		return cmd
	}
	// No flag given: nothing written.
	cmd := newCmd()
	got, err := applyRetentionFlags(cmd, c, backup.Retention{Daily: 7, Weekly: 4, Monthly: 12})
	if err != nil || got.Retention != c.Retention {
		t.Fatalf("%+v %v", got, err)
	}
	cmd = newCmd()
	_ = cmd.Flags().Set("keep-daily", "14")
	got, err = applyRetentionFlags(cmd, c, backup.Retention{Daily: 14, Weekly: 99, Monthly: 99})
	if err != nil {
		t.Fatal(err)
	}
	if got.Retention != (backup.Retention{Daily: 14, Weekly: 4, Monthly: 12}) {
		t.Fatalf("only --keep-daily should change: %+v", got.Retention)
	}
	saved, _ := backup.ReadConfig(backupConfigPath)
	if saved.Recipient != "age1keep" || saved.Retention.Daily != 14 {
		t.Fatalf("saved %+v", saved)
	}
	cmd = newCmd()
	_ = cmd.Flags().Set("keep-daily", "0")
	if _, err := applyRetentionFlags(cmd, c, backup.Retention{Daily: 0}); err == nil {
		t.Fatal("daily retention 0 accepted")
	}
}

func TestOfferNightlyBackups(t *testing.T) {
	oldGen, oldAt, oldPrompt, oldPath := backupGenerateKeyFlag, backupAtFlag, promptNightly, backupConfigPath
	t.Cleanup(func() {
		backupGenerateKeyFlag, backupAtFlag, promptNightly, backupConfigPath = oldGen, oldAt, oldPrompt, oldPath
	})
	backupConfigPath = filepath.Join(t.TempDir(), "backup.json")

	// Interactive, no key yet: asked, and the answer turns on key generation.
	asked := false
	promptNightly = func(yes *bool, at *string) { asked = true; *yes = true; *at = "03:40" }
	backupGenerateKeyFlag, backupAtFlag = false, backup.DefaultScheduleAt
	if err := offerNightlyBackups(&config.Config{}); err != nil || !asked || !backupGenerateKeyFlag || backupAtFlag != "03:40" {
		t.Fatalf("interactive offer: err=%v asked=%v gen=%v at=%q", err, asked, backupGenerateKeyFlag, backupAtFlag)
	}

	// Non-interactive: never asks.
	asked = false
	backupGenerateKeyFlag = false
	if err := offerNightlyBackups(&config.Config{NonInteractive: true}); err != nil || asked || backupGenerateKeyFlag {
		t.Fatalf("non-interactive: err=%v asked=%v", err, asked)
	}

	// Both a recipient and --backup-generate-key: refused.
	backupGenerateKeyFlag = true
	c := &config.Config{NonInteractive: true}
	c.Backup.AgeRecipient = "age1x"
	if err := offerNightlyBackups(c); err == nil {
		t.Fatal("recipient and generated key both accepted")
	}

	// A bad time is refused before anything is installed.
	backupGenerateKeyFlag, backupAtFlag = true, "25:00"
	if err := offerNightlyBackups(&config.Config{NonInteractive: true}); err == nil {
		t.Fatal("bad --backup-at accepted")
	}
}

func TestFinishBackupSetupGeneratesKeyOnce(t *testing.T) {
	oldGen, oldAt, oldPath, oldPublish := backupGenerateKeyFlag, backupAtFlag, backupConfigPath, backup.PublishSettings
	t.Cleanup(func() {
		backupGenerateKeyFlag, backupAtFlag, backupConfigPath, backup.PublishSettings = oldGen, oldAt, oldPath, oldPublish
	})
	backupConfigPath = filepath.Join(t.TempDir(), "backup.json")
	backupGenerateKeyFlag, backupAtFlag = true, "01:30"
	var published []backup.Settings
	backup.PublishSettings = func(s backup.Settings) error { published = append(published, s); return nil }

	var out strings.Builder
	finishBackupSetup(&out, &config.Config{})
	text := out.String()
	i := strings.Index(text, "AGE-SECRET-KEY-")
	if i < 0 {
		t.Fatalf("generated identity not printed:\n%s", text)
	}
	identity := strings.Fields(text[i:])[0]
	id, err := age.ParseX25519Identity(identity)
	if err != nil {
		t.Fatal(err)
	}
	raw, err := os.ReadFile(backupConfigPath)
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(raw), "AGE-SECRET-KEY") {
		t.Fatal("private key written to backup.json")
	}
	var saved backup.Config
	if err := json.Unmarshal(raw, &saved); err != nil || saved.Recipient != id.Recipient().String() {
		t.Fatalf("saved recipient %q does not match the printed identity (%v)", saved.Recipient, err)
	}
	if len(published) != 1 || published[0].Recipient != saved.Recipient {
		t.Fatalf("published %+v", published)
	}
	// The schedule cannot be installed in a test (no /usr/local/bin/platformctl):
	// the portal must then show backups as not scheduled.
	if _, err := os.Stat("/usr/local/bin/platformctl"); err != nil && published[0].ScheduleAt != "" {
		t.Fatalf("schedule shown as %q although it was not installed", published[0].ScheduleAt)
	}

	// A second run never prints a new key: the config exists.
	out.Reset()
	finishBackupSetup(&out, &config.Config{})
	if strings.Contains(out.String(), "AGE-SECRET-KEY-") {
		t.Fatal("key printed again")
	}
}
