package k3s

import (
	"fmt"
	"os"
	"strings"
	"time"

	"github.com/fatih/color"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/shell"
)

const (
	// DNSCheckClusterName must resolve through CoreDNS's kubernetes plugin.
	DNSCheckClusterName = "kubernetes.default.svc.cluster.local"
	// DefaultDNSCheckExternalName must resolve through the upstream servers:
	// every online install pulls images from it.
	DefaultDNSCheckExternalName = "ghcr.io"
	// DNSTroubleshootingDoc explains the failures CheckClusterDNS reports.
	DNSTroubleshootingDoc = "docs/troubleshooting/pod-dns.md"
)

// restartCoreDNS restarts CoreDNS so its pods read the current resolver
// file. Best effort: a failure only delays the change to the next restart.
func restartCoreDNS() {
	err := shell.RunBash(`export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
kubectl -n kube-system rollout restart deploy/coredns >/dev/null &&
kubectl -n kube-system rollout status deploy/coredns --timeout=120s`)
	if err != nil {
		color.Yellow("  ⚠ could not restart CoreDNS (%v); run: sudo k3s kubectl -n kube-system rollout restart deploy/coredns", err)
	}
}

// dnsCheckExternalName is the external name the check resolves: "" skips it
// (offline installs, or PLATFORM_DNS_CHECK_NAME=none).
func dnsCheckExternalName(offline bool) string {
	if offline {
		return ""
	}
	v := strings.TrimSpace(os.Getenv("PLATFORM_DNS_CHECK_NAME"))
	switch strings.ToLower(v) {
	case "":
		return DefaultDNSCheckExternalName
	case "none", "off", "false":
		return ""
	}
	return v
}

// dnsCheckPodScript runs inside the check pod (busybox nslookup).
func dnsCheckPodScript(external string) string {
	s := "fail=0\n" +
		"if nslookup -type=a " + DNSCheckClusterName + ". >/dev/null 2>&1; then echo 'dns-check cluster ok'; else echo 'dns-check cluster FAIL'; fail=1; fi\n"
	if external != "" {
		s += "if nslookup -type=a " + shellQuote(external+".") + " >/dev/null 2>&1; then echo 'dns-check external ok'; else echo 'dns-check external FAIL'; fail=1; fi\n"
	}
	return s + "exit $fail\n"
}

// dnsCheckScript starts a pod with the busybox image k3s ships for its
// local-path helper (already on the node, also offline), waits for it and
// prints its log. "dns-check image missing" means the check could not run.
func dnsCheckScript(external string) string {
	return fmt.Sprintf(`set -uo pipefail
export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
ns=kube-system pod=platformctl-dns-check
img="$(kubectl -n kube-system get configmap local-path-config -o jsonpath='{.data.helperPod\.yaml}' 2>/dev/null | awk '$1 == "image:" {gsub(/["\047]/, "", $2); print $2; exit}')"
if [ -z "$img" ]; then echo "dns-check image missing"; exit 0; fi
kubectl -n "$ns" delete pod "$pod" --ignore-not-found --wait=true >/dev/null 2>&1
kubectl -n "$ns" run "$pod" --image="$img" --image-pull-policy=IfNotPresent --restart=Never \
  --labels=app.kubernetes.io/managed-by=platformctl --command -- sh -c %s >/dev/null || { echo "dns-check pod not created"; exit 0; }
phase=""
for _ in $(seq 1 60); do
  phase="$(kubectl -n "$ns" get pod "$pod" -o jsonpath='{.status.phase}' 2>/dev/null)"
  case "$phase" in Succeeded|Failed) break ;; esac
  sleep 2
done
echo "dns-check phase $phase"
kubectl -n "$ns" logs "$pod" 2>/dev/null
kubectl -n "$ns" delete pod "$pod" --ignore-not-found --wait=false >/dev/null 2>&1
exit 0
`, shellQuote(dnsCheckPodScript(external)))
}

// DNSCheckResult is the parsed output of the DNS check pod.
type DNSCheckResult struct {
	Ran             bool // the pod ran to completion
	ClusterOK       bool
	ExternalOK      bool
	ExternalChecked bool
	Detail          string // why the check could not run
}

// ParseDNSCheck reads dnsCheckScript's output.
func ParseDNSCheck(out string, external string) DNSCheckResult {
	r := DNSCheckResult{ExternalChecked: external != ""}
	phase := ""
	for _, line := range strings.Split(out, "\n") {
		line = strings.TrimSpace(line)
		switch {
		case line == "dns-check image missing":
			r.Detail = "k3s' local-path helper image is not configured (kube-system/local-path-config)"
		case line == "dns-check pod not created":
			r.Detail = "the check pod could not be created"
		case strings.HasPrefix(line, "dns-check phase "):
			phase = strings.TrimPrefix(line, "dns-check phase ")
		case line == "dns-check cluster ok":
			r.ClusterOK = true
		case line == "dns-check external ok":
			r.ExternalOK = true
		}
	}
	if r.Detail == "" {
		if phase == "Succeeded" || phase == "Failed" {
			r.Ran = strings.Contains(out, "dns-check cluster ")
			if !r.Ran {
				r.Detail = "the check pod printed no result"
			}
		} else {
			if phase == "" {
				phase = "unknown"
			}
			r.Detail = "the check pod did not finish within 2 minutes (phase " + phase + ")"
		}
	}
	return r
}

// Err explains a failed lookup; nil when DNS works or the check did not run.
func (r DNSCheckResult) Err(external, resolvPath string) error {
	if !r.Ran {
		return nil
	}
	if !r.ClusterOK {
		return fmt.Errorf("pods cannot resolve %s: CoreDNS is not answering in-cluster names "+
			"(check: sudo k3s kubectl -n kube-system get pods -l k8s-app=kube-dns; "+
			"sudo k3s kubectl -n kube-system logs deploy/coredns); see %s", DNSCheckClusterName, DNSTroubleshootingDoc)
	}
	if r.ExternalChecked && !r.ExternalOK {
		return fmt.Errorf("pods cannot resolve %s: CoreDNS forwards external names to the servers in %s and they do not answer from pods. "+
			"Set PLATFORM_UPSTREAM_DNS to resolvers this network allows (for example PLATFORM_UPSTREAM_DNS=10.0.0.2 or 1.1.1.1,8.8.8.8) "+
			"in /etc/platform/.env and re-run provision; PLATFORM_DNS_CHECK=false skips this check. See %s", external, resolvPath, DNSTroubleshootingDoc)
	}
	return nil
}

// runDNSCheck and dnsCheckWait are swapped in tests.
var (
	runDNSCheck  = func(script string) (string, error) { return shell.OutputBash(script) }
	dnsCheckWait = 5 * time.Second
)

// CheckClusterDNS resolves an in-cluster name and an external name from a pod
// and fails with a clear message when either does not resolve. A check that
// cannot run (no helper image, the pod never finished) only warns.
// PLATFORM_DNS_CHECK=false skips it.
func CheckClusterDNS(offline bool) error {
	if v := strings.ToLower(strings.TrimSpace(os.Getenv("PLATFORM_DNS_CHECK"))); v == "false" || v == "0" || v == "no" || v == "off" {
		return nil
	}
	external := dnsCheckExternalName(offline)
	target := DNSCheckClusterName
	if external != "" {
		target += " and " + external
	}
	color.Cyan("  ■ Checking pod DNS (%s)...", target)
	resolvPath := HostResolvConfChoice().Path
	var last DNSCheckResult
	// CoreDNS may have just restarted: retry a lookup failure twice.
	for attempt := 1; attempt <= 3; attempt++ {
		out, err := runDNSCheck(dnsCheckScript(external))
		if err != nil {
			color.Yellow("  ⚠ pod DNS check could not run (%v); verify with: sudo k3s kubectl run dns-test --rm -it --restart=Never --image=busybox -- nslookup %s", err, DefaultDNSCheckExternalName)
			return nil
		}
		last = ParseDNSCheck(out, external)
		if !last.Ran {
			color.Yellow("  ⚠ pod DNS check skipped: %s", last.Detail)
			return nil
		}
		if last.Err(external, resolvPath) == nil {
			warnNodeHosts()
			color.Green("  ✓ Pod DNS resolves %s", target)
			return nil
		}
		if attempt < 3 {
			time.Sleep(dnsCheckWait)
		}
	}
	return last.Err(external, resolvPath)
}

// warnNodeHosts warns when k3s' NodeHosts entry (node names in CoreDNS) is
// missing, which happens after the k3s-managed coredns ConfigMap was edited
// by hand: k3s re-creates it on its next restart.
func warnNodeHosts() {
	out, err := shell.OutputBash(`export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
kubectl -n kube-system get configmap coredns -o jsonpath='{.data.NodeHosts}{"\n---\n"}{.data.Corefile}'`)
	if err != nil {
		return
	}
	if msg := NodeHostsProblem(out); msg != "" {
		color.Yellow("  ⚠ %s", msg)
	}
}

// NodeHostsProblem checks the coredns ConfigMap output of warnNodeHosts
// (NodeHosts, "---", Corefile) and describes what is missing.
func NodeHostsProblem(out string) string {
	hosts, corefile, _ := strings.Cut(out, "\n---\n")
	fix := " (do not edit the k3s-managed coredns ConfigMap; put changes in kube-system/coredns-custom and run: sudo systemctl restart k3s)"
	switch {
	case strings.TrimSpace(hosts) == "":
		return "CoreDNS has no NodeHosts entries: node names do not resolve in the cluster" + fix
	case !strings.Contains(corefile, "/etc/coredns/NodeHosts"):
		return "the CoreDNS Corefile does not read NodeHosts: node names do not resolve in the cluster" + fix
	case !strings.Contains(corefile, "/etc/coredns/custom/"):
		return "the CoreDNS Corefile does not import coredns-custom: the platform domain rewrite is ignored" + fix
	}
	return ""
}
