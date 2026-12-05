package k3s

import (
	"net/netip"
	"os"
	"strings"
	"sync"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/shell"
)

const (
	// SystemdResolvedConf lists the real upstream servers systemd-resolved
	// uses. /etc/resolv.conf on those hosts names only its 127.0.0.53 stub,
	// which lives in the host's network namespace and so is unreachable from
	// pods: CoreDNS forwarding there failed every external lookup.
	SystemdResolvedConf = "/run/systemd/resolve/resolv.conf"
	// HostResolvConf is the host's own resolver file.
	HostResolvConf = "/etc/resolv.conf"
)

// DefaultUpstreamDNS are the resolvers used when the host offers none that
// pods can reach (PLATFORM_UPSTREAM_DNS overrides them).
var DefaultUpstreamDNS = []string{"1.1.1.1", "8.8.8.8"}

// ResolvInputs is what the resolv-conf choice depends on, read from the host.
type ResolvInputs struct {
	Upstream       string // PLATFORM_UPSTREAM_DNS (comma separated), "" when unset
	ResolvedActive bool   // systemd-resolved is running
	Resolved       string // content of SystemdResolvedConf, "" when missing
	Host           string // content of HostResolvConf, "" when missing
}

// ResolvChoice is the resolver file k3s hands to kubelet (`resolv-conf`).
// CoreDNS runs with dnsPolicy: Default, so it forwards external names to the
// servers in this file.
type ResolvChoice struct {
	Path string
	// Servers is the content of the platformctl-managed file (Path ==
	// ResolvConfPath); empty when a host file is used as is.
	Servers []string
	Reason  string
}

// Managed reports whether platformctl writes the resolver file itself.
func (c ResolvChoice) Managed() bool { return c.Path == ResolvConfPath }

// ChooseResolvConf picks the resolver file for k3s:
//  1. PLATFORM_UPSTREAM_DNS when set (a managed file with those servers);
//  2. systemd-resolved's upstream file when the service is active and the
//     file names servers pods can reach;
//  3. /etc/resolv.conf when it names servers and none of them is loopback;
//  4. otherwise a managed file with DefaultUpstreamDNS.
//
// A file with any loopback server is never used: CoreDNS would forward part
// of its queries to its own pod (its loop plugin then stops CoreDNS).
func ChooseResolvConf(in ResolvInputs) ResolvChoice {
	if servers := splitServers(in.Upstream); len(servers) > 0 {
		return ResolvChoice{Path: ResolvConfPath, Servers: servers, Reason: "PLATFORM_UPSTREAM_DNS"}
	}
	if in.ResolvedActive {
		if _, ok := usableResolvConf(in.Resolved); ok {
			return ResolvChoice{Path: SystemdResolvedConf, Reason: "systemd-resolved upstream servers"}
		}
	}
	if _, ok := usableResolvConf(in.Host); ok {
		return ResolvChoice{Path: HostResolvConf, Reason: "host resolvers"}
	}
	reason := "the host has no resolver pods can reach (loopback or none); using default upstream DNS"
	return ResolvChoice{Path: ResolvConfPath, Servers: append([]string(nil), DefaultUpstreamDNS...), Reason: reason}
}

func splitServers(v string) []string {
	var out []string
	for _, s := range strings.Split(v, ",") {
		if s = strings.TrimSpace(s); s != "" {
			out = append(out, s)
		}
	}
	return out
}

// Nameservers returns the nameserver entries of a resolv.conf file.
func Nameservers(content string) []string {
	var out []string
	for _, raw := range strings.Split(strings.ReplaceAll(content, "\r", ""), "\n") {
		line := strings.TrimSpace(raw)
		if i := strings.IndexAny(line, "#;"); i >= 0 {
			line = line[:i]
		}
		fields := strings.Fields(line)
		if len(fields) >= 2 && fields[0] == "nameserver" {
			out = append(out, fields[1])
		}
	}
	return out
}

// unreachableFromPods reports a nameserver pods cannot use: loopback (the
// host's stub resolvers), unspecified, IPv6 link-local (needs a host
// interface zone) or not an IP address at all.
func unreachableFromPods(server string) bool {
	addr, err := netip.ParseAddr(server)
	if err != nil {
		return true
	}
	return addr.IsLoopback() || addr.IsUnspecified() || (addr.Is6() && !addr.Is4In6() && addr.IsLinkLocalUnicast())
}

// usableResolvConf returns the file's servers and whether pods can use all of
// them (and there is at least one).
func usableResolvConf(content string) ([]string, bool) {
	servers := Nameservers(content)
	if len(servers) == 0 {
		return nil, false
	}
	for _, s := range servers {
		if unreachableFromPods(s) {
			return servers, false
		}
	}
	return servers, true
}

// readResolvInputs reads the host's resolver state. Swapped in tests.
var readResolvInputs = func() ResolvInputs {
	read := func(p string) string {
		b, err := os.ReadFile(p)
		if err != nil {
			return ""
		}
		return string(b)
	}
	out, _ := shell.Output("systemctl", "is-active", "systemd-resolved")
	return ResolvInputs{
		Upstream:       os.Getenv("PLATFORM_UPSTREAM_DNS"),
		ResolvedActive: strings.TrimSpace(out) == "active",
		Resolved:       read(SystemdResolvedConf),
		Host:           read(HostResolvConf),
	}
}

var (
	resolvOnce   sync.Once
	resolvCached ResolvChoice
)

// hostResolv is the choice for this host, read once per run so every config
// rendered in one run agrees. Swapped in tests.
var hostResolv = func() ResolvChoice {
	resolvOnce.Do(func() { resolvCached = ChooseResolvConf(readResolvInputs()) })
	return resolvCached
}

// HostResolvConfChoice is the resolver file k3s uses on this host.
func HostResolvConfChoice() ResolvChoice { return hostResolv() }
