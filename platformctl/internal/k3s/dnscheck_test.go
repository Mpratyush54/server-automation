package k3s

import (
	"os/exec"
	"runtime"
	"strings"
	"testing"
)

func TestDNSCheckExternalName(t *testing.T) {
	for _, tc := range []struct {
		env     string
		offline bool
		want    string
	}{
		{"", false, DefaultDNSCheckExternalName},
		{"", true, ""},
		{"example.org", false, "example.org"},
		{"example.org", true, ""},
		{"none", false, ""},
		{"OFF", false, ""},
	} {
		t.Setenv("PLATFORM_DNS_CHECK_NAME", tc.env)
		if got := dnsCheckExternalName(tc.offline); got != tc.want {
			t.Errorf("env %q offline %v: got %q want %q", tc.env, tc.offline, got, tc.want)
		}
	}
}

func TestDNSCheckPodScript(t *testing.T) {
	s := dnsCheckPodScript("ghcr.io")
	for _, want := range []string{"nslookup -type=a kubernetes.default.svc.cluster.local.", "'ghcr.io.'", "exit $fail"} {
		if !strings.Contains(s, want) {
			t.Errorf("missing %q in:\n%s", want, s)
		}
	}
	if strings.Contains(dnsCheckPodScript(""), "external") {
		t.Error("external lookup without a name")
	}
}

func TestParseDNSCheck(t *testing.T) {
	for _, tc := range []struct {
		name     string
		out      string
		external string
		ran      bool
		errHas   string
	}{
		{"all ok", "dns-check phase Succeeded\ndns-check cluster ok\ndns-check external ok\n", "ghcr.io", true, ""},
		{"offline: cluster only", "dns-check phase Succeeded\ndns-check cluster ok\n", "", true, ""},
		{"external fails", "dns-check phase Failed\ndns-check cluster ok\ndns-check external FAIL\n", "ghcr.io", true, "PLATFORM_UPSTREAM_DNS"},
		{"cluster fails", "dns-check phase Failed\ndns-check cluster FAIL\ndns-check external FAIL\n", "ghcr.io", true, "CoreDNS is not answering"},
		{"no image", "dns-check image missing\n", "ghcr.io", false, ""},
		{"pod not created", "dns-check pod not created\n", "ghcr.io", false, ""},
		{"pending pod", "dns-check phase Pending\n", "ghcr.io", false, ""},
		{"no output", "", "ghcr.io", false, ""},
		{"finished without result", "dns-check phase Failed\n", "ghcr.io", false, ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			r := ParseDNSCheck(tc.out, tc.external)
			if r.Ran != tc.ran {
				t.Fatalf("Ran = %v (%+v)", r.Ran, r)
			}
			if !r.Ran && r.Detail == "" {
				t.Fatal("a check that did not run needs a reason")
			}
			err := r.Err(tc.external, SystemdResolvedConf)
			if tc.errHas == "" {
				if err != nil {
					t.Fatalf("unexpected error: %v", err)
				}
				return
			}
			if err == nil || !strings.Contains(err.Error(), tc.errHas) || !strings.Contains(err.Error(), DNSTroubleshootingDoc) {
				t.Fatalf("error %v, want %q", err, tc.errHas)
			}
		})
	}
}

func TestCheckClusterDNS(t *testing.T) {
	oldRun, oldWait := runDNSCheck, dnsCheckWait
	t.Cleanup(func() { runDNSCheck, dnsCheckWait = oldRun, oldWait })
	dnsCheckWait = 0
	t.Setenv("PLATFORM_DNS_CHECK_NAME", "")
	t.Setenv("PLATFORM_DNS_CHECK", "")

	calls := 0
	runDNSCheck = func(string) (string, error) {
		calls++
		return "dns-check phase Failed\ndns-check cluster ok\ndns-check external FAIL\n", nil
	}
	err := CheckClusterDNS(false)
	if err == nil || !strings.Contains(err.Error(), "ghcr.io") || calls != 3 {
		t.Fatalf("err=%v calls=%d", err, calls)
	}

	// A check that cannot run only warns.
	calls = 0
	runDNSCheck = func(string) (string, error) { calls++; return "dns-check image missing\n", nil }
	if err := CheckClusterDNS(false); err != nil || calls != 1 {
		t.Fatalf("err=%v calls=%d", err, calls)
	}

	t.Setenv("PLATFORM_DNS_CHECK", "false")
	calls = 0
	if err := CheckClusterDNS(false); err != nil || calls != 0 {
		t.Fatalf("disabled check ran: err=%v calls=%d", err, calls)
	}
}

// k3s quotes the helper image in local-path-config; the check strips quotes.
func TestDNSCheckReadsQuotedHelperImage(t *testing.T) {
	script := dnsCheckScript("ghcr.io")
	start := strings.Index(script, "awk '")
	end := strings.Index(script[start:], "')\"") + start
	if start < 0 || end < start {
		t.Fatalf("no awk program in:\n%s", script)
	}
	prog := script[start+len("awk '") : end]
	if runtime.GOOS == "windows" {
		t.Skip("awk runs on Linux")
	}
	if _, err := exec.LookPath("awk"); err != nil {
		t.Skip("no awk")
	}
	helper := "apiVersion: v1\nkind: Pod\nspec:\n  containers:\n  - name: helper-pod\n    image: \"rancher/mirrored-library-busybox:1.36.1\"\n    imagePullPolicy: IfNotPresent\n"
	cmd := exec.Command("awk", prog)
	cmd.Stdin = strings.NewReader(helper)
	out, err := cmd.Output()
	if err != nil || strings.TrimSpace(string(out)) != "rancher/mirrored-library-busybox:1.36.1" {
		t.Fatalf("awk %q: %q %v", prog, out, err)
	}
}

func TestNodeHostsProblem(t *testing.T) {
	good := "10.0.0.1 node1\n---\n.:53 {\n hosts /etc/coredns/NodeHosts {\n }\n import /etc/coredns/custom/*.override\n}\n"
	if p := NodeHostsProblem(good); p != "" {
		t.Fatalf("healthy ConfigMap reported: %s", p)
	}
	for name, out := range map[string]string{
		"no NodeHosts":    "\n---\n.:53 { hosts /etc/coredns/NodeHosts\n import /etc/coredns/custom/*.override }",
		"hosts not read":  "10.0.0.1 node1\n---\n.:53 { import /etc/coredns/custom/*.override }",
		"custom not read": "10.0.0.1 node1\n---\n.:53 { hosts /etc/coredns/NodeHosts }",
	} {
		if NodeHostsProblem(out) == "" {
			t.Errorf("%s: no problem reported", name)
		}
	}
}
