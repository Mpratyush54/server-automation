package harden

import (
	"fmt"
	"os"
	"path/filepath"
	"sort"
	"strings"
)

// sshd keeps the FIRST value it reads for most directives, and Ubuntu's
// sshd_config includes sshd_config.d/*.conf at its top in lexical order. Cloud
// images ship drop-ins such as 50-cloud-init.conf ("PasswordAuthentication
// yes"), so our policy must sort before them.
const (
	SSHDConfigPath = "/etc/ssh/sshd_config"
	SSHDropinDir   = "/etc/ssh/sshd_config.d"
	// LegacySSHPath is where older platformctl releases wrote the policy. It
	// sorted after 50-cloud-init.conf and so lost to it; it is removed once the
	// new drop-in is verified.
	LegacySSHPath = "/etc/ssh/sshd_config.d/60-platform.conf"
	// SSHIncludeLine is the stock Debian/Ubuntu include, added to sshd_config
	// on older images that lack it.
	SSHIncludeLine = "Include /etc/ssh/sshd_config.d/*.conf"
)

// sshPolicy maps lower-cased directives to the values our policy requires.
// ChallengeResponseAuthentication is the deprecated alias of
// KbdInteractiveAuthentication. without-password is the old spelling of
// prohibit-password.
var sshPolicy = map[string][]string{
	"passwordauthentication":          {"no"},
	"kbdinteractiveauthentication":    {"no"},
	"challengeresponseauthentication": {"no"},
	"pubkeyauthentication":            {"yes"},
	"permitrootlogin":                 {"prohibit-password", "without-password"},
}

// SSHConflict is a directive in an sshd configuration file whose value differs
// from the hardening policy.
type SSHConflict struct {
	File      string // host path, e.g. /etc/ssh/sshd_config.d/50-cloud-init.conf
	Line      int
	Directive string // lower-cased directive name
	Text      string // the line as written
	InMatch   bool   // inside a Match block (does not affect global settings)
}

func (c SSHConflict) String() string {
	s := fmt.Sprintf("%s:%d: %s", c.File, c.Line, c.Text)
	if c.InMatch {
		s += " (inside a Match block)"
	}
	return s
}

// includesDropins reports whether sshd_config has an active global Include of
// sshd_config.d/*.conf (absolute or relative to /etc/ssh).
func includesDropins(config string) bool {
	for _, raw := range strings.Split(config, "\n") {
		fields := strings.Fields(strings.SplitN(raw, "#", 2)[0])
		if len(fields) == 0 {
			continue
		}
		key := strings.ToLower(fields[0])
		if key == "match" {
			return false
		}
		if key != "include" {
			continue
		}
		for _, pattern := range fields[1:] {
			pattern = strings.Trim(pattern, "\"")
			if pattern == SSHDropinDir+"/*.conf" || pattern == "sshd_config.d/*.conf" {
				return true
			}
		}
	}
	return false
}

// WithDropinInclude returns sshd_config with the drop-in Include prepended
// when it is missing, and whether anything changed.
func WithDropinInclude(config string) (string, bool) {
	if includesDropins(config) {
		return config, false
	}
	return "# Added by platformctl harden: read " + SSHDropinDir + "/*.conf first.\n" + SSHIncludeLine + "\n" + config, true
}

// SSHConflicts scans sshd_config and sshd_config.d/*.conf (in the order sshd
// reads drop-ins) for policy directives with other values. skip lists host
// paths to ignore (our own drop-ins).
func (h Host) SSHConflicts(skip ...string) ([]SSHConflict, error) {
	files := []string{SSHDConfigPath}
	matches, err := filepath.Glob(h.Path(SSHDropinDir + "/*.conf"))
	if err != nil {
		return nil, err
	}
	sort.Strings(matches)
	for _, m := range matches {
		rel, err := filepath.Rel(h.Path("/"), m)
		if err != nil {
			return nil, err
		}
		files = append(files, "/"+filepath.ToSlash(rel))
	}
	var out []SSHConflict
	for _, file := range files {
		if contains(skip, file) {
			continue
		}
		data, err := h.read(file)
		if os.IsNotExist(err) {
			continue
		}
		if err != nil {
			return nil, err
		}
		out = append(out, ParseSSHConflicts(file, string(data))...)
	}
	return out, nil
}

// ParseSSHConflicts returns the lines of one sshd config file that set a
// policy directive to a different value.
func ParseSSHConflicts(file, data string) []SSHConflict {
	var out []SSHConflict
	inMatch := false
	for i, raw := range strings.Split(strings.ReplaceAll(data, "\r", ""), "\n") {
		line := strings.TrimSpace(strings.SplitN(raw, "#", 2)[0])
		if line == "" {
			continue
		}
		// sshd accepts "Key value" and "Key=value".
		key, value, ok := strings.Cut(strings.Replace(line, "=", " ", 1), " ")
		key = strings.ToLower(strings.TrimSpace(key))
		if key == "match" {
			inMatch = true
			continue
		}
		if !ok {
			continue
		}
		allowed, policy := sshPolicy[key]
		if !policy {
			continue
		}
		value = strings.ToLower(strings.Trim(strings.TrimSpace(value), "\""))
		if contains(allowed, value) {
			continue
		}
		out = append(out, SSHConflict{File: file, Line: i + 1, Directive: key, Text: strings.TrimSpace(raw), InMatch: inMatch})
	}
	return out
}

// sshConflictError explains a failed effective-setting check, naming the
// files and lines that set the directive differently.
func sshConflictError(want string, conflicts []SSHConflict) error {
	directive := strings.Fields(want)[0]
	var hits []string
	for _, c := range conflicts {
		if c.Directive == directive || directive == "kbdinteractiveauthentication" && c.Directive == "challengeresponseauthentication" {
			hits = append(hits, c.String())
		}
	}
	if len(hits) == 0 {
		return fmt.Errorf("effective sshd setting missing %q; no conflicting line found in %s or %s/*.conf, review other sshd configuration", want, SSHDConfigPath, SSHDropinDir)
	}
	return fmt.Errorf("effective sshd setting missing %q; conflicting sshd configuration: %s", want, strings.Join(hits, "; "))
}

func contains(list []string, s string) bool {
	for _, v := range list {
		if v == s {
			return true
		}
	}
	return false
}
