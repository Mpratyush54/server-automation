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
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		return enc.Encode(rep)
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
	if secretsMigrateJSON {
		enc := json.NewEncoder(w)
		enc.SetIndent("", "  ")
		if err := enc.Encode(out); err != nil {
			return err
		}
		return applyError(out)
	}
	secretmigrate.PrintOutcomes(w, out)
	return applyError(out)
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

// upgradeSecretsNotice prints one line after an upgrade when hand-made Secrets duplicate Cairn's.
// Read-only and bounded; any failure is silent (the upgrade has already succeeded).
var upgradeSecretsNotice = func(w io.Writer) {
	done := make(chan string, 1)
	go func() {
		defer func() { _ = recover() }()
		rep, err := secretmigrate.Detect(secretsRunner, "")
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
	f.BoolVar(&secretsMigrateJSON, "json", false, "print JSON")
	secretsCmd.AddCommand(secretsMigrateCmd)
	rootCmd.AddCommand(secretsCmd)
}
