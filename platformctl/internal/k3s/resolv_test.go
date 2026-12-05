package k3s

import (
	"os"
	"reflect"
	"strings"
	"testing"
)

// Tests render configs with the managed resolver file, whatever the test
// host's own DNS setup is.
func TestMain(m *testing.M) {
	hostResolv = func() ResolvChoice {
		return ResolvChoice{Path: ResolvConfPath, Servers: DefaultUpstreamDNS, Reason: "test"}
	}
	os.Exit(m.Run())
}

const (
	stubResolv     = "# This is /run/systemd/resolve/stub-resolv.conf\nnameserver 127.0.0.53\noptions edns0 trust-ad\nsearch ec2.internal\n"
	resolvedUpstr  = "# This is /run/systemd/resolve/resolv.conf\nnameserver 172.31.0.2\nsearch ec2.internal\n"
	hostPlain      = "nameserver 10.0.0.2\nnameserver 10.0.0.3 # secondary\n"
	hostLoopback   = "nameserver 127.0.0.1\n"
	hostMixed      = "nameserver 10.0.0.2\nnameserver ::1\n"
	hostLinkLocal  = "nameserver fe80::1%eth0\n"
	hostIPv6Public = "nameserver 2606:4700:4700::1111\n"
)

func TestChooseResolvConf(t *testing.T) {
	for _, tc := range []struct {
		name    string
		in      ResolvInputs
		path    string
		servers []string
	}{
		{"systemd-resolved active: its upstream file, not the stub",
			ResolvInputs{ResolvedActive: true, Resolved: resolvedUpstr, Host: stubResolv}, SystemdResolvedConf, nil},
		{"resolved active but no upstream servers: defaults",
			ResolvInputs{ResolvedActive: true, Resolved: "# no servers\n", Host: stubResolv}, ResolvConfPath, DefaultUpstreamDNS},
		{"resolved active, upstream file missing, usable host file",
			ResolvInputs{ResolvedActive: true, Host: hostPlain}, HostResolvConf, nil},
		{"resolved inactive: its stale file is ignored",
			ResolvInputs{Resolved: resolvedUpstr, Host: hostPlain}, HostResolvConf, nil},
		{"resolved upstream with loopback (local cache): host file",
			ResolvInputs{ResolvedActive: true, Resolved: hostLoopback, Host: hostPlain}, HostResolvConf, nil},
		{"plain host file", ResolvInputs{Host: hostPlain}, HostResolvConf, nil},
		{"public IPv6 server is fine", ResolvInputs{Host: hostIPv6Public}, HostResolvConf, nil},
		{"stub only, resolved inactive: defaults", ResolvInputs{Host: stubResolv}, ResolvConfPath, DefaultUpstreamDNS},
		{"loopback dnsmasq: defaults", ResolvInputs{Host: hostLoopback}, ResolvConfPath, DefaultUpstreamDNS},
		{"any loopback server disqualifies the file", ResolvInputs{Host: hostMixed}, ResolvConfPath, DefaultUpstreamDNS},
		{"IPv6 link-local needs a zone: defaults", ResolvInputs{Host: hostLinkLocal}, ResolvConfPath, DefaultUpstreamDNS},
		{"no resolver at all: defaults", ResolvInputs{}, ResolvConfPath, DefaultUpstreamDNS},
		{"PLATFORM_UPSTREAM_DNS wins over everything",
			ResolvInputs{Upstream: " 10.9.0.2, 10.9.0.3 ,", ResolvedActive: true, Resolved: resolvedUpstr, Host: hostPlain},
			ResolvConfPath, []string{"10.9.0.2", "10.9.0.3"}},
		{"blank PLATFORM_UPSTREAM_DNS is unset", ResolvInputs{Upstream: " , ", Host: hostPlain}, HostResolvConf, nil},
	} {
		t.Run(tc.name, func(t *testing.T) {
			got := ChooseResolvConf(tc.in)
			if got.Path != tc.path || !reflect.DeepEqual(got.Servers, tc.servers) || got.Reason == "" {
				t.Fatalf("got %+v, want path %s servers %v", got, tc.path, tc.servers)
			}
			if got.Managed() != (tc.path == ResolvConfPath) {
				t.Fatalf("Managed() = %v for %s", got.Managed(), got.Path)
			}
		})
	}
}

// The defaults must not be shared: a caller appending to Servers must not
// change DefaultUpstreamDNS.
func TestChooseResolvConfCopiesDefaults(t *testing.T) {
	got := ChooseResolvConf(ResolvInputs{})
	got.Servers[0] = "9.9.9.9"
	if DefaultUpstreamDNS[0] != "1.1.1.1" {
		t.Fatalf("defaults changed: %v", DefaultUpstreamDNS)
	}
}

func TestNameservers(t *testing.T) {
	got := Nameservers("; comment\r\nnameserver 10.0.0.2\r\n  nameserver\t10.0.0.3 ; x\n#nameserver 10.0.0.4\nnameserver\noptions ndots:5\n")
	if !reflect.DeepEqual(got, []string{"10.0.0.2", "10.0.0.3"}) {
		t.Fatalf("got %v", got)
	}
}

func TestConfigsUseChosenResolvConf(t *testing.T) {
	old := hostResolv
	t.Cleanup(func() { hostResolv = old })
	hostResolv = func() ResolvChoice { return ResolvChoice{Path: SystemdResolvedConf} }
	for name, cfg := range map[string]string{
		"server": ServerConfigYAML(),
		"agent":  RenderAgentConfig(AgentOptions{ServerURL: "https://node:6443", TokenFile: "/t"}),
	} {
		if !strings.Contains(cfg, "\nresolv-conf: "+SystemdResolvedConf+"\n") {
			t.Errorf("%s config does not use the chosen file:\n%s", name, cfg)
		}
	}
}

// A host resolver file in use: only config.yaml is written, the managed
// resolver file is left alone.
func TestWriteConfigWithoutManagedResolv(t *testing.T) {
	a, b, c := configDir, serverConfigPath, resolvConfPath
	t.Cleanup(func() { configDir, serverConfigPath, resolvConfPath = a, b, c })
	configDir = t.TempDir()
	serverConfigPath = configDir + "/config.yaml"
	resolvConfPath = configDir + "/resolv.conf"
	if changed, err := WriteConfig("cfg", nil); err != nil || !changed {
		t.Fatalf("changed=%v err=%v", changed, err)
	}
	if _, err := os.Stat(resolvConfPath); !os.IsNotExist(err) {
		t.Fatalf("managed resolv.conf written without servers: %v", err)
	}
	if changed, err := WriteConfig("cfg", nil); err != nil || changed {
		t.Fatalf("rewrite: changed=%v err=%v", changed, err)
	}
}
