package cmd

import (
	"bytes"
	"context"
	"errors"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/installlog"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"
)

func TestBackupCredentialsFileReadAndDeleted(t *testing.T) {
	redact.Reset()
	defer redact.Reset()
	p := filepath.Join(t.TempDir(), "backup-target.env")
	if err := os.WriteFile(p, []byte("BACKUP_S3_ACCESS_KEY=AKIAEXAMPLEKEY1234\nBACKUP_S3_SECRET_KEY='secret/value+123'\nBACKUP_S3_PREFIX=/srv-a/\n"), 0o644); err != nil {
		t.Fatal(err)
	}
	c := &config.Config{}
	if err := loadBackupCredentialsFile(p, c); err != nil {
		t.Fatal(err)
	}
	if c.Backup.AccessKey != "AKIAEXAMPLEKEY1234" || c.Backup.SecretKey != "secret/value+123" || c.Backup.Prefix != "srv-a" {
		t.Fatalf("backup settings: %+v", c.Backup)
	}
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("credentials file must be deleted once read")
	}
	if got := redact.String("x secret/value+123"); strings.Contains(got, "secret/value") {
		t.Fatalf("keys from the file must be registered for redaction: %q", got)
	}
}

func TestBackupCredentialsFileDeletedOnError(t *testing.T) {
	p := filepath.Join(t.TempDir(), "backup-target.env")
	if err := os.WriteFile(p, []byte("BACKUP_S3_ACCESS_KEY=only-the-id\n"), 0o600); err != nil {
		t.Fatal(err)
	}
	if err := loadBackupCredentialsFile(p, &config.Config{}); err == nil {
		t.Fatal("a file without the secret key must be refused")
	}
	if _, err := os.Stat(p); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("credentials file must be deleted on the error path too")
	}
	if err := loadBackupCredentialsFile("", &config.Config{}); err != nil {
		t.Fatal("no file given must be a no-op")
	}
}

// The step log is created 0600 and only redacted output reaches it.
func TestRunChildStepLogPrivateAndRedacted(t *testing.T) {
	if runtime.GOOS == "windows" {
		t.Skip("needs a POSIX shell")
	}
	redact.Reset()
	defer redact.Reset()
	redact.Register("step-secret-value-1")
	dir := t.TempDir()
	oldDir := stepLogDir
	stepLogDir = dir
	defer func() { stepLogDir = oldDir }()
	script := filepath.Join(dir, "step.sh")
	body := "#!/bin/sh\necho \"pass step-secret-value-1\"\necho \"MONGO_PASSWORD=unregistered-mongo\" >&2\n"
	if err := os.WriteFile(script, []byte(body), 0o700); err != nil {
		t.Fatal(err)
	}
	if err := os.WriteFile(filepath.Join(dir, "demo.log"), []byte("old"), 0o644); err != nil {
		t.Fatal(err)
	}
	if err := runChild(context.Background(), script, stepDef{name: "demo"}); err != nil {
		t.Fatal(err)
	}
	p := filepath.Join(dir, "demo.log")
	st, err := os.Stat(p)
	if err != nil {
		t.Fatal(err)
	}
	if st.Mode().Perm() != 0o600 {
		t.Fatalf("step log mode %o", st.Mode().Perm())
	}
	b, _ := os.ReadFile(p)
	if strings.Contains(string(b), "step-secret-value-1") || strings.Contains(string(b), "unregistered-mongo") {
		t.Fatalf("step log leaked:\n%s", b)
	}
	if !strings.Contains(string(b), "pass [redacted]") {
		t.Fatalf("step log lost output:\n%s", b)
	}
}

func TestCleanupLegacyFilesDuringUpgrade(t *testing.T) {
	redact.Reset()
	defer redact.Reset()
	dir := t.TempDir()
	oldDir, oldSecret, oldTTY := installlog.LegacyDir, legacyBackupSecret, stdinIsTerminal
	defer func() { installlog.LegacyDir, legacyBackupSecret, stdinIsTerminal = oldDir, oldSecret, oldTTY }()
	installlog.LegacyDir = dir
	stdinIsTerminal = func() bool { return false }
	legacyBackupSecret = func() (map[string]string, error) {
		return map[string]string{"access-key": "AKIAEXAMPLEKEY1234", "secret-key": "s3-secret-key-value"}, nil
	}
	cfg.AdminPassword = "Old-Admin-Pass-77"
	defer func() { cfg.AdminPassword = "" }()
	cfg.RegisterSecrets()
	logP := filepath.Join(dir, "cairn-provision.log")
	envP := filepath.Join(dir, "cairn-backup.env")
	os.WriteFile(logP, []byte("    Password: Old-Admin-Pass-77\nkey s3-secret-key-value\n"), 0o644)
	os.WriteFile(envP, []byte("BACKUP_S3_ACCESS_KEY=AKIAEXAMPLEKEY1234\nBACKUP_S3_SECRET_KEY=s3-secret-key-value\n"), 0o644)

	var out bytes.Buffer
	cleanupLegacyFiles(&out, strings.NewReader(""), false)
	b, _ := os.ReadFile(logP)
	if strings.Contains(string(b), "Old-Admin-Pass-77") || strings.Contains(string(b), "s3-secret-key-value") {
		t.Fatalf("old log not scrubbed:\n%s", b)
	}
	if _, err := os.Stat(envP); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("backup env file confirmed in the cluster must be deleted")
	}
	if !strings.Contains(out.String(), logP) || !strings.Contains(out.String(), envP) {
		t.Fatalf("report must name both files:\n%s", out.String())
	}

	cleanupLegacyFiles(&out, strings.NewReader(""), true)
	if _, err := os.Stat(logP); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("--yes must delete the old log")
	}
}
