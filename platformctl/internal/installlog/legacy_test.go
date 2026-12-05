package installlog

import (
	"bytes"
	"errors"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"
)

const oldLog = `Platform Server Bootstrap
    ADMIN_PASSWORD=Old-Admin-Pass-1
  Login (password required):
    Password: Old-Admin-Pass-1
  generated value registered-pg-pass here
  key 3 uses backup-access-key-77
done
`

const backupEnv = "export BACKUP_S3_ACCESS_KEY=backup-access-key-77\nBACKUP_S3_SECRET_KEY='backup-secret-key-88'\nBACKUP_S3_BUCKET=cairn-backups\n"

func secretFor(access, secret string) func() (map[string]string, error) {
	return func() (map[string]string, error) {
		return map[string]string{"access-key": access, "secret-key": secret, "bucket": "cairn-backups", "region": "us-east-1"}, nil
	}
}

func writeFile(t *testing.T, p, data string, mode os.FileMode) {
	t.Helper()
	if err := os.WriteFile(p, []byte(data), mode); err != nil {
		t.Fatal(err)
	}
	_ = os.Chmod(p, mode)
}

func TestCleanupLegacyScrubsLogAndDeletesConfirmedEnv(t *testing.T) {
	redact.Reset()
	defer redact.Reset()
	redact.Register("registered-pg-pass")
	dir := t.TempDir()
	logP := filepath.Join(dir, "cairn-provision.log")
	envP := filepath.Join(dir, "cairn-backup.env")
	writeFile(t, logP, oldLog, 0o644)
	writeFile(t, envP, backupEnv, 0o644)
	var out bytes.Buffer
	acts, err := CleanupLegacy(LegacyOptions{Dir: dir, Out: &out, ClusterSecret: secretFor("backup-access-key-77", "backup-secret-key-88")})
	if err != nil {
		t.Fatal(err)
	}
	if len(acts) != 2 {
		t.Fatalf("actions: %+v", acts)
	}
	got := read(t, logP)
	for _, s := range []string{"Old-Admin-Pass-1", "registered-pg-pass", "backup-access-key-77"} {
		if strings.Contains(got, s) {
			t.Fatalf("scrubbed log still holds %q:\n%s", s, got)
		}
	}
	if !strings.Contains(got, "Platform Server Bootstrap") || !strings.Contains(got, "done") {
		t.Fatalf("scrub removed ordinary lines:\n%s", got)
	}
	if !isWindows() {
		if st, _ := os.Stat(logP); st.Mode().Perm() != 0o600 {
			t.Fatalf("log mode %o", st.Mode().Perm())
		}
	}
	if _, err := os.Stat(envP); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("env file whose credentials are in the cluster must be deleted")
	}
	if !strings.Contains(out.String(), "deleted") || !strings.Contains(out.String(), "credentials removed") {
		t.Fatalf("report: %s", out.String())
	}
}

func TestCleanupLegacyKeepsUnconfirmedEnv(t *testing.T) {
	redact.Reset()
	dir := t.TempDir()
	envP := filepath.Join(dir, "cairn-backup.env")
	writeFile(t, envP, backupEnv, 0o644)
	for name, secret := range map[string]func() (map[string]string, error){
		"different key": secretFor("backup-access-key-77", "rotated-secret"),
		"no secret":     func() (map[string]string, error) { return nil, errors.New("not found") },
	} {
		acts, err := CleanupLegacy(LegacyOptions{Dir: dir, ClusterSecret: secret})
		if err != nil {
			t.Fatal(name, err)
		}
		if len(acts) != 1 || !strings.HasPrefix(acts[0].Did, "kept") {
			t.Fatalf("%s: %+v", name, acts)
		}
		if _, err := os.Stat(envP); err != nil {
			t.Fatalf("%s: env file must be kept", name)
		}
		if !isWindows() {
			if st, _ := os.Stat(envP); st.Mode().Perm() != 0o600 {
				t.Fatalf("%s: mode %o", name, st.Mode().Perm())
			}
		}
	}
}

func TestCleanupLegacyDeletesLogWithYesOrConsent(t *testing.T) {
	dir := t.TempDir()
	logP := filepath.Join(dir, "cairn-provision.log")
	writeFile(t, logP, oldLog, 0o644)
	if _, err := CleanupLegacy(LegacyOptions{Dir: dir, Yes: true}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(logP); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("--yes must delete the old log")
	}

	writeFile(t, logP, oldLog, 0o644)
	if _, err := CleanupLegacy(LegacyOptions{Dir: dir, Interactive: true, In: strings.NewReader("y\n")}); err != nil {
		t.Fatal(err)
	}
	if _, err := os.Stat(logP); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("answering y must delete the old log")
	}

	writeFile(t, logP, oldLog, 0o644)
	if _, err := CleanupLegacy(LegacyOptions{Dir: dir, Interactive: true, In: strings.NewReader("n\n")}); err != nil {
		t.Fatal(err)
	}
	if got := read(t, logP); strings.Contains(got, "Old-Admin-Pass-1") {
		t.Fatalf("answering n must still scrub:\n%s", got)
	}
}

func TestCleanupLegacyNothingToDo(t *testing.T) {
	acts, err := CleanupLegacy(LegacyOptions{Dir: t.TempDir()})
	if err != nil || len(acts) != 0 {
		t.Fatalf("acts=%v err=%v", acts, err)
	}
}

func TestBackupEnvInSecret(t *testing.T) {
	secret := map[string]string{"access-key": "a", "secret-key": "s", "bucket": "b", "prefix": "p"}
	if !BackupEnvInSecret(map[string]string{"BACKUP_S3_ACCESS_KEY": "a", "BACKUP_S3_SECRET_KEY": "s", "BACKUP_S3_PREFIX": "/p/"}, secret) {
		t.Fatal("matching credentials")
	}
	if BackupEnvInSecret(map[string]string{"BACKUP_S3_ACCESS_KEY": "a"}, secret) {
		t.Fatal("secret key missing from the env file")
	}
	if BackupEnvInSecret(map[string]string{"BACKUP_S3_ACCESS_KEY": "a", "BACKUP_S3_SECRET_KEY": "s", "BACKUP_S3_BUCKET": "other"}, secret) {
		t.Fatal("different bucket")
	}
}

func isWindows() bool { return os.PathSeparator == '\\' }
