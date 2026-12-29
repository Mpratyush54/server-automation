package cmd

import (
	"encoding/json"
	"fmt"
	"os"

	"github.com/fatih/color"
	"github.com/spf13/cobra"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/components"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/diagnostics"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/state"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/versions"
)

// cfg is loaded once from the environment and /etc/platform/.env. There is
// no --config flag: that file is the install's single saved state, also read
// by backups, restores, the host-operations agent and the auto-update jobs.
var (
	cfg     = config.Load()
	Version = "dev"
)

var rootCmd = &cobra.Command{
	Use:          "platformctl",
	SilenceUsage: true, // a failing step should not dump the help text into its log
	Short:        "Platform server bootstrap and management tool",
	Long:         `PlatformCTL provisions and manages a full Platform stack on a fresh Ubuntu server using pre-built GHCR images (no on-server compile).`,
	Run: func(cmd *cobra.Command, args []string) {
		cmd.Help()
	},
}

var provisionCmd = &cobra.Command{
	Use:   "provision",
	Short: "Full server bootstrap from pre-built images",
	RunE: func(cmd *cobra.Command, args []string) error {
		err := runProvision()
		sendDiagnostics(diagnostics.KindProvision, err)
		return err
	},
}

var installCmd = &cobra.Command{
	Use:   "install <component>",
	Short: "Install a specific component",
	Args:  cobra.ExactArgs(1),
	RunE: func(cmd *cobra.Command, args []string) error {
		return runInstall(args[0])
	},
	ValidArgsFunction: func(cmd *cobra.Command, args []string, toComplete string) ([]string, cobra.ShellCompDirective) {
		var names []string
		for _, c := range components.All() {
			names = append(names, c.Name)
		}
		return names, cobra.ShellCompDirectiveNoFileComp
	},
}

var statusCmd = &cobra.Command{
	Use:   "status",
	Short: "Check health of all platform components",
	RunE: func(cmd *cobra.Command, args []string) error {
		color.Cyan("\n  ■ Platform Health Check\n")
		printHardeningStatus()
		if joinedRole() == "" {
			printLicenseStatus(os.Stdout)
		}
		if joinedRole() == "agent" {
			return agentStatus(os.Stdout)
		}
		if cfg.IsHA() {
			if err := printClusterStatus(os.Stdout); err != nil {
				color.Red("  ✗ cluster status: %v", err)
			}
			// Also on joined servers: when the first server is down they are
			// where an operator checks the datastores and the volumes.
			statusHADatastores(os.Stdout)
		}
		if components.PostgresUsesCNPG(cfg) {
			components.PrintCNPGOperatorStatus(os.Stdout, cfg)
			components.PrintPostgresHAStatus(os.Stdout)
		} else {
			color.Yellow("  PostgreSQL: Bitnami release (no point-in-time recovery); move it to CloudNativePG: sudo platformctl postgres migrate --confirm")
		}
		if joinedRole() == "server" {
			// Joined servers run k3s only; the platform is checked on the first server.
			return nil
		}
		// Persistent while backups stay on the server (#186).
		components.PrintBackupTargetStatus(os.Stdout, cfg)
		if meta, err := state.LockInfo(); err == nil && meta != "" {
			color.Yellow("  · provision lock present (%s) — status does not wait on it", meta)
		}
		if err := components.CheckHealth(cfg); err != nil {
			return fmt.Errorf("health check failed: %w", err)
		}
		return nil
	},
}

var seedCmd = &cobra.Command{
	Use:   "seed",
	Short: "Seed admin user and default configuration",
	RunE: func(cmd *cobra.Command, args []string) error {
		return components.SeedAdmin(cfg)
	},
}

var versionCmd = &cobra.Command{
	Use:   "version",
	Short: "Print platformctl version",
	Run: func(cmd *cobra.Command, args []string) {
		fmt.Printf("platformctl %s\n", Version)
		fmt.Printf("default image tag: %s\n", config.DefaultImageTag)
	},
}

func Execute() {
	if err := rootCmd.Execute(); err != nil {
		os.Exit(1)
	}
}

var updateCmd = &cobra.Command{
	Use:   "update",
	Short: "Pull newest Platform images from GHCR and roll deployments; refresh this server's kube-vip manifest",
	Long: `Refreshes this server's kube-vip manifest (ha, vip mode) to the installed
platformctl release, then pulls the newest Platform images and rolls the
deployments. After an upgrade, run it on every server: k3s applies each
server's own kube-vip manifest when it starts there. On a node that joined
the cluster it only refreshes the local files.`,
	RunE: func(cmd *cobra.Command, args []string) error {
		err := runUpdate(cmd.OutOrStdout())
		sendDiagnostics(diagnostics.KindUpdate, err)
		return err
	},
}

var recoverCmd = &cobra.Command{
	Use:   "recover",
	Short: "Restore API and admin login after a broken secret rotate",
	Long: `Backs up /etc/platform and cluster secrets, writes passwords to the
break-glass copy (/etc/platform/.env and /etc/platform/credentials) and to the
platform-credentials Secret the API reads, then reconnects Postgres.

ALTER USER is used only when no stored password still authenticates.
The working password is saved on disk before any role change.

After recover:

  sudo platformctl update`,
	RunE: func(cmd *cobra.Command, args []string) error {
		os.Setenv("KUBECONFIG", "/etc/rancher/k3s/k3s.yaml")
		cfg.RegisterSecrets()
		sess := startRunLog("recover")
		defer sess.Close()
		return redact.Err(components.RecoverAccess(cfg))
	},
}

var repairCmd = &cobra.Command{
	Use:   "repair",
	Short: "Self-heal TLS and SSO: fix Let's Encrypt issues (or fall back to the internal CA) and re-apply OIDC wiring",
	Long: `Safe to run any time; every step is idempotent.

  1. Ensures per-client OIDC secrets exist (saved to /etc/platform/.env).
  2. Re-applies the API's OIDC issuer and client registry, and the SSO
     settings of Grafana, ArgoCD, MinIO, oauth2-proxy and Portainer.
  3. Ensures a valid TLS certificate: Let's Encrypt when possible, otherwise
     the platform's internal CA, and makes ArgoCD and MinIO trust it.`,
	RunE: func(cmd *cobra.Command, args []string) error {
		unlock, err := state.AcquireLock("repair")
		if err != nil {
			return err
		}
		defer unlock()
		os.Setenv("KUBECONFIG", "/etc/rancher/k3s/k3s.yaml")
		// Adopt credentials rotated at runtime before reusing them (SSO setup
		// logs in to Portainer with the admin password).
		if err := components.SyncCredentialsFromCluster(cfg); err != nil {
			color.Yellow("  · could not read platform Secrets (%v); using /etc/platform/.env", err)
		}
		cfg.GenerateSecrets() // only fills values that are missing
		if err := cfg.SaveEnvFile("/etc/platform/.env"); err != nil {
			return fmt.Errorf("save /etc/platform/.env: %w", err)
		}
		ssoErr := components.RepairSSO(cfg)
		tlsErr := components.EnsureTLS(cfg)
		if ssoErr != nil || tlsErr != nil {
			return fmt.Errorf("repair finished with problems: sso=%v tls=%v", ssoErr, tlsErr)
		}
		color.Green("\n  ✓ Repair complete")
		return nil
	},
}

var backupCmd = &cobra.Command{
	Use:   "backup",
	Short: "Copy /etc/platform/.env and the platform/database Secrets to a timestamped host backup",
	RunE: func(cmd *cobra.Command, args []string) error {
		os.Setenv("KUBECONFIG", "/etc/rancher/k3s/k3s.yaml")
		if backupAll {
			return runFullBackup()
		}
		dir, err := components.BackupLocalState("", "")
		if err != nil {
			return err
		}
		fmt.Printf("backup written to %s\n", dir)
		return nil
	},
}

var chartsJSON bool

// chartsCmd prints the pinned version table (internal/versions) for CI scripts
// such as the image-list generator and the offline bundle builder.
var chartsCmd = &cobra.Command{
	Use:    "charts",
	Short:  "Print pinned k3s, Helm and chart versions",
	Hidden: true,
	RunE: func(cmd *cobra.Command, args []string) error {
		if chartsJSON {
			enc := json.NewEncoder(os.Stdout)
			enc.SetIndent("", "  ")
			return enc.Encode(map[string]any{
				"k3s":          versions.K3sVersion,
				"helm":         versions.HelmVersion,
				"charts":       versions.All(),
				"chartMirror":  versions.ChartMirror,
				"k3sMirror":    versions.K3sMirror,
				"staticImages": versions.StaticImages(),
				"licenseClient": map[string]any{
					"version": versions.LicenseClientVersion,
					"baseUrl": versions.LicenseClientBaseURL,
					"sha256":  versions.LicenseClientSHA256,
				},
			})
		}
		fmt.Printf("k3s  %s\nhelm %s\n", versions.K3sVersion, versions.HelmVersion)
		for _, c := range versions.All() {
			fmt.Printf("%-24s %-12s %s\n", c.Name, c.Version, c.RemoteRef())
		}
		return nil
	},
}

func init() {
	installCmd.Flags().BoolVar(&cfg.ResetPortainer, "reset", false, "wipe Portainer data before reinstalling (portainer only)")
	chartsCmd.Flags().BoolVar(&chartsJSON, "json", false, "machine-readable output")
	rootCmd.AddCommand(chartsCmd)
	rootCmd.AddCommand(provisionCmd)
	rootCmd.AddCommand(installCmd)
	rootCmd.AddCommand(statusCmd)
	rootCmd.AddCommand(seedCmd)
	rootCmd.AddCommand(updateCmd)
	rootCmd.AddCommand(recoverCmd)
	rootCmd.AddCommand(backupCmd)
	rootCmd.AddCommand(repairCmd)
	rootCmd.AddCommand(versionCmd)
	rootCmd.AddCommand(mfaCmd) // break-glass MFA disable (#24)

	rootCmd.PersistentFlags().BoolVar(&cfg.NonInteractive, "auto", false, "non-interactive mode")
	provisionCmd.Flags().IntVar(&parallelFlag, "parallel", 0,
		"cluster steps to run at once (default 4, env PLATFORMCTL_PARALLEL; 1 = serial with live output)")
	provisionCmd.Flags().StringVar(&profileFlag, "profile", "",
		"component set: minimal | standard | full | ha (default standard, env PLATFORM_PROFILE)")
	provisionCmd.Flags().StringVar(&bundleFlag, "bundle", "",
		"offline bundle: path to platform-bundle-*.tar.zst, or 'auto' to download the matching release")
}

func runInstall(name string) error {
	if cfg.ResetPortainer && name != "portainer" {
		return fmt.Errorf("--reset is only supported for portainer")
	}
	// Steps launched by `provision` run as children while the parent holds the
	// provision lock; standalone `install` takes the lock itself.
	if !isChild() {
		unlock, err := state.AcquireLock("install:" + name)
		if err != nil {
			return err
		}
		defer unlock()
	}

	os.Setenv("KUBECONFIG", "/etc/rancher/k3s/k3s.yaml")
	comp := components.Find(name)
	if comp == nil {
		return fmt.Errorf("unknown component: %s\nAvailable: longhorn, longhorn-monitoring, ingress-nginx, cert-manager, postgresql, postgresql-backup, postgresql-monitoring, mongodb, redis, minio, argocd, monitoring, alert-routing, oauth2-proxy, portainer, platform, ingress, ingress-metrics, routing, auto-update, kyverno", name)
	}
	cfg.GenerateSecrets()
	if !isChild() {
		if err := cfg.SaveEnvFile("/etc/platform/.env"); err != nil {
			return err
		}
	}
	return comp.Install(cfg)
}
