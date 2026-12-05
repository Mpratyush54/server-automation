package installlog

import (
	"errors"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/fatih/color"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"
)

func skipModesOnWindows(t *testing.T) {
	t.Helper()
	if runtime.GOOS == "windows" {
		t.Skip("POSIX file modes")
	}
}

func TestOpenPrivateCreatesMode0600AndTightensExisting(t *testing.T) {
	skipModesOnWindows(t)
	dir := filepath.Join(t.TempDir(), "logs")
	p := filepath.Join(dir, "provision.log")
	f, err := OpenPrivate(p, os.O_APPEND)
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	if st, _ := os.Stat(p); st.Mode().Perm() != 0o600 {
		t.Fatalf("file mode %o, want 0600", st.Mode().Perm())
	}
	if st, _ := os.Stat(dir); st.Mode().Perm() != 0o700 {
		t.Fatalf("dir mode %o, want 0700", st.Mode().Perm())
	}
	if err := os.Chmod(p, 0o644); err != nil {
		t.Fatal(err)
	}
	f, err = OpenPrivate(p, os.O_APPEND)
	if err != nil {
		t.Fatal(err)
	}
	f.Close()
	if st, _ := os.Stat(p); st.Mode().Perm() != 0o600 {
		t.Fatalf("existing file not tightened: %o", st.Mode().Perm())
	}
}

func TestEnsurePrivateDirTightensExisting(t *testing.T) {
	skipModesOnWindows(t)
	dir := filepath.Join(t.TempDir(), "cairn")
	if err := os.Mkdir(dir, 0o755); err != nil {
		t.Fatal(err)
	}
	if err := EnsurePrivateDir(dir); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(dir); st.Mode().Perm() != 0o700 {
		t.Fatalf("dir mode %o, want 0700", st.Mode().Perm())
	}
}

func TestWritePrivateMode(t *testing.T) {
	skipModesOnWindows(t)
	p := filepath.Join(t.TempDir(), "x.env")
	if err := WritePrivate(p, []byte("A=1\n")); err != nil {
		t.Fatal(err)
	}
	if st, _ := os.Stat(p); st.Mode().Perm() != 0o600 {
		t.Fatalf("mode %o", st.Mode().Perm())
	}
	if _, err := os.Stat(p + ".tmp"); !errors.Is(err, os.ErrNotExist) {
		t.Fatal("temporary file left behind")
	}
}

// startCaptured starts a session whose "terminal" is a temp file.
func startCaptured(t *testing.T, tty bool) (*Session, string, string) {
	t.Helper()
	dir := t.TempDir()
	termPath := filepath.Join(dir, "terminal")
	term, err := os.Create(termPath)
	if err != nil {
		t.Fatal(err)
	}
	oldOut, oldErr, oldTTY := os.Stdout, os.Stderr, IsTerminal
	os.Stdout, os.Stderr = term, term
	IsTerminal = func(*os.File) bool { return tty }
	t.Cleanup(func() {
		os.Stdout, os.Stderr, IsTerminal = oldOut, oldErr, oldTTY
		term.Close()
	})
	logPath := filepath.Join(dir, "cairn", "provision.log")
	s, err := Start(logPath)
	if err != nil {
		t.Fatal(err)
	}
	return s, termPath, logPath
}

func read(t *testing.T, p string) string {
	t.Helper()
	b, err := os.ReadFile(p)
	if err != nil {
		t.Fatal(err)
	}
	return string(b)
}

func TestSessionRedactsTerminalAndLog(t *testing.T) {
	redact.Reset()
	defer redact.Reset()
	s, termPath, logPath := startCaptured(t, true)
	redact.Register("generated-db-pass-123")
	fmt.Println("db password generated-db-pass-123 set")
	fmt.Fprintln(os.Stderr, "JWT_SECRET=unregistered-jwt-value")
	color.Cyan("  colored generated-db-pass-123")
	s.Close()
	for _, p := range []string{termPath, logPath} {
		got := read(t, p)
		if strings.Contains(got, "generated-db-pass-123") || strings.Contains(got, "unregistered-jwt-value") {
			t.Fatalf("%s leaked a secret:\n%s", p, got)
		}
		if !strings.Contains(got, "db password [redacted] set") {
			t.Fatalf("%s lost output:\n%s", p, got)
		}
	}
	if strings.Contains(read(t, logPath), "\x1b[") {
		t.Fatal("log keeps color codes")
	}
	if os.Stdout.Name() != termPath {
		t.Fatal("Close must restore stdout")
	}
}

func TestShowOnceTerminalOnly(t *testing.T) {
	redact.Reset()
	defer redact.Reset()
	s, termPath, logPath := startCaptured(t, true)
	redact.Register("Initial-Admin-Pass-9")
	ShowOnce("Password:", "Initial-Admin-Pass-9", "/etc/platform/.env")
	s.Close()
	if !strings.Contains(read(t, termPath), "Password: Initial-Admin-Pass-9") {
		t.Fatalf("terminal must show the value once:\n%s", read(t, termPath))
	}
	log := read(t, logPath)
	if strings.Contains(log, "Initial-Admin-Pass-9") || !strings.Contains(log, "Password shown on the terminal only; stored in /etc/platform/.env") {
		t.Fatalf("log must not hold the value:\n%s", log)
	}
}

func TestShowOnceNotATerminal(t *testing.T) {
	redact.Reset()
	s, termPath, logPath := startCaptured(t, false)
	ShowOnce("Password:", "Initial-Admin-Pass-9", "/etc/platform/.env")
	s.Close()
	if got := read(t, termPath); !strings.Contains(got, "Password not shown (output is not a terminal); stored in /etc/platform/.env") {
		t.Fatalf("piped output must say where the value is stored:\n%s", got)
	}
	for _, p := range []string{termPath, logPath} {
		got := read(t, p)
		if strings.Contains(got, "Initial-Admin-Pass-9") || !strings.Contains(got, "/etc/platform/.env") || strings.Contains(got, "[redacted]") {
			t.Fatalf("%s:\n%s", p, got)
		}
	}
}

func TestSessionLogMode(t *testing.T) {
	skipModesOnWindows(t)
	s, _, logPath := startCaptured(t, false)
	s.Close()
	if st, _ := os.Stat(logPath); st.Mode().Perm() != 0o600 {
		t.Fatalf("log mode %o", st.Mode().Perm())
	}
	if st, _ := os.Stat(filepath.Dir(logPath)); st.Mode().Perm() != 0o700 {
		t.Fatalf("log dir mode %o", st.Mode().Perm())
	}
}
