package harden

import (
	"os"
	"strings"
	"testing"
)

// Hostinger's Ubuntu image: the stock sshd_config includes the drop-ins first,
// and 50-cloud-init.conf turns password sign-in on.
const ubuntuSSHDConfig = "Include /etc/ssh/sshd_config.d/*.conf\n\n#PasswordAuthentication yes\nKbdInteractiveAuthentication no\nUsePAM yes\n"
const cloudInitDropin = "PasswordAuthentication yes\n"

func TestDropinSortsBeforeCloudInit(t *testing.T) {
	name := SSHPath[strings.LastIndex(SSHPath, "/")+1:]
	for _, vendor := range []string{"50-cloud-init.conf", "01-foo.conf", "10-x.conf", "60-platform.conf"} {
		if name >= vendor {
			t.Fatalf("%s must sort before %s", name, vendor)
		}
	}
	if !strings.HasSuffix(name, ".conf") || !strings.HasPrefix(SSHPath, SSHDropinDir+"/") {
		t.Fatalf("%s is not matched by %s", SSHPath, SSHIncludeLine)
	}
}

func TestWithDropinInclude(t *testing.T) {
	for _, tc := range []struct {
		config  string
		changed bool
	}{
		{ubuntuSSHDConfig, false},
		{"include sshd_config.d/*.conf\n", false},
		{"Include /etc/ssh/sshd_config.d/*.conf /etc/ssh/other/*.conf\n", false},
		{"#Include /etc/ssh/sshd_config.d/*.conf\nPort 22\n", true},
		{"Port 22\nPasswordAuthentication yes\n", true},
		{"Match User backup\n  Include /etc/ssh/sshd_config.d/*.conf\n", true},
		{"", true},
	} {
		got, changed := WithDropinInclude(tc.config)
		if changed != tc.changed {
			t.Errorf("%q: changed=%v want %v", tc.config, changed, tc.changed)
			continue
		}
		if !changed {
			if got != tc.config {
				t.Errorf("%q rewritten without need", tc.config)
			}
			continue
		}
		if !strings.HasPrefix(got, "# ") || !strings.Contains(got, "\n"+SSHIncludeLine+"\n") || !strings.HasSuffix(got, tc.config) {
			t.Errorf("include not prepended: %q", got)
		}
		if strings.Index(got, SSHIncludeLine) > strings.Index(got, tc.config) && tc.config != "" {
			t.Errorf("include must come first: %q", got)
		}
	}
}

func TestParseSSHConflicts(t *testing.T) {
	data := "# comment PasswordAuthentication yes\n" +
		"PasswordAuthentication yes\n" +
		"passwordauthentication=no\n" +
		"PermitRootLogin without-password\n" +
		"PermitRootLogin yes # legacy\n" +
		"ChallengeResponseAuthentication yes\n" +
		"PubkeyAuthentication \"no\"\r\n" +
		"Match User deploy\n" +
		"  PasswordAuthentication yes\n"
	got := ParseSSHConflicts("/etc/ssh/sshd_config.d/50-cloud-init.conf", data)
	want := []struct {
		line      int
		directive string
		inMatch   bool
	}{{2, "passwordauthentication", false}, {5, "permitrootlogin", false}, {6, "challengeresponseauthentication", false}, {7, "pubkeyauthentication", false}, {9, "passwordauthentication", true}}
	if len(got) != len(want) {
		t.Fatalf("got %v", got)
	}
	for i, w := range want {
		if got[i].Line != w.line || got[i].Directive != w.directive || got[i].InMatch != w.inMatch {
			t.Errorf("conflict %d: got %+v want %+v", i, got[i], w)
		}
	}
	if s := got[0].String(); s != "/etc/ssh/sshd_config.d/50-cloud-init.conf:2: PasswordAuthentication yes" {
		t.Errorf("String() = %q", s)
	}
	if !strings.Contains(got[4].String(), "Match") {
		t.Errorf("match block not flagged: %q", got[4].String())
	}
}

func TestSSHConflictsScansHostInReadOrder(t *testing.T) {
	h, _ := testHost(t)
	_ = h.write(SSHDConfigPath, "Include /etc/ssh/sshd_config.d/*.conf\nPasswordAuthentication yes\n", 0644)
	_ = h.write(SSHDropinDir+"/50-cloud-init.conf", cloudInitDropin, 0644)
	_ = h.write(SSHDropinDir+"/10-vendor.conf", "PermitRootLogin yes\n", 0644)
	_ = h.write(SSHDropinDir+"/notes.txt", "PasswordAuthentication yes\n", 0644)
	_ = h.write(SSHPath, "PasswordAuthentication yes\n", 0644) // ours: skipped
	got, err := h.SSHConflicts(SSHPath)
	if err != nil {
		t.Fatal(err)
	}
	var files []string
	for _, c := range got {
		files = append(files, c.File)
	}
	want := []string{SSHDConfigPath, SSHDropinDir + "/10-vendor.conf", SSHDropinDir + "/50-cloud-init.conf"}
	if strings.Join(files, ",") != strings.Join(want, ",") {
		t.Fatalf("got %v want %v", files, want)
	}
}

// The Hostinger regression: Cairn's settings go into an early drop-in, the
// vendor file is left untouched, and the legacy 60-platform.conf is removed.
func TestSSHWritesEarlyDropinAndKeepsVendorFiles(t *testing.T) {
	h, f := testHost(t)
	_ = h.write(h.KeyFiles[0], loginKey(t), 0600)
	_ = h.write(SSHDConfigPath, ubuntuSSHDConfig, 0644)
	_ = h.write(SSHDropinDir+"/50-cloud-init.conf", cloudInitDropin, 0644)
	_ = h.write(LegacySSHPath, SSHConfig(true), 0644)
	if err := h.SSH(); err != nil {
		t.Fatal(err)
	}
	if data, _ := h.read(SSHPath); string(data) != SSHConfig(true) {
		t.Fatalf("drop-in = %q", data)
	}
	if data, _ := h.read(SSHDropinDir + "/50-cloud-init.conf"); string(data) != cloudInitDropin {
		t.Fatal("vendor drop-in modified")
	}
	if data, _ := h.read(SSHDConfigPath); string(data) != ubuntuSSHDConfig {
		t.Fatal("sshd_config rewritten although it already includes the drop-ins")
	}
	if _, err := h.read(LegacySSHPath); !os.IsNotExist(err) {
		t.Fatal("legacy drop-in not removed")
	}
	calls := strings.Join(f.calls, "\n")
	if strings.Index(calls, "sshd -t") < 0 || strings.Index(calls, "sshd -t") > strings.Index(calls, "systemctl try-reload-or-restart ssh") {
		t.Fatalf("must validate before reloading: %v", f.calls)
	}
}

func TestSSHAddsMissingInclude(t *testing.T) {
	h, _ := testHost(t)
	_ = h.write(h.KeyFiles[0], loginKey(t), 0600)
	old := "Port 22\nUsePAM yes\n"
	_ = h.write(SSHDConfigPath, old, 0644)
	if err := h.SSH(); err != nil {
		t.Fatal(err)
	}
	data, _ := h.read(SSHDConfigPath)
	if !strings.Contains(string(data), SSHIncludeLine+"\n") || !strings.HasSuffix(string(data), old) {
		t.Fatalf("include not added at top: %q", data)
	}
}

// When verification still fails, the error names the conflicting file and
// line, and every file is restored (including the legacy drop-in and the
// Include we added to sshd_config).
func TestSSHConflictErrorNamesFileAndRestores(t *testing.T) {
	h, f := testHost(t)
	_ = h.write(h.KeyFiles[0], loginKey(t), 0600)
	main := "PasswordAuthentication yes\nPort 22\n"
	_ = h.write(SSHDConfigPath, main, 0644)
	_ = h.write(SSHDropinDir+"/50-cloud-init.conf", cloudInitDropin, 0644)
	_ = h.write(LegacySSHPath, "# legacy\n", 0644)
	f.effective = "passwordauthentication yes\nkbdinteractiveauthentication no\npubkeyauthentication yes\npermitrootlogin without-password"
	err := h.SSH()
	if err == nil {
		t.Fatal("expected failure")
	}
	for _, s := range []string{"passwordauthentication no", "/etc/ssh/sshd_config:1: PasswordAuthentication yes", "/etc/ssh/sshd_config.d/50-cloud-init.conf:1: PasswordAuthentication yes"} {
		if !strings.Contains(err.Error(), s) {
			t.Errorf("error %q lacks %q", err, s)
		}
	}
	if data, _ := h.read(SSHDConfigPath); string(data) != main {
		t.Fatalf("sshd_config not restored: %q", data)
	}
	if data, _ := h.read(LegacySSHPath); string(data) != "# legacy\n" {
		t.Fatal("legacy drop-in not restored")
	}
	if _, err := h.read(SSHPath); !os.IsNotExist(err) {
		t.Fatal("new drop-in left behind")
	}
	if strings.Contains(strings.Join(f.calls, "\n"), "systemctl") {
		t.Fatal("reloaded sshd after failed verification")
	}
}

func TestSSHConflictErrorWithoutKnownLine(t *testing.T) {
	err := sshConflictError("pubkeyauthentication yes", nil)
	if !strings.Contains(err.Error(), "no conflicting line found") {
		t.Fatal(err)
	}
	err = sshConflictError("kbdinteractiveauthentication no", []SSHConflict{{File: "/etc/ssh/sshd_config", Line: 3, Directive: "challengeresponseauthentication", Text: "ChallengeResponseAuthentication yes"}})
	if !strings.Contains(err.Error(), "/etc/ssh/sshd_config:3") {
		t.Fatal(err)
	}
}
