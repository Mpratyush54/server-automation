package cmd

import (
	"bufio"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"strings"
	"time"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/mfa"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/secretmigrate"
	"github.com/spf13/cobra"
	"golang.org/x/term"
)

var (
	secretsMigrateApply, secretsMigrateYes, secretsMigrateKeepTokens, secretsMigrateJSON bool
	secretsMigrateDryRun                                                                 bool
	secretsMigrateNamespace                                                              string
)

// secretsRunner runs kubectl (tests replace it).
var secretsRunner secretmigrate.Runner = mfa.ExecRunner

// secretsNoticeRunner runs kubectl for the upgrade notice: stderr is captured, never printed,
// because the notice is a silent background check (tests replace it).
var secretsNoticeRunner secretmigrate.Runner = mfa.QuietExecRunner

// secretsInteractive reports whether a confirmation can be asked.
var secretsInteractive = func() bool { return term.IsTerminal(int(os.Stdin.Fd())) }

var secretsCmd = &cobra.Command{
	Use:   "secrets",
	Short: "Environment Secrets that Cairn manages (cairn-registry, cairn-sdk)",
}

var secretsMigrateCmd = &cobra.Command{
	Use:   "migrate",
	Short: "Move environments from hand-made Secrets to the ones Cairn manages (dry run unless --apply)",
	Long: `Finds Secrets created by hand before Cairn wrote its own in every environment namespace:

  - pull secrets (dockerconfigjson) for the registry of the project's stored credential, e.g.
    ghcr-pull: replaced by Cairn's copy under the same name ("Also create as"), so manifests
    keep working unchanged;
  - Secrets holding PLATFORM_SDK_TOKEN or PLATFORM_URL: replaced by cairn-sdk. While a workload
    still references one, the manifest lines to change are printed; once none does, it can be
    deleted and the SDK token it carried is revoked (--keep-tokens to skip).

Without --apply nothing changes. --apply shows the plan and asks before changing anything
(--yes to confirm without a prompt). Every change is audit-logged. Your repository is never touched.`,
	Args: cobra.NoArgs,
	RunE: func(c *cobra.Command, _ []string) error {
		hostKubeconfig()
		return runSecretsMigrate(c.OutOrStdout(), c.InOrStdin())
	},
}

func runSecretsMigrate(w io.Writer, in io.Reader) error {
	if secretsMigrateApply && secretsMigrateDryRun {
		return errors.New("--apply and --dry-run cannot be used together")
	}
	rep, err := secretmigrate.Detect(secretsRunner, secretsMigrateNamespace)
	if err != nil {
		return err
	}
	if secretsMigrateJSON && !secretsMigrateApply {
		return writeJSON(w, rep)
	}
	if secretsMigrateJSON {
		return runSecretsMigrateApplyJSON(w, rep)
	}
	secretmigrate.Print(w, rep, !secretsMigrateApply)
	if !secretsMigrateApply || rep.Actionable() == 0 {
		return nil
	}
	if !secretsMigrateYes {
		if !secretsInteractive() {
			return errors.New("not a terminal: re-run with --yes to confirm the changes above")
		}
		fmt.Fprintf(w, "\nMake these %d change(s)? Type yes to continue: ", rep.Actionable())
		answer, _ := bufio.NewReader(in).ReadString('\n')
		if strings.TrimSpace(strings.ToLower(answer)) != "yes" {
			fmt.Fprintln(w, "Nothing changed.")
			return nil
		}
	}
	db, err := secretmigrate.OpenDB(secretsRunner)
	if err != nil {
		return fmt.Errorf("%w; nothing changed (changes are audit-logged in the platform database)", err)
	}
	host, _ := os.Hostname()
	out := secretmigrate.Apply(secretsRunner, rep, secretmigrate.Options{Host: host, KeepTokens: secretsMigrateKeepTokens, DB: db})
	fmt.Fprintln(w)
	secretmigrate.PrintOutcomes(w, out)
	return applyError(out)
}

func writeJSON(w io.Writer, v any) error {
	enc := json.NewEncoder(w)
	enc.SetIndent("", "  ")
	return enc.Encode(v)
}

// applyJSON is the single document --json --apply prints: the plan and what was done.
type applyJSON struct {
	Findings []secretmigrate.Finding `json:"findings"`
	Errors   []string                `json:"errors,omitempty"`
	Outcomes []secretmigrate.Outcome `json:"outcomes"`
}

// runSecretsMigrateApplyJSON prints only JSON on stdout: no plan text and no prompt (--yes is
// required), and errors that stop the run go to stderr through the returned error.
func runSecretsMigrateApplyJSON(w io.Writer, rep secretmigrate.Report) error {
	doc := applyJSON{Findings: rep.Findings, Errors: rep.Errors, Outcomes: []secretmigrate.Outcome{}}
	if doc.Findings == nil {
		doc.Findings = []secretmigrate.Finding{}
	}
	if rep.Actionable() == 0 {
		return writeJSON(w, doc)
	}
	if !secretsMigrateYes {
		return errors.New("--json with --apply needs --yes: a confirmation prompt would mix text into the JSON; review the plan with --json first")
	}
	db, err := secretmigrate.OpenDB(secretsRunner)
	if err != nil {
		return fmt.Errorf("%w; nothing changed (changes are audit-logged in the platform database)", err)
	}
	host, _ := os.Hostname()
	if out := secretmigrate.Apply(secretsRunner, rep, secretmigrate.Options{Host: host, KeepTokens: secretsMigrateKeepTokens, DB: db}); len(out) > 0 {
		doc.Outcomes = out
	}
	if err := writeJSON(w, doc); err != nil {
		return err
	}
	return applyError(doc.Outcomes)
}

// applyError makes the command exit non-zero when a change failed, or when a change was made
// but could not be written to the audit log.
func applyError(out []secretmigrate.Outcome) error {
	for _, o := range out {
		if o.Result == "failed" {
			return errors.New("some changes failed; see above")
		}
	}
	if secretmigrate.AuditFailed(out) {
		return errors.New("some changes were made but could not be written to the audit log; see the warnings above")
	}
	return nil
}

// upgradeSecretsNotice prints one line after an upgrade when hand-made Secrets duplicate Cairn's
// and something needs doing.
// Read-only and bounded; any failure is silent (the upgrade has already succeeded).
var upgradeSecretsNotice = func(w io.Writer) {
	done := make(chan string, 1)
	go func() {
		defer func() { _ = recover() }()
		rep, err := secretmigrate.Detect(secretsNoticeRunner, "")
		if err != nil {
			done <- ""
			return
		}
		done <- secretmigrate.Notice(rep)
	}()
	select {
	case line := <-done:
		if line != "" {
			fmt.Fprintln(w, line)
		}
	case <-time.After(60 * time.Second):
	}
}

func init() {
	f := secretsMigrateCmd.Flags()
	f.BoolVar(&secretsMigrateDryRun, "dry-run", false, "only list what was found and what replaces it (the default without --apply)")
	f.BoolVar(&secretsMigrateApply, "apply", false, "make the changes (asks first)")
	f.BoolVar(&secretsMigrateYes, "yes", false, "with --apply: confirm without a prompt")
	f.BoolVar(&secretsMigrateKeepTokens, "keep-tokens", false, "do not revoke the SDK token of a deleted SDK secret")
	f.StringVar(&secretsMigrateNamespace, "namespace", "", "only this environment namespace")
	f.BoolVar(&secretsMigrateJSON, "json", false, "print JSON only (with --apply: one document with the plan and the outcomes; needs --yes)")
	secretsCmd.AddCommand(secretsMigrateCmd)
	rootCmd.AddCommand(secretsCmd)
}
