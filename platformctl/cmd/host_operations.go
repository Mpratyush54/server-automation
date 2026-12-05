package cmd

import (
	"fmt"
	"io"

	"github.com/spf13/cobra"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/components"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
)

// enablePortalHostOpsFlag is provision --enable-portal-host-operations.
var enablePortalHostOpsFlag bool

// Swapped in tests.
var (
	hostOpsEnable  = components.EnableHostOperations
	hostOpsDisable = components.DisableHostOperations
	hostOpsStatus  = components.HostOperationsStatus
	hostOpsSaveEnv = func(value string) error { return upsertEnvKey(envFilePath, components.HostOperationsEnvKey, value) }
)

// resolvePortalHostOperations settles PORTAL_HOST_OPERATIONS for provision:
// the flag turns it on; otherwise a saved choice is kept and a fresh install
// records "false" (off by default).
func resolvePortalHostOperations(c *config.Config) {
	if enablePortalHostOpsFlag {
		c.PortalHostOperations = "true"
	} else if c.PortalHostOperations == "" {
		c.PortalHostOperations = "false"
	}
}

// setHostOperations applies the choice to the cluster, then saves it, so the
// saved value never claims a state the cluster does not have.
func setHostOperations(w io.Writer, enable bool) error {
	hostKubeconfig()
	if enable {
		if err := hostOpsEnable(); err != nil {
			return err
		}
	} else if err := hostOpsDisable(); err != nil {
		return err
	}
	if err := hostOpsSaveEnv(fmt.Sprintf("%t", enable)); err != nil {
		return fmt.Errorf("save %s: %w", envFilePath, err)
	}
	if enable {
		fmt.Fprintln(w, "Portal host operations are on: admins can run backups, restore tests and upgrades from the portal.")
		fmt.Fprintln(w, "Each one needs the admin role and a second-factor check, and is written to the audit log.")
	} else {
		fmt.Fprintln(w, "Portal host operations are off. The portal shows the server command for each action instead.")
	}
	fmt.Fprintf(w, "Saved %s=%t in %s.\n", components.HostOperationsEnvKey, enable, envFilePath)
	return nil
}

func printHostOperationsStatus(w io.Writer) error {
	hostKubeconfig()
	st, err := hostOpsStatus()
	if err != nil {
		return err
	}
	switch {
	case st.Enabled():
		fmt.Fprintln(w, "Portal host operations: on")
	case !st.CanCreateJobs && !st.PolicyBound:
		fmt.Fprintln(w, "Portal host operations: off")
		fmt.Fprintf(w, "Turn on with: %s\n", components.HostOperationsEnable)
	default:
		// Half applied (for example a manual change): say what is missing.
		fmt.Fprintf(w, "Portal host operations: incomplete (API may create Jobs: %t, admission policy bound: %t)\n", st.CanCreateJobs, st.PolicyBound)
		fmt.Fprintf(w, "Fix with: %s, or sudo platformctl host-operations disable\n", components.HostOperationsEnable)
	}
	return nil
}

func init() {
	provisionCmd.Flags().BoolVar(&enablePortalHostOpsFlag, "enable-portal-host-operations", false,
		"let admins run backups and upgrades from the portal (off by default; change later with platformctl host-operations)")

	hostOpsCmd := &cobra.Command{
		Use:   "host-operations",
		Short: "Turn portal backups and upgrades on or off (they run platformctl on this server)",
		Long: `Portal host operations let admins set up backups, run a backup or restore test,
and upgrade from the portal. Each runs platformctl on the server in a Kubernetes
Job, confined by the platform-host-operations admission policy.

They are off by default. "enable" gives the API the right to create those Jobs
and binds the policy; "disable" removes both. The choice is saved in
/etc/platform/.env (PORTAL_HOST_OPERATIONS) and kept across upgrades.`,
	}
	hostOpsCmd.AddCommand(
		&cobra.Command{Use: "enable", Short: "Let admins run backups and upgrades from the portal", Args: cobra.NoArgs,
			RunE: func(cmd *cobra.Command, _ []string) error { return setHostOperations(cmd.OutOrStdout(), true) }},
		&cobra.Command{Use: "disable", Short: "Stop the portal from running tasks on the server", Args: cobra.NoArgs,
			RunE: func(cmd *cobra.Command, _ []string) error { return setHostOperations(cmd.OutOrStdout(), false) }},
		&cobra.Command{Use: "status", Short: "Show whether portal host operations are on", Args: cobra.NoArgs,
			RunE: func(cmd *cobra.Command, _ []string) error { return printHostOperationsStatus(cmd.OutOrStdout()) }},
	)
	rootCmd.AddCommand(hostOpsCmd)
}
