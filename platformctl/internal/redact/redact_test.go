package redact

import (
	"bytes"
	"errors"
	"strings"
	"testing"
)

func TestRegisteredValuesAreRemoved(t *testing.T) {
	Reset()
	defer Reset()
	Register("s3cr3t-Value-42", "abc", "", "longer-s3cr3t-Value-42-tail")
	if Registered() != 2 {
		t.Fatalf("short and empty values must be ignored, got %d", Registered())
	}
	got := String("pw is s3cr3t-Value-42 and longer-s3cr3t-Value-42-tail; abc stays")
	if strings.Contains(got, "s3cr3t") || strings.Contains(got, "tail") {
		t.Fatalf("registered value leaked: %q", got)
	}
	if !strings.Contains(got, "abc stays") {
		t.Fatalf("short value must not be redacted: %q", got)
	}
}

func TestCommonPatterns(t *testing.T) {
	Reset()
	cases := map[string]string{
		"ADMIN_PASSWORD=hunter2hunter2":                         "hunter2",
		"    Password: Zx9-unregistered-pass":                   "Zx9",
		`{"password":"json-secret-value"}`:                      "json-secret-value",
		"JWT_SECRET='quoted secret here'":                       "quoted secret here",
		"BACKUP_S3_SECRET_KEY=example-backup-key":               "example-backup-key",
		"access key AKIAIOSFODNN7EXAMPLE used":                  "AKIAIOSFODNN7EXAMPLE",
		"Authorization: Bearer abc.def.ghi-123456":              "abc.def",
		"curl https://admin:p4ssw0rd@minio.local/bucket":        "p4ssw0rd",
		"token: K10abcdef0123456789abcdef::server:deadbeefcafe": "deadbeefcafe",
		"key AGE-SECRET-KEY-1QQQQQQQQQQQQQQQQ":                  "AGE-SECRET-KEY-1Q",
		"agent plat_agent_abcdefgh12345678":                     "abcdefgh12345678",
		"    client-key-data: LS0tLS1CRUdJTiBFQyBQUklWQVRF":     "LS0tLS1CRUdJTiBF",
		"--set auth.rootPassword=Sup3rS3cret!":                  "Sup3rS3cret",
		"CAIRN_LICENSE_KEY=lic-value-1234":                      "lic-value-1234",
	}
	for in, secret := range cases {
		got := String(in)
		if strings.Contains(got, secret) {
			t.Errorf("%q -> %q still contains %q", in, got, secret)
		}
		if !strings.Contains(got, Placeholder) {
			t.Errorf("%q -> %q has no placeholder", in, got)
		}
	}
}

func TestKeepsOrdinaryOutput(t *testing.T) {
	Reset()
	for _, in := range []string{
		"  ✓ Admin password auto-generated (saved to /etc/platform/.env)",
		"Login (password required):",
		"  ✓ Backup target set: s3.amazonaws.com/b (credentials in Kubernetes Secrets only)",
		"secretName: platform-tls",
		"LONGHORN_BACKUP_SECRET_NAME=platform-longhorn",
		"--set grafana.assertNoLeakedSecrets=false",
		"--token-file /root/agent.token",
		"Secret access key: ",
		"Credentials: Kubernetes Secret platform/platform-backup-target",
	} {
		if got := String(in); got != in {
			t.Errorf("changed ordinary line %q -> %q", in, got)
		}
	}
}

func TestPrivateKeyBlockRemovedAcrossLines(t *testing.T) {
	Reset()
	in := "before\n-----BEGIN RSA PRIVATE KEY-----\nMIIEow\nAAAA\n-----END RSA PRIVATE KEY-----\nafter"
	got := String(in)
	if strings.Contains(got, "MIIEow") || strings.Contains(got, "AAAA") {
		t.Fatalf("key body leaked: %q", got)
	}
	if !strings.Contains(got, "before") || !strings.Contains(got, "after") || !strings.Contains(got, "[redacted private key]") {
		t.Fatalf("unexpected output: %q", got)
	}
}

func TestWriterRedactsLinesSplitAcrossWrites(t *testing.T) {
	Reset()
	defer Reset()
	Register("split-secret-value")
	var out bytes.Buffer
	w := NewWriter(&out)
	w.Write([]byte("value split-sec"))
	w.Write([]byte("ret-value done\nPOSTGRES_PASSWORD=abcdef123"))
	if strings.Contains(out.String(), "abcdef123") {
		t.Fatal("partial line written before Flush")
	}
	w.Flush()
	if strings.Contains(out.String(), "split-secret") || strings.Contains(out.String(), "abcdef123") {
		t.Fatalf("leaked: %q", out.String())
	}
	if !strings.HasPrefix(out.String(), "value [redacted] done\n") {
		t.Fatalf("unexpected: %q", out.String())
	}
}

func TestErrKeepsChainAndRedacts(t *testing.T) {
	Reset()
	base := errors.New("kubectl failed: REDIS_PASSWORD=r3d1s-pass")
	err := Err(base)
	if strings.Contains(err.Error(), "r3d1s-pass") {
		t.Fatalf("leaked: %v", err)
	}
	if !errors.Is(err, base) {
		t.Fatal("Err must keep the wrapped error")
	}
	if Err(nil) != nil {
		t.Fatal("nil must stay nil")
	}
}
