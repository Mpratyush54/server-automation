package mfa

import (
	"strings"
	"testing"
)

func TestQuietExecRunnerReturnsStderrInTheError(t *testing.T) {
	// The go tool is present wherever these tests run; an unknown subcommand writes to stderr.
	_, err := QuietExecRunner("", "go", "no-such-subcommand")
	if err == nil || !strings.Contains(err.Error(), "no-such-subcommand") {
		t.Fatalf("want the command's stderr in the error, got %v", err)
	}
	out, err := QuietExecRunner("", "go", "env", "GOOS")
	if err != nil || strings.TrimSpace(out) == "" {
		t.Fatalf("stdout %q err %v", out, err)
	}
}
