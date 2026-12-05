package installlog

import (
	"bufio"
	"fmt"
	"io"
	"os"
	"path/filepath"
	"strings"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"
)

// LegacyDir is where earlier installs left console logs and env files.
var LegacyDir = "/root"

// LegacyLogs are console logs an operator may have kept of an earlier
// install (for example with tee). They can hold credentials.
var LegacyLogs = []string{"cairn-provision.log", "platformctl-provision.log"}

// LegacyEnvFiles are temporary files that held backup target credentials.
var LegacyEnvFiles = []string{"cairn-backup.env", "backup-target.env"}

// LegacyOptions controls CleanupLegacy.
type LegacyOptions struct {
	Dir string
	// Yes deletes old logs without asking (non-interactive runs).
	Yes bool
	// Interactive asks before deleting an old log; otherwise it is scrubbed.
	Interactive bool
	In          io.Reader
	Out         io.Writer
	// ClusterSecret returns the backup target Secret's data
	// (endpoint, bucket, region, prefix, access-key, secret-key).
	ClusterSecret func() (map[string]string, error)
}

// Action is one thing CleanupLegacy did.
type Action struct {
	Path string
	Did  string
}

// backupEnvKeys maps env file keys to the target Secret's keys. Only these
// are compared; the credentials must be present.
var backupEnvKeys = map[string]string{
	"BACKUP_S3_ACCESS_KEY": "access-key",
	"BACKUP_S3_SECRET_KEY": "secret-key",
	"BACKUP_S3_BUCKET":     "bucket",
	"BACKUP_S3_PREFIX":     "prefix",
}

// ParseEnv reads KEY=value lines (with optional "export " and quotes).
func ParseEnv(data string) map[string]string {
	m := map[string]string{}
	for _, l := range strings.Split(data, "\n") {
		l = strings.TrimSpace(l)
		if l == "" || strings.HasPrefix(l, "#") {
			continue
		}
		l = strings.TrimPrefix(l, "export ")
		k, v, ok := strings.Cut(l, "=")
		if !ok {
			continue
		}
		v = strings.TrimSpace(v)
		if len(v) >= 2 && (v[0] == '"' || v[0] == '\'') && v[len(v)-1] == v[0] {
			v = v[1 : len(v)-1]
		}
		m[strings.TrimSpace(k)] = v
	}
	return m
}

// BackupEnvInSecret reports whether every backup setting in env is stored,
// with the same value, in the cluster Secret. The access key and secret key
// must both be in env.
func BackupEnvInSecret(env, secret map[string]string) bool {
	if env["BACKUP_S3_ACCESS_KEY"] == "" || env["BACKUP_S3_SECRET_KEY"] == "" || secret == nil {
		return false
	}
	for ek, sk := range backupEnvKeys {
		v, ok := env[ek]
		if !ok {
			continue
		}
		if strings.Trim(v, "/") != strings.Trim(secret[sk], "/") {
			return false
		}
	}
	return true
}

// CleanupLegacy finds console logs and credential files earlier installs left
// in opts.Dir. Logs are restricted to mode 0600 and then deleted (with Yes,
// or when the operator agrees) or scrubbed of credentials. A backup env file
// is deleted when its credentials are in the cluster Secret; otherwise it is
// kept, mode 0600. Registered secret values (redact.Register) are removed as
// well as known credential patterns.
func CleanupLegacy(o LegacyOptions) ([]Action, error) {
	if o.Dir == "" {
		o.Dir = LegacyDir
	}
	if o.Out == nil {
		o.Out = io.Discard
	}
	var acts []Action
	var errs []string
	var in *bufio.Reader
	if o.In != nil {
		in = bufio.NewReader(o.In)
	}
	// Credentials in a leftover env file are scrubbed from the logs too.
	for _, name := range LegacyEnvFiles {
		if data, err := os.ReadFile(filepath.Join(o.Dir, name)); err == nil {
			env := ParseEnv(string(data))
			redact.Register(env["BACKUP_S3_ACCESS_KEY"], env["BACKUP_S3_SECRET_KEY"])
		}
	}
	for _, name := range LegacyLogs {
		p := filepath.Join(o.Dir, name)
		if st, err := os.Lstat(p); err != nil || !st.Mode().IsRegular() {
			continue
		}
		if err := os.Chmod(p, 0o600); err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", p, err))
			continue
		}
		del := o.Yes
		if !del && o.Interactive && in != nil {
			fmt.Fprintf(o.Out, "  %s is a console log of an earlier install and may hold credentials. Delete it? [y/N] ", p)
			line, _ := in.ReadString('\n')
			a := strings.ToLower(strings.TrimSpace(line))
			del = a == "y" || a == "yes"
		}
		if del {
			if err := os.Remove(p); err != nil {
				errs = append(errs, fmt.Sprintf("%s: %v", p, err))
				continue
			}
			acts = append(acts, Action{p, "deleted"})
			continue
		}
		n, err := ScrubFile(p)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", p, err))
			continue
		}
		acts = append(acts, Action{p, fmt.Sprintf("credentials removed from %d line(s); mode 0600", n)})
	}
	for _, name := range LegacyEnvFiles {
		p := filepath.Join(o.Dir, name)
		st, err := os.Lstat(p)
		if err != nil || !st.Mode().IsRegular() {
			continue
		}
		if err := os.Chmod(p, 0o600); err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", p, err))
			continue
		}
		data, err := os.ReadFile(p)
		if err != nil {
			errs = append(errs, fmt.Sprintf("%s: %v", p, err))
			continue
		}
		env := ParseEnv(string(data))
		var secret map[string]string
		if o.ClusterSecret != nil {
			secret, _ = o.ClusterSecret()
		}
		if BackupEnvInSecret(env, secret) {
			if err := os.Remove(p); err != nil {
				errs = append(errs, fmt.Sprintf("%s: %v", p, err))
				continue
			}
			acts = append(acts, Action{p, "deleted (its credentials are in the cluster's backup target Secret)"})
			continue
		}
		acts = append(acts, Action{p, "kept, mode 0600: its credentials are not in the cluster's backup target Secret. Store them with `sudo platformctl backup target set`, then delete the file"})
	}
	for _, a := range acts {
		fmt.Fprintf(o.Out, "  · %s: %s\n", a.Path, a.Did)
	}
	if len(errs) > 0 {
		return acts, fmt.Errorf("old install files: %s", strings.Join(errs, "; "))
	}
	return acts, nil
}

// ScrubFile rewrites path without credentials (mode 0600, atomic) and
// returns how many lines changed.
func ScrubFile(path string) (int, error) {
	data, err := os.ReadFile(path)
	if err != nil {
		return 0, err
	}
	var sc redact.Scrubber
	var b strings.Builder
	changed := 0
	lines := strings.Split(string(data), "\n")
	for i, l := range lines {
		r, keep := sc.Line(l)
		if !keep || r != l {
			changed++
		}
		if !keep {
			continue
		}
		b.WriteString(r)
		if i < len(lines)-1 {
			b.WriteByte('\n')
		}
	}
	if changed == 0 {
		return 0, os.Chmod(path, 0o600)
	}
	return changed, WritePrivate(path, []byte(b.String()))
}
