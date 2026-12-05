package versions

import (
	"fmt"
	"os"
	"regexp"
	"strings"
	"testing"
)

func TestAllChartsPinned(t *testing.T) {
	for _, c := range All() {
		if c.Version == "" || strings.Contains(c.Version, "latest") {
			t.Errorf("%s: version must be pinned, got %q", c.Name, c.Version)
		}
		if c.IsOCI() && !strings.HasPrefix(c.Chart, "oci://") {
			t.Errorf("%s: OCI chart must use an oci:// ref", c.Name)
		}
		if !c.IsOCI() && c.Repo == "" {
			t.Errorf("%s: classic chart needs a repo alias", c.Name)
		}
	}
}

func TestRefFallsBackToRemote(t *testing.T) {
	c := Get("postgresql")
	if got := c.Ref(); !strings.Contains(got, "--version 18.12.18") || !strings.HasPrefix(got, "oci://") {
		t.Fatalf("unexpected ref %q", got)
	}
	if got := Get("ingress-nginx").Ref(); got != "ingress-nginx --repo https://kubernetes.github.io/ingress-nginx --version 4.15.1" {
		t.Fatalf("unexpected ref %q", got)
	}
}

func TestReposExcludeOCI(t *testing.T) {
	r := Repos()
	if _, ok := r[""]; ok {
		t.Fatal("OCI charts must not produce a repo entry")
	}
	if r["argo"] == "" || r["jetstack"] == "" {
		t.Fatalf("missing expected repos: %v", r)
	}
}

func TestEveryChartHasAMirrorReference(t *testing.T) {
	for _, c := range All() {
		want := ChartMirror + "/" + c.BaseName() + " --version " + c.Version
		if got := c.MirrorPullArgs(); got != want || strings.Contains(c.BaseName(), "/") {
			t.Errorf("%s: mirror ref %q, want %q", c.Name, got, want)
		}
	}
	if Get("postgresql").BaseName() != "postgresql" || Get("argo-cd").BaseName() != "argo-cd" {
		t.Fatal("BaseName must strip OCI registry paths")
	}
	if MirrorTag("v1.37.2+k3s1") != "v1.37.2-k3s1" {
		t.Fatal("MirrorTag must replace '+' (not valid in OCI tags)")
	}
}

func TestSplitChartRef(t *testing.T) {
	cases := []struct{ in, name, version string }{
		{"loki-stack-2.10.3", "loki-stack", "2.10.3"},
		{"loki-6.30.1", "loki", "6.30.1"},
		{"cert-manager-v1.21.3", "cert-manager", "v1.21.3"},
		{"prometheus-blackbox-exporter-11.21.1", "prometheus-blackbox-exporter", "11.21.1"},
		{"argocd-image-updater-1.4.2", "argocd-image-updater", "1.4.2"},
		{"foo-1.0.0-rc-1", "foo", "1.0.0-rc-1"},
		{"bar-2.0.0+build.5", "bar", "2.0.0+build.5"},
	}
	for _, c := range cases {
		n, v, ok := SplitChartRef(c.in)
		if !ok || n != c.name || v != c.version {
			t.Errorf("SplitChartRef(%q) = %q %q %v; want %q %q", c.in, n, v, ok, c.name, c.version)
		}
	}
	for _, bad := range []string{"", "loki", "loki-stack", "-1.2.3", "loki-1.2"} {
		if _, _, ok := SplitChartRef(bad); ok {
			t.Errorf("SplitChartRef(%q) should fail", bad)
		}
	}
}

func TestStaticImages(t *testing.T) {
	imgs := StaticImages()
	if len(imgs) != 5 || imgs[0] != KubeVIPImage || imgs[1] != CNPGPostgresImage || imgs[2] != BarmanCloudPluginImage || imgs[3] != BarmanCloudSidecarImage || imgs[4] != HostToolsImage {
		t.Fatalf("StaticImages = %v", imgs)
	}
	if !strings.HasPrefix(KubeVIPImage, "ghcr.io/kube-vip/kube-vip:v") {
		t.Fatal(KubeVIPImage)
	}
}

// The "loki" pin must never match a loki-stack release (prefix "loki-").
func TestSplitChartRefNeverConfusesLokiStack(t *testing.T) {
	n, _, _ := SplitChartRef("loki-stack-2.10.3")
	if n == Get("loki").BaseName() {
		t.Fatal("loki-stack release parsed as the loki chart")
	}
	if n != Get("loki-stack").BaseName() {
		t.Fatalf("got %q", n)
	}
}

func TestCNPGInTreeBarmanVersionGate(t *testing.T) {
	var major, minor, patch int
	if _, err := fmt.Sscanf(Get("cloudnative-pg").Version, "%d.%d.%d", &major, &minor, &patch); err != nil {
		t.Fatal(err)
	}
	if major > 0 || minor >= 30 {
		t.Fatal("CNPG chart >= 0.30.0 uses operator >= 1.31, which removes in-tree barmanObjectStore; migrate to the Barman Cloud plugin first")
	}
}

func TestLicenseClientPin(t *testing.T) {
	hex64 := regexp.MustCompile(`^[a-f0-9]{64}$`)
	for _, arch := range []string{"amd64", "arm64"} {
		sum := LicenseClientSHA256[arch]
		if LicenseClientPinned() != (sum != "") {
			t.Fatalf("%s: version %q and checksum %q must be set together", arch, LicenseClientVersion, sum)
		}
		if sum != "" && !hex64.MatchString(sum) {
			t.Fatalf("%s: invalid checksum %q", arch, sum)
		}
	}
	if LicenseClientPinned() && !regexp.MustCompile(`^v[0-9]+\.[0-9]+\.[0-9]+$`).MatchString(LicenseClientVersion) {
		t.Fatalf("invalid version %q", LicenseClientVersion)
	}
	if !strings.HasPrefix(LicenseClientBaseURL, "https://") {
		t.Fatal("base URL must be https")
	}
}

// TestAPIKubectlMatchesK3sMinor keeps the kubectl baked into the API image
// (agent/MCP platform_run_command) on the same minor as the pinned k3s.
func TestAPIKubectlMatchesK3sMinor(t *testing.T) {
	data, err := os.ReadFile("../../../platform/api/Dockerfile")
	if err != nil {
		t.Skipf("API Dockerfile not available: %v", err)
	}
	m := regexp.MustCompile(`(?m)^ARG KUBECTL_VERSION=(v\d+\.\d+)\.\d+\s*$`).FindStringSubmatch(string(data))
	if m == nil {
		t.Fatal("platform/api/Dockerfile must pin ARG KUBECTL_VERSION=vX.Y.Z")
	}
	if !strings.HasPrefix(K3sVersion, m[1]+".") {
		t.Fatalf("API kubectl %s does not match k3s %s minor", m[1], K3sVersion)
	}
	// kubectl is built from source with sum.golang.org-verified modules; the
	// Go dependency pins must stay exact versions.
	for _, arg := range []string{"GO_X_NET_VERSION", "GO_X_TEXT_VERSION"} {
		if !regexp.MustCompile(`(?m)^ARG ` + arg + `=v\d+\.\d+\.\d+\s*$`).Match(data) {
			t.Errorf("platform/api/Dockerfile must pin ARG %s=vX.Y.Z", arg)
		}
	}
}
