package secretmigrate

import (
	"fmt"
	"io"
	"sort"
	"strings"
)

// CommandDryRun is the command the upgrade notice points to.
const CommandDryRun = "platformctl secrets migrate --dry-run"

func usedBy(f Finding) string {
	seen := map[string]bool{}
	var w []string
	for _, u := range f.Uses {
		if !seen[u.Workload] {
			seen[u.Workload] = true
			w = append(w, u.Workload)
		}
	}
	sort.Strings(w)
	if len(w) == 0 {
		return "no workload"
	}
	return strings.Join(w, ", ")
}

func describe(f Finding) string {
	if f.Kind == KindRegistry {
		return "pull secret for " + strings.Join(f.Hosts, ", ")
	}
	keys := append(append([]string{}, f.Keys...), f.ExtraKeys...)
	return "SDK secret (" + strings.Join(keys, ", ") + ")"
}

func verb(a Action, dryRun bool) string {
	switch a {
	case ActionAdopt:
		if dryRun {
			return "would replace with"
		}
		return "replace with"
	case ActionDelete:
		if dryRun {
			return "would delete; replaced by"
		}
		return "delete; replaced by"
	case ActionChangeManifests:
		return "change manifests to use"
	}
	return "left as it is; replacement"
}

// Print writes the findings, grouped by namespace. dryRun says nothing was changed.
func Print(w io.Writer, rep Report, dryRun bool) {
	if len(rep.Findings) == 0 {
		fmt.Fprintln(w, "No hand-made Secrets duplicate the ones Cairn manages (cairn-registry, cairn-sdk).")
	} else {
		if dryRun {
			fmt.Fprintln(w, "Hand-made Secrets that Cairn now manages (dry run: nothing was changed)")
		} else {
			fmt.Fprintln(w, "Hand-made Secrets that Cairn now manages")
		}
		ns := ""
		for _, f := range rep.Findings {
			if f.Namespace != ns {
				ns = f.Namespace
				fmt.Fprintf(w, "\n%s (environment %s)\n", f.Namespace, f.Env)
			}
			fmt.Fprintf(w, "  %s: %s, used by %s\n", f.Secret, describe(f), usedBy(f))
			fmt.Fprintf(w, "    -> %s %s\n", verb(f.Action, dryRun), f.Replacement)
			if f.Reason != "" {
				fmt.Fprintf(w, "       %s\n", f.Reason)
			}
			for _, l := range f.Manifest {
				fmt.Fprintf(w, "       - %s\n", l)
			}
			if f.Action == ActionDelete && hasKey(f.Keys, "PLATFORM_SDK_TOKEN") {
				fmt.Fprintln(w, "       its SDK token is revoked too if Cairn issued it for this project (--keep-tokens to skip)")
			}
		}
	}
	for _, e := range rep.Errors {
		fmt.Fprintf(w, "\nnot inspected: %s\n", e)
	}
	if n := rep.Actionable(); n > 0 && dryRun {
		fmt.Fprintf(w, "\n%d change(s) ready. Run `platformctl secrets migrate --apply` to make them (asks before changing anything).\n", n)
	}
}

// AuditFailed reports whether any change was made without its audit log entry.
func AuditFailed(out []Outcome) bool {
	for _, o := range out {
		if o.AuditError != "" {
			return true
		}
	}
	return false
}

// PrintOutcomes writes what --apply did.
func PrintOutcomes(w io.Writer, out []Outcome) {
	if len(out) == 0 {
		fmt.Fprintln(w, "Nothing to change.")
		return
	}
	for _, o := range out {
		line := fmt.Sprintf("%s/%s: %s", o.Namespace, o.Secret, o.Result)
		if o.Detail != "" {
			line += " (" + o.Detail + ")"
		}
		fmt.Fprintln(w, line)
		if o.AuditError != "" {
			fmt.Fprintf(w, "  warning: %s\n", o.AuditError)
		}
	}
}

// needsAction is a finding the operator has something to do about: a change --apply makes, or
// manifest lines to change. Secrets Cairn leaves alone ("keep") need nothing and are not counted.
func needsAction(f Finding) bool {
	return f.Action == ActionAdopt || f.Action == ActionDelete || f.Action == ActionChangeManifests
}

// Notice is the one line `platformctl upgrade` prints when there is something to do ("" if not).
// Findings Cairn leaves alone are not counted, so the line does not repeat on every upgrade for
// Secrets nobody needs to touch.
func Notice(rep Report) string {
	var todo []Finding
	for _, f := range rep.Findings {
		if needsAction(f) {
			todo = append(todo, f)
		}
	}
	if len(todo) == 0 {
		return ""
	}
	var names []string
	for i, f := range todo {
		if i == 3 {
			names = append(names, "...")
			break
		}
		names = append(names, f.Secret+" in "+f.Namespace)
	}
	return fmt.Sprintf("Notice: %d hand-made Secret(s) duplicate the ones Cairn manages now (%s). Review: %s",
		len(todo), strings.Join(names, ", "), CommandDryRun)
}
