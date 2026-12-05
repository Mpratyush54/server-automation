package config

import (
	"os"
	"path/filepath"
	"strings"
	"testing"
)

// PORTAL_HOST_OPERATIONS is three-state: a server whose .env lacks it (an
// older install, or one that joined later) must not turn the feature off.
func TestPortalHostOperationsSetting(t *testing.T) {
	oldPath := envFilePath
	envFilePath = filepath.Join(t.TempDir(), "absent.env")
	defer func() { envFilePath = oldPath }()
	for _, c := range []struct{ env, want string }{{"", ""}, {"true", "true"}, {"yes", "true"}, {"false", "false"}, {"0", "false"}} {
		t.Setenv("PORTAL_HOST_OPERATIONS", c.env)
		if got := Load().PortalHostOperations; got != c.want {
			t.Errorf("PORTAL_HOST_OPERATIONS=%q: got %q, want %q", c.env, got, c.want)
		}
	}
	dir := t.TempDir()
	for _, v := range []string{"", "true", "false"} {
		path := filepath.Join(dir, v+".env")
		if err := (&Config{PortalHostOperations: v}).SaveEnvFile(path); err != nil {
			t.Fatal(err)
		}
		b, _ := os.ReadFile(path)
		has := strings.Contains(string(b), "PORTAL_HOST_OPERATIONS=")
		if (v == "") == has || (v != "" && !strings.Contains(string(b), "PORTAL_HOST_OPERATIONS="+v+"\n")) {
			t.Errorf("value %q written as %q", v, string(b))
		}
	}
}
