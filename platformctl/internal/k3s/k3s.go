package k3s

import (
	"encoding/json"
	"fmt"
	"os"
	"path/filepath"
	"runtime"
	"strings"

	"github.com/fatih/color"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/ocifetch"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/shell"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/stack"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/state"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/versions"
)

func IsInstalled() bool {
	return shell.Exists("k3s")
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// RegistriesPath is read by k3s' containerd at start-up. Credentials here are
// what `k3s crictl pull` and kubelet use — `docker login` never applied to k3s.
const RegistriesPath = "/etc/rancher/k3s/registries.yaml"

// RegistriesYAML renders registries.yaml for an authenticated GHCR pull.
// Returns "" when no token is configured.
func RegistriesYAML(githubToken string) string {
	return renderRegistries(githubToken, BuildRegistrySettings{}, nil)
}

func renderRegistries(githubToken string, build BuildRegistrySettings, auth *ImageRegistryAuth) string {
	var configs strings.Builder
	if githubToken != "" {
		fmt.Fprintf(&configs, "  \"ghcr.io\":\n    auth:\n      username: oauth2\n      password: %q\n", githubToken)
	}
	if auth != nil {
		fmt.Fprintf(&configs, "  %q:\n    auth:\n      username: %q\n      password: %q\n", auth.Registry, auth.Username, auth.Password)
	}
	out := ""
	if configs.Len() > 0 {
		out = "configs:\n" + configs.String()
	}
	if build.Host != "" && build.Endpoint != "" {
		out += fmt.Sprintf("mirrors:\n  %q:\n    endpoint: [%q]\n", build.Host, build.Endpoint)
	}
	return out
}

// registriesPath is a variable for tests.
var registriesPath = RegistriesPath

// WriteRegistries writes registries.yaml before k3s starts. It reports whether
// the file changed; a running k3s must be restarted to pick up a change.
func WriteRegistries(githubToken string) (bool, error) {
	var settings BuildRegistrySettings
	if data, err := os.ReadFile(buildRegistrySettingsPath); err == nil {
		if err := json.Unmarshal(data, &settings); err != nil {
			return false, err
		}
	}
	content := renderRegistries(githubToken, settings, readImageRegistryAuth())
	if content == "" {
		return false, nil
	}
	if cur, err := os.ReadFile(registriesPath); err == nil && string(cur) == content {
		return false, nil
	}
	if err := os.MkdirAll(filepath.Dir(registriesPath), 0755); err != nil {
		return false, err
	}
	if err := os.WriteFile(registriesPath, []byte(content), 0600); err != nil {
		return false, err
	}
	return true, nil
}

func Install(domain, githubToken string) error {
	return InstallWith(domain, githubToken, ServerOptions{})
}

func InstallWith(domain, githubToken string, o ServerOptions) error {
	if o.HA {
		if err := o.Validate(); err != nil {
			return err
		}
		if _, err := EnsureServerTokens(); err != nil {
			return err
		}
	}
	color.Cyan("\n  ■ Installing K3s %s...", versions.K3sVersion)
	if err := TuneHost(); err != nil {
		color.Yellow("  ⚠ kernel limits not applied: %v", err)
	}
	if err := EnableImageImportCache(); err != nil {
		color.Yellow("  ⚠ k3s image import cache not enabled (every k3s restart re-imports the images): %v", err)
	}

	changed, err := WriteRegistries(githubToken)
	if err != nil {
		color.Yellow("  ⚠ could not write %s: %v", RegistriesPath, err)
	}
	if changed && IsInstalled() {
		color.Cyan("  ■ Registry credentials changed — restarting k3s...")
		_ = shell.RunBash("systemctl restart k3s")
	}

	// k3s reads /etc/rancher/k3s/config.yaml on every start, so these settings
	// apply to fresh installs and are reconciled on existing ones.
	resolv := HostResolvConfChoice()
	color.Cyan("  · pod DNS upstream: %s (%s)", resolv.Path, resolv.Reason)
	cfgChanged, err := WriteConfig(RenderServerConfig(o), resolv.Servers)
	if err != nil {
		return fmt.Errorf("write k3s config: %w", err)
	}
	if cfgChanged && IsInstalled() {
		color.Cyan("  ■ k3s configuration changed — restarting k3s...")
		if err := shell.RunBash("systemctl restart k3s"); err != nil {
			return fmt.Errorf("restart k3s: %w", err)
		}
		if err := WaitReady(); err != nil {
			return err
		}
		// CoreDNS copies the resolver file when its pod starts: restart it so
		// a changed resolv-conf reaches the running cluster DNS.
		restartCoreDNS()
	}

	if state.IsDone("k3s") && IsInstalled() {
		color.Green("  ✓ K3s already installed")
		if err := PatchCoreDNS(domain); err != nil {
			return err
		}
		return CheckClusterDNS(o.Offline)
	}

	if !IsInstalled() {
		// Traefik is disabled and DNS configured via config.yaml (see WriteServerConfig).
		if err := installServerK3s(o.Offline); err != nil {
			return err
		}
	} else {
		color.Green("  ✓ K3s already installed")
	}

	if err := WaitReady(); err != nil {
		return err
	}

	if err := setupKubeconfig(); err != nil {
		return err
	}

	if err := PatchCoreDNS(domain); err != nil {
		return err
	}
	if err := CheckClusterDNS(o.Offline); err != nil {
		return err
	}

	return state.MarkDone("k3s")
}

// stackPaths is where the platform stack staged k3s (see internal/stack).
var stackPaths = stack.DefaultPaths

// installFromStack installs the k3s binary and install script staged by the
// platform stack: no download at all. Swapped in tests.
var installFromStack = func(exec string) error {
	if err := shell.RunBash(fmt.Sprintf("install -m 0755 %s /usr/local/bin/k3s", shellQuote(stackPaths.K3sBinary()))); err != nil {
		return err
	}
	return shell.RunBash(installExec(exec) + fmt.Sprintf("INSTALL_K3S_SKIP_DOWNLOAD=true INSTALL_K3S_VERSION=%s sh %s",
		shellQuote(versions.K3sVersion), shellQuote(stackPaths.K3sScript())))
}

// installServerK3s installs k3s on the first server. `provision --bundle`
// (offline) uses only the bundle's staged binary and installer; otherwise the
// staged platform stack is preferred, with the download as fallback.
func installServerK3s(offline bool) error {
	if offline {
		return installStagedOnly("", "provision")
	}
	return installK3s("")
}

// installUpstream and installFromMirror are swapped in tests.
var (
	installUpstream = func(exec string) error {
		return shell.RunBash(fmt.Sprintf(`curl -sfL https://get.k3s.io | %sINSTALL_K3S_VERSION=%s sh -`,
			installExec(exec), shellQuote(versions.K3sVersion)))
	}
	installFromMirror = installK3sFromMirror
)

// installK3s installs k3s with the official script. The script downloads the
// binary from GitHub Releases; when that (or get.k3s.io) fails, install the
// same version from the GHCR mirror (versions.K3sMirror) instead.
func installK3s(exec string) error {
	if stackPaths.Staged() {
		err := installFromStack(exec)
		if err == nil {
			return nil
		}
		color.Yellow("  ⚠ k3s from the platform stack failed (%v); downloading it instead", err)
	}
	upstream := installUpstream(exec)
	if upstream == nil {
		return nil
	}
	color.Yellow("  ⚠ k3s download failed (%v); installing %s from the GHCR mirror", upstream, versions.K3sVersion)
	if err := installFromMirror(exec); err != nil {
		return fmt.Errorf("k3s install failed: %v; mirror: %w", upstream, err)
	}
	return nil
}

// k3sMirrorFile is the binary's file name in the mirror (the k3s release asset name).
func k3sMirrorFile(goarch string) string {
	if goarch == "arm64" {
		return "k3s-arm64"
	}
	return "k3s"
}

func installK3sFromMirror(exec string) error {
	host, repo, _ := strings.Cut(versions.K3sMirror, "/")
	tag := versions.MirrorTag(versions.K3sVersion)
	client := ocifetch.New(host)
	tmp, err := os.MkdirTemp("", "platformctl-k3s-")
	if err != nil {
		return err
	}
	defer os.RemoveAll(tmp)
	script := filepath.Join(tmp, "install.sh")
	if err := client.Fetch(repo, tag, "install.sh", script, 0o700); err != nil {
		return err
	}
	if err := client.Fetch(repo, tag, k3sMirrorFile(runtime.GOARCH), "/usr/local/bin/k3s", 0o755); err != nil {
		return err
	}
	// The binary is digest-verified; the script only sets up the service.
	return shell.RunBash(installExec(exec) + fmt.Sprintf("INSTALL_K3S_SKIP_DOWNLOAD=true INSTALL_K3S_VERSION=%s sh %s",
		shellQuote(versions.K3sVersion), shellQuote(script)))
}

func WaitReady() error {
	color.Cyan("  ■ Waiting for K3s to be ready...")
	return shell.RunBash(waitReadyScript)
}

// waitReadyScript waits for the API (2 minutes), then for a Ready node. k3s
// imports every staged image tarball (platform stack or offline bundle,
// several GiB) before it starts the kubelet, so on a first server the node
// list stays empty, or shows the node NotReady, for minutes while `kubectl get
// node` already succeeds; later steps then timed out on unschedulable pods.
const waitReadyScript = `
		for i in $(seq 1 60); do
		  k3s kubectl get node >/dev/null 2>&1 && break
		  if [ "$i" -eq 60 ]; then echo "k3s did not become ready in time" >&2; exit 1; fi
		  sleep "${K3S_WAIT_INTERVAL:-2}"
		done
		for i in $(seq 1 900); do
		  k3s kubectl get node --no-headers 2>/dev/null | awk '$2 ~ /^Ready/ {ok=1} END {exit !ok}' && exit 0
		  [ "$i" -eq 15 ] && echo "  · no node is Ready yet: k3s imports the staged images before it starts the kubelet"
		  sleep "${K3S_WAIT_INTERVAL:-2}"
		done
		echo "no node became Ready within 30 minutes (check: journalctl -u k3s)" >&2
		exit 1
	`

func setupKubeconfig() error {
	color.Cyan("  ■ Setting up kubeconfig...")

	_ = shell.MkdirAll("/root/.kube")
	_ = shell.RunBash("cp /etc/rancher/k3s/k3s.yaml /root/.kube/config && chmod 600 /root/.kube/config")
	_ = shell.AppendFile("/root/.bashrc", "\nexport KUBECONFIG=\"${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}\"\n")
	_ = shell.RunBash(`
		if [[ -n "${SUDO_USER:-}" && "${SUDO_USER}" != "root" ]]; then
		  mkdir -p "/home/${SUDO_USER}/.kube"
		  cp /etc/rancher/k3s/k3s.yaml "/home/${SUDO_USER}/.kube/config"
		  chown "${SUDO_USER}:${SUDO_USER}" "/home/${SUDO_USER}/.kube/config"
		  chmod 600 "/home/${SUDO_USER}/.kube/config"
		fi
	`)

	color.Green("  ✓ K3s ready")
	return nil
}

const (
	// ServerConfigPath is k3s' own config file, read on every start.
	ServerConfigPath = "/etc/rancher/k3s/config.yaml"
	// ResolvConfPath is the resolver file platformctl writes when the host has
	// none that pods can reach (see ChooseResolvConf). CoreDNS (dnsPolicy:
	// Default) forwards external names to the servers of the chosen file.
	ResolvConfPath = "/etc/rancher/k3s/resolv.conf"
)

// ServerConfigYAML renders /etc/rancher/k3s/config.yaml.
//
// secrets-encryption encrypts Secrets at rest in the datastore: the API's
// configuration, credentials and OIDC signing key live in Secrets (#20).
// On an existing cluster k3s creates the key on the next restart; Secrets
// are encrypted as they are next written (platformctl rewrites its own on
// every provision/update; `k3s secrets-encrypt reencrypt` covers the rest).
func ServerConfigYAML() string {
	return "# Managed by platformctl\ndisable:\n  - traefik\nresolv-conf: " + hostResolv().Path + "\nsecrets-encryption: true\n" + KubeletArgsYAML
}

// PodMaxPIDs caps the processes of each pod (kubelet podPidsLimit), so one
// workload or build cannot exhaust the node's PID space.
const PodMaxPIDs = 4096

// KubeletArgsYAML is part of every node's config: servers and agents alike.
var KubeletArgsYAML = fmt.Sprintf("kubelet-arg:\n  - %q\n", fmt.Sprintf("pod-max-pids=%d", PodMaxPIDs))

// ResolvConf renders the upstream resolver file.
func ResolvConf(servers []string) string {
	var b strings.Builder
	b.WriteString("# Managed by platformctl (PLATFORM_UPSTREAM_DNS, default " + strings.Join(DefaultUpstreamDNS, ",") + ")\n")
	for _, s := range servers {
		b.WriteString("nameserver " + s + "\n")
	}
	return b.String()
}

// Config locations; variables so tests never write to /etc.
var (
	configDir        = "/etc/rancher/k3s"
	serverConfigPath = ServerConfigPath
	resolvConfPath   = ResolvConfPath
)

// WriteServerConfig writes the single-node k3s config and resolver files.
func WriteServerConfig(servers []string) (bool, error) {
	return WriteConfig(ServerConfigYAML(), servers)
}

// WriteConfig writes config.yaml (mode 0600: it may hold etcd S3 credentials)
// and, when servers is not empty, the managed resolver file. It reports
// whether any content changed (a running k3s must then be restarted); a
// permissions repair alone does not.
func WriteConfig(content string, servers []string) (bool, error) {
	if err := os.MkdirAll(configDir, 0755); err != nil {
		return false, err
	}
	changed := false
	files := []struct {
		path, content string
		mode          os.FileMode
	}{{serverConfigPath, content, 0600}}
	if len(servers) > 0 {
		files = append(files, struct {
			path, content string
			mode          os.FileMode
		}{resolvConfPath, ResolvConf(servers), 0644})
	}
	for _, file := range files {
		cur, err := os.ReadFile(file.path)
		if err != nil || string(cur) != file.content {
			// Restrict an existing config before it receives S3 credentials.
			if file.path == serverConfigPath {
				if err := os.Chmod(file.path, file.mode); err != nil && !os.IsNotExist(err) {
					return false, err
				}
			}
			if err := os.WriteFile(file.path, []byte(file.content), file.mode); err != nil {
				return false, err
			}
			changed = true
		}
		if err := os.Chmod(file.path, file.mode); err != nil {
			return false, err
		}
	}
	return changed, nil
}

// CoreDNSOverride renders the rewrite rules that send the platform domain and
// its subdomains to the ingress controller, so in-cluster clients reach
// https://DOMAIN without hairpinning through the public IP.
func CoreDNSOverride(domain string) string {
	escaped := strings.ReplaceAll(domain, ".", `\.`)
	return fmt.Sprintf("rewrite name regex (.*)\\.%s ingress-nginx-controller.ingress-nginx.svc.cluster.local\n"+
		"rewrite name %s ingress-nginx-controller.ingress-nginx.svc.cluster.local\n", escaped, domain)
}

// PatchCoreDNS installs the domain rewrite through k3s' supported extension
// point, the kube-system/coredns-custom ConfigMap (imported via
// "import /etc/coredns/custom/*.override"). The k3s-managed coredns ConfigMap
// is never edited: k3s reverts manual edits, and editing it raced the addon
// controller on fresh installs ("the object has been modified").
func PatchCoreDNS(domain string) error {
	if domain == "" {
		domain = "platform.local"
	}
	color.Cyan("  ■ Configuring CoreDNS domain rewrite (coredns-custom)...")
	override := CoreDNSOverride(domain)
	bash := fmt.Sprintf(`
		set -euo pipefail
		export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
		for i in $(seq 1 60); do
		  kubectl -n kube-system get deploy coredns >/dev/null 2>&1 && break
		  sleep 2
		done
		cur="$(kubectl -n kube-system get configmap coredns-custom -o jsonpath='{.data.platform\.override}' 2>/dev/null || true)"
		want=%s
		if [[ "$cur" == "${want%%$'\n'}" || "$cur" == "$want" ]]; then
		  echo "CoreDNS rewrite already configured"
		  exit 0
		fi
		for i in 1 2 3 4 5; do
		  kubectl -n kube-system create configmap coredns-custom \
		    --from-literal=platform.override="$want" \
		    --dry-run=client -o yaml | kubectl apply -f - && break
		  [[ $i == 5 ]] && exit 1
		  sleep 3
		done
		kubectl -n kube-system rollout restart deploy/coredns
		kubectl -n kube-system rollout status deploy/coredns --timeout=120s
	`, shellQuote(override))

	if err := shell.RunBash(bash); err != nil {
		return fmt.Errorf("coredns rewrite failed: %w", err)
	}
	color.Green("  ✓ CoreDNS configured")
	return nil
}

func GetKubeConfig() string {
	return "/etc/rancher/k3s/k3s.yaml"
}
