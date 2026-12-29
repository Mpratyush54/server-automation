package cmd

import (
	"bytes"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/mfa"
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
	old, oldInteractive, oldNotice := secretsRunner, secretsInteractive, secretsNoticeRunner
	t.Cleanup(func() {
		secretsRunner, secretsInteractive, secretsNoticeRunner = old, oldInteractive, oldNotice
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
	secretsNoticeRunner = secretsFake(&calls)
	var out bytes.Buffer
	upgradeSecretsNotice(&out)
	if got := strings.TrimSpace(out.String()); !strings.HasPrefix(got, "Notice: 1 hand-made Secret(s)") || strings.Contains(got, "\n") || !strings.HasSuffix(got, "platformctl secrets migrate --dry-run") {
		t.Fatalf("notice %q", got)
	}
	secretsNoticeRunner = func(string, string, ...string) (string, error) { return "", errors.New("no cluster") }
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

// secretsApplyFake extends secretsFake with what --apply needs: the database pod and psql, the
// token read, the delete, and the namespace scan before a revocation.
func secretsApplyFake(calls *[]string, auditFails bool) func(string, string, ...string) (string, error) {
	base := secretsFake(calls)
	return func(stdin string, name string, args ...string) (string, error) {
		j := strings.Join(args, " ")
		switch {
		case strings.Contains(j, " exec -i "):
			*calls = append(*calls, j)
			switch {
			case strings.Contains(stdin, "SELECT 'ok=1'"):
				return "ok=1\n", nil
			case strings.Contains(stdin, "UPDATE sdk_credentials"):
				return "revoked=99999999-0000-0000-0000-000000000001\n", nil
			case strings.Contains(stdin, "INSERT INTO audit_logs") && auditFails:
				return "", errors.New("psql failed")
			}
			return "", nil
		case strings.Contains(j, "-n databases get pods"):
			*calls = append(*calls, j)
			return "postgresql-0", nil
		case strings.Contains(j, "secret platform-env"):
			*calls = append(*calls, j)
			return base64.StdEncoding.EncodeToString([]byte("platform")), nil
		case strings.Contains(j, "get secret app-sdk -o jsonpath={.data.PLATFORM_SDK_TOKEN}"):
			*calls = append(*calls, j)
			return base64.StdEncoding.EncodeToString([]byte("sdk_live_fixture")), nil
		case strings.Contains(j, "get secret cairn-sdk -o jsonpath={.data.PLATFORM_SDK_TOKEN}"):
			*calls = append(*calls, j)
			return base64.StdEncoding.EncodeToString([]byte("sdk_managed_fixture")), nil
		case strings.Contains(j, "delete secret app-sdk"):
			*calls = append(*calls, j)
			return "", nil
		}
		return base(stdin, name, args...)
	}
}

func TestSecretsMigrateJSONApplyPrintsOnlyJSON(t *testing.T) {
	resetSecretsFlags(t)
	var calls []string
	secretsRunner = secretsApplyFake(&calls, false)
	secretsMigrateApply, secretsMigrateJSON = true, true
	var out bytes.Buffer
	if err := runSecretsMigrate(&out, strings.NewReader("")); err == nil || !strings.Contains(err.Error(), "--yes") {
		t.Fatalf("--json --apply without --yes must refuse, got %v", err)
	}
	if out.Len() != 0 {
		t.Fatalf("nothing may be printed before the refusal, got %q", out.String())
	}
	secretsMigrateYes = true
	if err := runSecretsMigrate(&out, strings.NewReader("")); err != nil {
		t.Fatal(err)
	}
	var doc struct {
		Findings []map[string]any `json:"findings"`
		Outcomes []map[string]any `json:"outcomes"`
	}
	dec := json.NewDecoder(bytes.NewReader(out.Bytes()))
	if err := dec.Decode(&doc); err != nil {
		t.Fatalf("output is not JSON: %v\n%s", err, out.String())
	}
	if dec.More() {
		t.Fatalf("more than one JSON document:\n%s", out.String())
	}
	if len(doc.Findings) != 1 || len(doc.Outcomes) != 1 || doc.Outcomes[0]["result"] != "deleted" {
		t.Fatalf("document %+v", doc)
	}
	if strings.Contains(out.String(), "Hand-made Secrets") {
		t.Fatal("the text plan leaked into the JSON")
	}
}

func TestSecretsMigrateJSONApplyFailsWhenAuditFails(t *testing.T) {
	resetSecretsFlags(t)
	var calls []string
	secretsRunner = secretsApplyFake(&calls, true)
	secretsMigrateApply, secretsMigrateJSON, secretsMigrateYes = true, true, true
	var out bytes.Buffer
	err := runSecretsMigrate(&out, strings.NewReader(""))
	if err == nil || !strings.Contains(err.Error(), "audit log") {
		t.Fatalf("want audit error, got %v", err)
	}
	var doc map[string]any
	if jerr := json.Unmarshal(out.Bytes(), &doc); jerr != nil || !strings.Contains(out.String(), "auditError") {
		t.Fatalf("JSON %v\n%s", jerr, out.String())
	}
}

func TestUpgradeSecretsNoticeSilentWhenNothingNeedsDoing(t *testing.T) {
	resetSecretsFlags(t)
	var calls []string
	base := secretsFake(&calls)
	// Only a Secret Cairn leaves alone (it also holds other keys): no notice on upgrade.
	secretsNoticeRunner = func(stdin, name string, args ...string) (string, error) {
		if strings.Contains(strings.Join(args, " "), "get secrets -o go-template") {
			return "cairn-sdk\tOpaque\tplatform\t\tPLATFORM_SDK_TOKEN,PLATFORM_URL,\n" +
				"mixed\tOpaque\t\t\tPLATFORM_URL,SMTP_PASSWORD,\n", nil
		}
		return base(stdin, name, args...)
	}
	var out bytes.Buffer
	upgradeSecretsNotice(&out)
	if out.Len() != 0 {
		t.Fatalf("notice for nothing to do: %q", out.String())
	}
}

func TestNoticeRunnerKeepsStderrOffTheTerminal(t *testing.T) {
	// The upgrade notice must not use the runner that writes kubectl's stderr to the terminal.
	resetSecretsFlags(t)
	if fmt.Sprintf("%p", secretsNoticeRunner) == fmt.Sprintf("%p", mfa.ExecRunner) {
		t.Fatal("the notice uses the terminal-stderr runner")
	}
	if fmt.Sprintf("%p", secretsNoticeRunner) != fmt.Sprintf("%p", mfa.QuietExecRunner) {
		t.Fatal("the notice must use mfa.QuietExecRunner by default")
	}
}
