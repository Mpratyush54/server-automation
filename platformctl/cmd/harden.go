package cmd

import (
	"bufio"
	"fmt"
	"io"
	"net"
	"net/netip"
	"os"
	"os/user"
	"path/filepath"
	"runtime"
	"strings"
	"time"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/harden"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/ingressha"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/shell"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/state"
	"github.com/spf13/cobra"
)

var hardenCmd = &cobra.Command{
	Use:   "harden",
	Short: "Apply or reconcile the single-node Ubuntu host security baseline",
	RunE: func(cmd *cobra.Command, args []string) error {
		unlock, err := state.AcquireLock("harden")
		if err != nil {
			return err
		}
		defer unlock()
		if cfg.SkipHardening {
			fmt.Println("Host hardening skipped (PLATFORM_HARDEN=false or SKIP_HARDENING=true)")
			return nil
		}
		if err := runHardening(); err != nil {
			return err
		}
		_, rebootErr := os.Stat("/var/run/reboot-required")
		fmt.Println(hardeningSummary(state.IsDone("harden-ssh"), rebootErr == nil))
		return nil
	},
}

// hardeningSummary is the one line `platformctl harden` prints on success.
func hardeningSummary(sshKeyOnly, rebootRequired bool) string {
	line := "Host hardening applied: firewall, fail2ban and automatic security updates are on; "
	if sshKeyOnly {
		line += "SSH accepts keys only."
	} else {
		line += "SSH password login is kept."
	}
	if rebootRequired {
		line += " Reboot to finish installing security updates."
	}
	return line
}

func init() {
	rootCmd.AddCommand(hardenCmd)
	provisionCmd.Flags().BoolVar(&cfg.SkipHardening, "skip-hardening", cfg.SkipHardening, "leave host security to the operator (PLATFORM_HARDEN=false)")
	for _, c := range []*cobra.Command{provisionCmd, hardenCmd} {
		c.Flags().BoolVar(&cfg.SkipSSHHardening, "skip-ssh-hardening", cfg.SkipSSHHardening, "leave sshd unchanged: keep password login (PLATFORM_SSH_HARDEN=false)")
	}
	rootCmd.PersistentFlags().BoolVar(&cfg.WAF, "waf", cfg.WAF, "enable ingress ModSecurity + OWASP CRS in detection mode (PLATFORM_WAF)")
	rootCmd.PersistentFlags().BoolVar(&cfg.NginxAuthJail, "nginx-auth-jail", cfg.NginxAuthJail, "ban ingress basic-auth failures from /var/log/platform/ingress-error.log (requires log export)")
}

func hardeningHost() harden.Host {
	keys := []string{"/root/.ssh/authorized_keys"}
	if name := os.Getenv("SUDO_USER"); name != "" && name != "root" {
		if u, err := user.Lookup(name); err == nil {
			keys = append(keys, filepath.Join(u.HomeDir, ".ssh", "authorized_keys"))
		}
	}
	h := harden.Host{Run: shell.Output, KeyFiles: keys, NginxAuth: cfg.NginxAuthJail, SkipSSH: cfg.SkipSSHHardening || sshHandledEarly, Warn: func(s string) { fmt.Println("WARNING: " + s) }}
	if cfg.IsHA() && cfg.APIVIP != "" {
		addr, err := netip.ParseAddr(strings.TrimSpace(cfg.APIVIP))
		if err != nil || !addr.Is4() {
			fmt.Println("WARNING: API_VIP is set but invalid; skipping control-plane VIP firewall rule")
			return h
		}
		host := ingressha.Default()
		iface, err := host.Interface(cfg)
		if err != nil {
			fmt.Println("WARNING: could not detect interface for API_VIP firewall rule:", err)
			return h
		}
		// Skip the /32 VIPs kube-vip binds, or the API VIP would match itself.
		prefixes, err := host.NodePrefixes(iface, cfg.IngressVIP, cfg.APIVIP)
		if err != nil {
			fmt.Println("WARNING: could not read interface addresses for API_VIP firewall rule:", err)
			return h
		}
		h.APIVIP = addr
		for _, p := range prefixes {
			if p.Contains(addr) {
				h.NodeSubnet = p.Masked()
				break
			}
		}
		if !h.NodeSubnet.IsValid() {
			fmt.Println("WARNING: API_VIP not in a local interface subnet; skipping control-plane VIP firewall rule")
			h.APIVIP = netip.Addr{}
		}
	}
	return h
}

// existingInstall reports a host provisioned before (tests replace it).
var existingInstall = func() bool { return state.IsDone("platform") || state.IsDone("k3s") }

// confirmHardening makes host hardening on an existing server explicit: it
// changes SSH, packet filtering, automatic updates and fail2ban on a host that
// is already serving. Interactive runs ask (default yes keeps the secure
// baseline); non-interactive runs print a notice naming the opt-out.
func confirmHardening(in io.Reader, out io.Writer, interactive bool) {
	if cfg.SkipHardening || !existingInstall() {
		return
	}
	fmt.Fprintln(out, "NOTICE: this server is already provisioned. Provision (re)applies the host security baseline:")
	fmt.Fprintln(out, "  SSH settings, nftables host firewall (only 22/80/443 open), fail2ban, unattended upgrades, chrony.")
	fmt.Fprintln(out, "  To leave host security unchanged: SKIP_HARDENING=true, PLATFORM_HARDEN=false or --skip-hardening.")
	if !interactive {
		return
	}
	fmt.Fprint(out, "Apply the host security baseline now? [Y/n] ")
	line, _ := bufio.NewReader(in).ReadString('\n')
	if a := strings.TrimSpace(strings.ToLower(line)); a == "n" || a == "no" {
		cfg.SkipHardening = true
		fmt.Fprintln(out, "Host hardening skipped for this run (saved as PLATFORM_HARDEN=false).")
	}
}

func hardeningPreflight() {
	if !sshHardeningEnabled() {
		return
	}
	if !hardeningHost().HasLoginKey() {
		fmt.Println("WARNING: No unrestricted root/SUDO_USER authorized key; hardening will retain SSH password authentication. Add a login key before provisioning to disable it safely.")
	}
}

// sshHandledEarly is set once provision applied the sshd drop-in itself.
var sshHandledEarly bool

// sshHardeningEnabled reports whether this run manages sshd.
func sshHardeningEnabled() bool { return !cfg.SkipHardening && !cfg.SkipSSHHardening }

// applySSH, sshKeyPresent and canManageHost are swapped in tests.
var (
	applySSH      = func() error { return hardeningHost().SSH() }
	sshKeyPresent = func() bool { return hardeningHost().HasLoginKey() }
	canManageHost = func() bool { return runtime.GOOS == "linux" && os.Geteuid() == 0 }
)

// sshBaseline writes the key-only sshd drop-in early in provision, before
// k3s, so a run that fails later (or whose firewall confirmation fails)
// still leaves SSH safe. Only when root or the sudo user has an
// unrestricted authorized key (otherwise password login stays as it is);
// the drop-in is checked with `sshd -t` before sshd reloads, and provider
// drop-ins are never edited. A failure is restored and only warns: the
// install goes on with sshd unchanged.
func sshBaseline() {
	if !sshHardeningEnabled() {
		return
	}
	if !canManageHost() {
		return
	}
	if err := applySSH(); err != nil {
		fmt.Printf("WARNING: SSH hardening not applied, sshd left unchanged: %v\n", err)
		fmt.Println("  Fix the reported setting and run: sudo platformctl harden --auto (or keep sshd as is with --skip-ssh-hardening)")
		markSSHState(false)
		return
	}
	if sshKeyPresent() {
		markSSHState(true)
		fmt.Println("  SSH: key-only login (" + harden.SSHPath + ")")
	}
}

// markSSHState records whether sshd is key-only (`platformctl status`).
var markSSHState = func(keyOnly bool) {
	if keyOnly {
		_ = state.MarkDone("harden-ssh")
	} else {
		_ = state.Clear("harden-ssh")
	}
}

// runHardening applies the whole baseline (`platformctl harden`).
func runHardening() error {
	if err := hardenPrepare(); err != nil {
		return err
	}
	return hardenFirewall()
}

// hardenPrepare installs and configures packages, updates, fail2ban, chrony
// and SSH. It does not touch packet filtering, so provision runs it in the
// background while the cluster installs (it took ~1 minute in series).
func hardenPrepare() error {
	if runtime.GOOS != "linux" || os.Geteuid() != 0 {
		return fmt.Errorf("host hardening requires Linux and root (sudo platformctl harden)")
	}
	if err := checkHardenNodes(); err != nil {
		return err
	}
	if err := state.Clear("harden"); err != nil {
		return err
	}
	if err := state.MarkInProgress("harden"); err != nil {
		return err
	}
	return hardeningHost().Prepare()
}

// listNodes is swapped in tests.
var listNodes = func() (string, error) {
	os.Setenv("KUBECONFIG", "/etc/rancher/k3s/k3s.yaml")
	return shell.Output("kubectl", "get", "nodes", "-o", "name", "--request-timeout=10s")
}

// A server that just joined has its kubelet up before its API server answers
// (k3s may still be importing staged images), so the first node listing can
// fail for a minute or more. Retry instead of failing the whole join.
var (
	hardenNodesWait     = 4 * time.Minute
	hardenNodesInterval = 5 * time.Second
)

func listNodesRetry(timeout, interval time.Duration) (string, error) {
	deadline := time.Now().Add(timeout)
	announced := false
	for {
		out, err := listNodes()
		if err == nil && strings.TrimSpace(out) != "" {
			return out, nil
		}
		if err == nil {
			err = fmt.Errorf("the cluster lists no nodes yet")
		}
		if !time.Now().Add(interval).Before(deadline) {
			return "", fmt.Errorf("%w (waited %s for the Kubernetes API on this server)", err, timeout)
		}
		if !announced {
			fmt.Println("  Waiting for the Kubernetes API on this server before hardening...")
			announced = true
		}
		time.Sleep(interval)
	}
}

// checkHardenNodes guards the firewall against cutting a cluster apart. The
// baseline closes node API/overlay ports to everything but the configured
// peers, so a multi-node cluster is only hardened in the ha profile with
// PLATFORM_CLUSTER_NODES set. Agents have no kubeconfig; join already
// required the node list for them.
func checkHardenNodes() error {
	peers, err := clusterPeers(cfg)
	if err != nil {
		return err
	}
	if joinedRole() == "agent" {
		if len(peers) == 0 {
			return fmt.Errorf("agent hardening needs PLATFORM_CLUSTER_NODES; multi-node clusters otherwise require an operator-managed firewall (--skip-hardening)")
		}
		return nil
	}
	nodes, err := listNodesRetry(hardenNodesWait, hardenNodesInterval)
	if err != nil {
		return fmt.Errorf("verify cluster nodes before hardening: %w", err)
	}
	if len(strings.Fields(nodes)) != 1 && len(peers) == 0 {
		return fmt.Errorf("host hardening of a multi-node cluster needs the ha profile with PLATFORM_CLUSTER_NODES; otherwise use an operator-managed firewall (--skip-hardening)")
	}
	return nil
}

// hardenFirewall applies the firewall with its automatic rollback. It needs
// the platform running: confirmation checks live local ports and the API.
func hardenFirewall() error {
	// Without --auto a person must type 'confirm' within 90 s. With stdin not
	// a terminal (non-interactive SSH, or join --token-file - reading the token
	// from a pipe) nobody can, so the rules would always be rolled back: stop
	// before arming them.
	if !cfg.NonInteractive && !stdinIsTerminal() {
		return fmt.Errorf("the firewall needs a typed confirmation but standard input is not a terminal; re-run with --auto (automatic health checks confirm the rules)")
	}
	h := hardeningHost()
	peers, err := clusterPeers(cfg)
	if err != nil {
		return err
	}
	h.ClusterPeers = peers
	health := func() bool { return joinedNodeHealth(joinedRole()) }
	if joinedRole() == "" {
		health = captureHardeningBaseline(cfg).healthy
	}
	if err := h.ApplyFirewall(func() bool { return confirmFirewall(cfg.NonInteractive, health) }); err != nil {
		return err
	}
	// sshBaseline already recorded the SSH state of this provision; SSH left
	// alone (PLATFORM_SSH_HARDEN=false) is never key-only by our doing.
	if !sshHandledEarly {
		markSSHState(!cfg.SkipSSHHardening && h.HasLoginKey())
	}
	return state.MarkHardeningDone()
}

// startHardenPrepare runs hardenPrepare in the background (provision).
func startHardenPrepare() <-chan error {
	done := make(chan error, 1)
	if cfg.SkipHardening {
		done <- nil
		return done
	}
	go func() {
		track := state.Track("harden: packages, SSH, fail2ban, chrony (background)")
		err := hardenPrepare()
		if err != nil {
			track("failed")
		} else {
			track("ok")
		}
		done <- err
	}()
	return done
}

// hardeningProbe is a local TCP endpoint the firewall must keep reachable.
type hardeningProbe struct{ host, port string }

// Probes are swapped in tests; each is bounded well below the 120 s
// rollback window.
var (
	dialProbe = func(host, port string) bool {
		c, err := net.DialTimeout("tcp", net.JoinHostPort(host, port), 3*time.Second)
		if err != nil {
			return false
		}
		_ = c.Close()
		return true
	}
	// sshdListening: sshd owns port 22, or systemd does for a
	// socket-activated ssh (Ubuntu 24.04) that has not started sshd yet.
	sshdListening = func() bool {
		out, err := shell.Output("ss", "-tlnp", "sport = :22")
		return err == nil && (strings.Contains(out, "sshd") || strings.Contains(out, "\"systemd\""))
	}
	// platformAPIReady checks the platform API through real ingress routing.
	// -k permits the documented internal CA/fake-certificate bootstrap path;
	// --resolve pins the connection to the ingress address, independent of
	// public DNS.
	platformAPIReady = func(domain, ingress string) bool {
		if domain == "" {
			return false
		}
		_, err := shell.Output("curl", "--noproxy", "*", "-kfsS", "--max-time", "10", "--resolve", domain+":443:"+ingress, "https://"+domain+"/api/health/ready")
		return err == nil
	}
)

// hardeningBaseline is what answered before the firewall was applied. The
// confirmation requires SSH and everything that answered before: a firewall
// must not break what worked, but ingress or the API not being up yet (a
// bare k3s host, `harden --auto` before or after a failed provision) is no
// reason to roll it back. That used to fail every such confirmation on
// "127.0.0.1 port 80 unavailable".
type hardeningBaseline struct {
	domain, ingress string
	probes          []hardeningProbe
	open            map[hardeningProbe]bool
	api             bool
}

func captureHardeningBaseline(c *config.Config) hardeningBaseline {
	ingress := ingressProbeHost(c)
	b := hardeningBaseline{
		domain:  c.Domain,
		ingress: ingress,
		probes:  []hardeningProbe{{"127.0.0.1", "22"}, {ingress, "80"}, {ingress, "443"}, {"127.0.0.1", "6443"}},
		open:    map[hardeningProbe]bool{},
	}
	for _, p := range b.probes {
		b.open[p] = dialProbe(p.host, p.port)
	}
	b.api = b.open[hardeningProbe{ingress, "443"}] && platformAPIReady(c.Domain, ingress)
	for _, p := range b.probes[1:] {
		if !b.open[p] {
			fmt.Printf("Firewall confirmation: %s port %s does not answer yet; it is not checked\n", p.host, p.port)
		}
	}
	if b.open[hardeningProbe{ingress, "443"}] && !b.api {
		fmt.Println("Firewall confirmation: the platform API is not ready yet; it is not checked")
	}
	return b
}

// healthy is the confirmation after the firewall is applied: SSH always,
// plus every port (and the API) that answered before.
func (b hardeningBaseline) healthy() bool {
	for _, p := range b.probes {
		required := p.port == "22" || b.open[p]
		if required && !dialProbe(p.host, p.port) {
			fmt.Printf("Firewall confirmation: %s port %s unavailable\n", p.host, p.port)
			return false
		}
	}
	if !sshdListening() {
		fmt.Println("Firewall confirmation: sshd is not listening on port 22")
		return false
	}
	if b.api && !platformAPIReady(b.domain, b.ingress) {
		fmt.Println("Firewall confirmation: the platform API stopped answering through ingress")
		return false
	}
	return true
}

// ingressProbeHost is the address on which this server reaches ingress-nginx.
// Normally that is loopback: k3s ServiceLB binds 80/443 on every node. In
// ingress HA vip mode (#54) ServiceLB is disabled and the controller answers
// only on INGRESS_VIP (held by kube-vip, and routed by kube-proxy from every
// node), so a loopback probe always failed and provision rolled back the
// firewall on every vip-mode install.
func ingressProbeHost(c *config.Config) string {
	if c != nil && c.IsHA() && strings.ToLower(strings.TrimSpace(c.IngressHAMode)) == config.IngressHAModeVIP {
		if vip, err := netip.ParseAddr(strings.TrimSpace(c.IngressVIP)); err == nil && vip.Is4() {
			return vip.String()
		}
	}
	return "127.0.0.1"
}

// hardeningPorts are the local ports that must answer before a joined node
// keeps its firewall. Joined nodes do not run the platform's ingress check:
// the API is checked on the first server.
func hardeningPorts(role string) []string {
	if role == "server" {
		return []string{"22", "6443", "10250"}
	}
	return []string{"22", "10250"}
}

func joinedNodeHealth(role string) bool {
	for _, port := range hardeningPorts(role) {
		if !dialProbe("127.0.0.1", port) {
			fmt.Printf("Firewall confirmation: local port %s unavailable\n", port)
			return false
		}
	}
	return sshdListening()
}

// stdinIsTerminal reports whether standard input is an interactive terminal.
// Overridable in tests.
var stdinIsTerminal = func() bool {
	fi, err := os.Stdin.Stat()
	return err == nil && fi.Mode()&os.ModeCharDevice != 0
}

func confirmFirewall(auto bool, healthy func() bool) bool {
	return confirmFirewallInput(auto, healthy, os.Stdin, 90*time.Second)
}

func confirmFirewallInput(auto bool, healthy func() bool, input io.Reader, timeout time.Duration) bool {
	if !healthy() {
		return false
	}
	if auto {
		return true
	}
	fmt.Println("Firewall rollback is armed. Verify a NEW SSH login and portal access from another terminal; type 'confirm' within 90 seconds to keep these rules:")
	answer := make(chan string, 1)
	go func() {
		s := bufio.NewScanner(input)
		if s.Scan() {
			answer <- strings.TrimSpace(s.Text())
		} else {
			answer <- ""
		}
	}()
	select {
	case s := <-answer:
		return s == "confirm"
	case <-time.After(timeout):
		return false
	}
}

func printHardeningStatus() {
	status := "not applied (or last attempt incomplete)"
	if state.IsDone("harden") {
		status = "applied; SSH password auth retained (no login key, or PLATFORM_SSH_HARDEN=false)"
		if state.IsDone("harden-ssh") {
			status = "applied; SSH key-only"
		}
	}
	fmt.Println("  Host hardening: " + status)
	if _, err := os.Stat("/var/lib/platform/harden/pending"); err == nil {
		fmt.Println("  Firewall confirmation/rollback pending")
	}
	if _, err := os.Stat("/var/run/reboot-required"); err == nil {
		fmt.Println("  Security updates: reboot required (automatic reboot disabled)")
	}
}
