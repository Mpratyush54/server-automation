package cmd

import (
	"errors"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
)

func stubHardeningProbes(t *testing.T, before, after map[string]bool, apiBefore, apiAfter, sshd bool) *bool {
	t.Helper()
	oldDial, oldSSHD, oldAPI := dialProbe, sshdListening, platformAPIReady
	t.Cleanup(func() { dialProbe, sshdListening, platformAPIReady = oldDial, oldSSHD, oldAPI })
	applied := false
	dialProbe = func(_, port string) bool {
		if applied {
			return after[port]
		}
		return before[port]
	}
	sshdListening = func() bool { return sshd }
	platformAPIReady = func(string, string) bool {
		if applied {
			return apiAfter
		}
		return apiBefore
	}
	return &applied
}

func TestFirewallConfirmationBaseline(t *testing.T) {
	all := map[string]bool{"22": true, "80": true, "443": true, "6443": true}
	bareK3s := map[string]bool{"22": true, "6443": true}
	for _, tc := range []struct {
		name                string
		before, after       map[string]bool
		apiBefore, apiAfter bool
		sshd                bool
		want                bool
	}{
		{"full platform stays up", all, all, true, true, true, true},
		{"bare k3s without ingress (harden --auto before provision finished)", bareK3s, bareK3s, false, false, true, true},
		{"no k3s at all, only sshd", map[string]bool{"22": true}, map[string]bool{"22": true}, false, false, true, true},
		{"firewall cut SSH", bareK3s, map[string]bool{"6443": true}, false, false, true, false},
		{"firewall cut ingress that answered before", all, map[string]bool{"22": true, "443": true, "6443": true}, true, true, true, false},
		{"firewall cut the API that answered before", bareK3s, map[string]bool{"22": true}, false, false, true, false},
		{"API stopped answering", all, all, true, false, true, false},
		{"API not ready before is not required", all, all, false, false, true, true},
		{"sshd not listening", bareK3s, bareK3s, false, false, false, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			applied := stubHardeningProbes(t, tc.before, tc.after, tc.apiBefore, tc.apiAfter, tc.sshd)
			b := captureHardeningBaseline(&config.Config{Domain: "example.test"})
			*applied = true
			if got := b.healthy(); got != tc.want {
				t.Fatalf("healthy() = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestSSHBaseline(t *testing.T) {
	oldApply, oldKey, oldCan, oldMark := applySSH, sshKeyPresent, canManageHost, markSSHState
	oldSkip, oldSkipSSH := cfg.SkipHardening, cfg.SkipSSHHardening
	t.Cleanup(func() {
		applySSH, sshKeyPresent, canManageHost, markSSHState = oldApply, oldKey, oldCan, oldMark
		cfg.SkipHardening, cfg.SkipSSHHardening = oldSkip, oldSkipSSH
	})
	canManageHost = func() bool { return true }
	for _, tc := range []struct {
		name             string
		skipAll, skipSSH bool
		key              bool
		applyErr         error
		wantApply        bool
		wantMark         *bool
	}{
		{name: "default with key", key: true, wantApply: true, wantMark: ptr(true)},
		{name: "default without key: drop-in not written, nothing recorded", wantApply: true},
		{name: "conflict restored: warn only", key: true, applyErr: errors.New("conflicting sshd configuration"), wantApply: true, wantMark: ptr(false)},
		{name: "--skip-ssh-hardening", skipSSH: true, key: true},
		{name: "--skip-hardening", skipAll: true, key: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			cfg.SkipHardening, cfg.SkipSSHHardening = tc.skipAll, tc.skipSSH
			applied := false
			var marked *bool
			applySSH = func() error { applied = true; return tc.applyErr }
			sshKeyPresent = func() bool { return tc.key }
			markSSHState = func(keyOnly bool) { marked = &keyOnly }
			sshBaseline()
			if applied != tc.wantApply {
				t.Fatalf("applied = %v, want %v", applied, tc.wantApply)
			}
			if (marked == nil) != (tc.wantMark == nil) || (marked != nil && *marked != *tc.wantMark) {
				t.Fatalf("marked = %v, want %v", marked, tc.wantMark)
			}
		})
	}
}

func ptr(b bool) *bool { return &b }

func TestSSHHardeningFlags(t *testing.T) {
	for _, c := range []string{"provision", "harden", "join"} {
		cmd, _, err := rootCmd.Find([]string{c})
		if err != nil || cmd.Flags().Lookup("skip-ssh-hardening") == nil {
			t.Errorf("%s has no --skip-ssh-hardening", c)
		}
	}
}
