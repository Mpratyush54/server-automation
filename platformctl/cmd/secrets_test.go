package cmd

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/secretmigrate"
)

// secretsFake: one namespace with an unreferenced hand-made SDK secret next to cairn-sdk.
func secretsFake(calls *[]string) func(string, string, ...string) (string, error) {
	return func(_ string, _ string, args ...string) (string, error) {
		j := strings.Join(args, " ")
		*calls = append(*calls, j)
		switch {
		case strings.HasPrefix(j, "get namespaces"):
			return "shop-dev\t11111111-2222-3333-4444-555555555555\tdevelopment\n", nil
		case strings.Contains(j, "get secrets -o go-template"):
			return "cairn-sdk\tOpaque\tplatform\t\tPLATFORM_SDK_TOKEN,PLATFORM_URL,PLATFORM_PROJECT_NAME,PLATFORM_ENVIRONMENT,\n" +
				"app-sdk\tOpaque\t\t\tPLATFORM_SDK_TOKEN,PLATFORM_URL,\n", nil
		case strings.Contains(j, "get deployments,"):
			return `{"items":[]}`, nil
		}
		return "", errors.New("unexpected " + j)
	}
}

func resetSecretsFlags(t *testing.T) {
	old, oldInteractive := secretsRunner, secretsInteractive
	t.Cleanup(func() {
		secretsRunner, secretsInteractive = old, oldInteractive
		secretsMigrateApply, secretsMigrateYes, secretsMigrateDryRun, secretsMigrateJSON, secretsMigrateKeepTokens = false, false, false, false, false
		secretsMigrateNamespace = ""
	})
}

func TestSecretsMigrateDryRunChangesNothing(t *testing.T) {
	resetSecretsFlags(t)
	var calls []string
	secretsRunner = secretsFake(&calls)
	var out bytes.Buffer
	if err := runSecretsMigrate(&out, strings.NewReader("")); err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(out.String(), "would delete; replaced by cairn-sdk") || !strings.Contains(out.String(), "--apply") {
		t.Fatalf("output:\n%s", out.String())
	}
	for _, c := range calls {
		if strings.Contains(c, "delete") || strings.Contains(c, "exec") {
			t.Fatalf("dry run ran %q", c)
		}
	}
}

func TestSecretsMigrateApplyNeedsConfirmation(t *testing.T) {
	resetSecretsFlags(t)
	var calls []string
	secretsRunner = secretsFake(&calls)
	secretsMigrateApply = true
	secretsInteractive = func() bool { return false }
	var out bytes.Buffer
	if err := runSecretsMigrate(&out, strings.NewReader("")); err == nil || !strings.Contains(err.Error(), "--yes") {
		t.Fatalf("want --yes error, got %v", err)
	}
	secretsInteractive = func() bool { return true }
	out.Reset()
	if err := runSecretsMigrate(&out, strings.NewReader("no\n")); err != nil || !strings.Contains(out.String(), "Nothing changed.") {
		t.Fatalf("declined: %v\n%s", err, out.String())
	}
	for _, c := range calls {
		if strings.Contains(c, "delete") || strings.Contains(c, "exec") {
			t.Fatalf("unconfirmed apply ran %q", c)
		}
	}
	secretsMigrateDryRun = true
	if err := runSecretsMigrate(&out, strings.NewReader("")); err == nil {
		t.Fatal("--apply with --dry-run must be refused")
	}
}

func TestUpgradeSecretsNoticeIsOneLine(t *testing.T) {
	resetSecretsFlags(t)
	var calls []string
	secretsRunner = secretsFake(&calls)
	var out bytes.Buffer
	upgradeSecretsNotice(&out)
	if got := strings.TrimSpace(out.String()); !strings.HasPrefix(got, "Notice: 1 hand-made Secret(s)") || strings.Contains(got, "\n") || !strings.HasSuffix(got, "platformctl secrets migrate --dry-run") {
		t.Fatalf("notice %q", got)
	}
	secretsRunner = func(string, string, ...string) (string, error) { return "", errors.New("no cluster") }
	out.Reset()
	upgradeSecretsNotice(&out)
	if out.Len() != 0 {
		t.Fatalf("a failed detection must print nothing, got %q", out.String())
	}
}

func TestApplyErrorOnFailureOrMissingAudit(t *testing.T) {
	if applyError([]secretmigrate.Outcome{{Result: "adopted"}, {Result: "deleted"}}) != nil {
		t.Fatal("clean run must succeed")
	}
	if err := applyError([]secretmigrate.Outcome{{Result: "deleted", AuditError: "x"}}); err == nil || !strings.Contains(err.Error(), "audit log") {
		t.Fatalf("missing audit entry must fail the command, got %v", err)
	}
	if err := applyError([]secretmigrate.Outcome{{Result: "failed"}}); err == nil {
		t.Fatal("a failed change must fail the command")
	}
}
