package harden

import (
	"os"
	"strings"
	"testing"
)

// The lockout guard: password login is only turned off when root or the
// install (sudo) user can open an unrestricted key session.
func TestLoginKeyGuard(t *testing.T) {
	key := loginKey(t)
	const rootKeys, userKeys = "/root/.ssh/authorized_keys", "/home/ubuntu/.ssh/authorized_keys"
	cloudRoot := `no-port-forwarding,no-agent-forwarding,no-X11-forwarding,command="echo 'Please login as the user \"ubuntu\" rather than the user \"root\".';echo;sleep 10;exit 142" ` + key
	for _, tc := range []struct {
		name  string
		files map[string]string
		want  bool
	}{
		{"no key files", nil, false},
		{"root key", map[string]string{rootKeys: key}, true},
		{"install user key only", map[string]string{userKeys: key}, true},
		{"cloud image root key with forced command, user has none", map[string]string{rootKeys: cloudRoot}, false},
		{"cloud image root key plus user key", map[string]string{rootKeys: cloudRoot, userKeys: key}, true},
		{"empty files", map[string]string{rootKeys: "", userKeys: "\n"}, false},
		{"commented-out key", map[string]string{rootKeys: "# " + key}, false},
		{"source-restricted key", map[string]string{userKeys: `from="10.0.0.0/8" ` + key}, false},
		{"broken key", map[string]string{rootKeys: "ssh-ed25519 AAAAnotbase64"}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			h, f := testHost(t)
			h.KeyFiles = []string{rootKeys, userKeys}
			for p, data := range tc.files {
				if err := h.write(p, data, 0600); err != nil {
					t.Fatal(err)
				}
			}
			if got := h.HasLoginKey(); got != tc.want {
				t.Fatalf("HasLoginKey() = %v, want %v", got, tc.want)
			}
			// Without a key the drop-in is never written and sshd is never touched.
			warned := false
			h.Warn = func(string) { warned = true }
			if err := h.SSH(); err != nil {
				t.Fatal(err)
			}
			_, statErr := h.read(SSHPath)
			if tc.want == os.IsNotExist(statErr) {
				t.Fatalf("drop-in written=%v with key=%v", statErr == nil, tc.want)
			}
			if !tc.want && (len(f.calls) != 0 || !warned) {
				t.Fatalf("no-key run touched sshd (%v) or did not warn (%v)", f.calls, warned)
			}
		})
	}
}

// The drop-in turns off every password path and keeps root key-only.
func TestSSHDropinContent(t *testing.T) {
	for _, tc := range []struct {
		key     bool
		present []string
		absent  []string
	}{
		{true,
			[]string{"PermitRootLogin prohibit-password\n", "PasswordAuthentication no\n", "KbdInteractiveAuthentication no\n", "PubkeyAuthentication yes\n"},
			[]string{"yes\nPasswordAuthentication", "PermitRootLogin yes"}},
		{false, nil, []string{"PasswordAuthentication", "PermitRootLogin", "KbdInteractiveAuthentication"}},
	} {
		got := SSHConfig(tc.key)
		for _, s := range tc.present {
			if !strings.Contains(got, s) {
				t.Errorf("key=%v: missing %q in %q", tc.key, s, got)
			}
		}
		for _, s := range tc.absent {
			if strings.Contains(got, s) {
				t.Errorf("key=%v: unexpected %q in %q", tc.key, s, got)
			}
		}
		// sshd keeps the first value it reads: every line must be a directive
		// sshd accepts in a drop-in (no Match block that would scope them).
		if strings.Contains(strings.ToLower(got), "match ") {
			t.Errorf("drop-in must not open a Match block: %q", got)
		}
	}
}

// sshd -t needs /run/sshd; the drop-in is validated before any reload.
func TestSSHCreatesPrivsepDirBeforeValidation(t *testing.T) {
	h, f := testHost(t)
	_ = h.write(h.KeyFiles[0], loginKey(t), 0600)
	if err := h.SSH(); err != nil {
		t.Fatal(err)
	}
	if info, err := os.Stat(h.Path("/run/sshd")); err != nil || !info.IsDir() {
		t.Fatalf("/run/sshd not created: %v", err)
	}
	calls := strings.Join(f.calls, "\n")
	if strings.Index(calls, "sshd -t") > strings.Index(calls, "systemctl try-reload-or-restart ssh") {
		t.Fatalf("reload before validation: %v", f.calls)
	}
}

// PLATFORM_SSH_HARDEN=false: the rest of the baseline applies, sshd is left alone.
func TestPrepareSkipSSH(t *testing.T) {
	h, f := testHost(t)
	h.SkipSSH = true
	_ = h.write(h.KeyFiles[0], loginKey(t), 0600)
	if err := h.Prepare(); err != nil {
		t.Fatal(err)
	}
	if _, err := h.read(SSHPath); !os.IsNotExist(err) {
		t.Fatal("drop-in written although SSH hardening is off")
	}
	if calls := strings.Join(f.calls, "\n"); strings.Contains(calls, "sshd") || strings.Contains(calls, "reload-or-restart ssh") {
		t.Fatalf("sshd touched: %v", f.calls)
	}
}
