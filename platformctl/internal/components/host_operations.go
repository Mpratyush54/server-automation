package components

import (
	"fmt"
	"strings"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/shell"
)

// Portal host operations (backups and upgrades started from the portal) are
// off by default. Turning them on applies platform-host-operations.yaml: the
// binding that enforces the platform-host-operations admission policy, then a
// Role that lets the API create and delete Jobs in the platform namespace.
// Turning them off deletes both, rights first. The choice is saved as
// PORTAL_HOST_OPERATIONS in /etc/platform/.env and re-applied on every update.
const (
	HostOperationsManifest = "platform-host-operations.yaml"
	HostOperationsEnvKey   = "PORTAL_HOST_OPERATIONS"
	HostOperationsEnable   = "sudo platformctl host-operations enable"
	hostOpsRole            = "platform-api-host-operations"
	hostOpsBinding         = "platform-host-operations"
	hostOpsInputSecret     = "platform-host-op-input"
)

// Swapped in tests.
var (
	hostOpsApply   = shell.RunWithInput
	hostOpsKubectl = func(args ...string) (string, error) { return shell.Output("kubectl", args...) }
)

// EnableHostOperations lets the portal start host operations.
func EnableHostOperations() error {
	m := readManifest(HostOperationsManifest)
	if m == "" {
		return fmt.Errorf("%s missing", HostOperationsManifest)
	}
	if _, err := hostOpsApply("kubectl", []string{"apply", "-f", "-"}, m); err != nil {
		return fmt.Errorf("apply portal host operation rights: %w", err)
	}
	return nil
}

// DisableHostOperations removes the API's Job rights, then the policy binding,
// and any leftover input Secret. A task that is already running finishes.
func DisableHostOperations() error {
	steps := [][]string{
		{"-n", "platform", "delete", "rolebinding", hostOpsRole, "--ignore-not-found"},
		{"-n", "platform", "delete", "role", hostOpsRole, "--ignore-not-found"},
		{"delete", "validatingadmissionpolicybinding", hostOpsBinding, "--ignore-not-found"},
		{"-n", "platform", "delete", "secret", hostOpsInputSecret, "--ignore-not-found"},
	}
	for _, args := range steps {
		if out, err := hostOpsKubectl(args...); err != nil {
			return fmt.Errorf("kubectl %s: %w: %s", strings.Join(args, " "), err, strings.TrimSpace(out))
		}
	}
	return nil
}

// ReconcileHostOperations applies the saved choice. Unset (a server whose
// .env predates the setting, or one that joined later) changes nothing.
func ReconcileHostOperations(cfg *config.Config) error {
	switch cfg.PortalHostOperations {
	case "true":
		return EnableHostOperations()
	case "false":
		return DisableHostOperations()
	default:
		return nil
	}
}

// HostOperationsState is what `platformctl host-operations status` reports.
type HostOperationsState struct {
	// CanCreateJobs: the API's service account may create Jobs in platform.
	CanCreateJobs bool
	// PolicyBound: the platform-host-operations admission policy is enforced.
	PolicyBound bool
}

// Enabled is true only when both halves are in place.
func (s HostOperationsState) Enabled() bool { return s.CanCreateJobs && s.PolicyBound }

// HostOperationsStatus reads the live cluster state.
func HostOperationsStatus() (HostOperationsState, error) {
	var st HostOperationsState
	out, err := hostOpsKubectl("auth", "can-i", "create", "jobs.batch", "-n", "platform", "--as=system:serviceaccount:platform:platform-api")
	// can-i exits 1 for "no".
	ans := strings.TrimSpace(out)
	if i := strings.LastIndex(ans, "\n"); i >= 0 {
		ans = strings.TrimSpace(ans[i+1:])
	}
	if err != nil && ans != "no" {
		return st, fmt.Errorf("kubectl auth can-i: %w: %s", err, ans)
	}
	st.CanCreateJobs = ans == "yes"
	out, err = hostOpsKubectl("get", "validatingadmissionpolicybinding", hostOpsBinding, "--ignore-not-found", "-o", "name")
	if err != nil {
		return st, fmt.Errorf("kubectl get validatingadmissionpolicybinding: %w: %s", err, strings.TrimSpace(out))
	}
	st.PolicyBound = strings.TrimSpace(out) != ""
	return st, nil
}
