package components

import (
	"os"
	"path/filepath"
	"regexp"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/manifests"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/state"
)

func renderRouting(t *testing.T, cfg *config.Config) string {
	t.Helper()
	dest := filepath.Join(t.TempDir(), "routing.yaml")
	if err := writeTemplatedManifest(alertRoutingValues, cfg, dest); err != nil {
		t.Fatal(err)
	}
	data, err := os.ReadFile(dest)
	if err != nil {
		t.Fatal(err)
	}
	return strings.ReplaceAll(string(data), "\r\n", "\n")
}

// routeBlocks splits the rendered values into the `- receiver:` entries of
// alertmanager.config.route.routes (each entry with its indented body).
func routeBlocks(values string) []string {
	body := values[strings.Index(values, "      routes:\n"):strings.Index(values, "    receivers:\n")]
	var out []string
	for _, part := range strings.Split(body, "        - receiver: ")[1:] {
		out = append(out, "receiver: "+part)
	}
	return out
}

// The token must equal the API's alertmanagerWebhookToken (alerting-k8s.ts):
// HMAC-SHA256("platform-alertmanager-webhook-v1") keyed by SECRETS_ENCRYPTION_KEY.
func TestAlertmanagerWebhookTokenMatchesAPI(t *testing.T) {
	// node -e "console.log(require('crypto').createHmac('sha256','k').update('platform-alertmanager-webhook-v1').digest('hex'))"
	const want = "25d8ad75e7861bce1f030e3e54574b210cf987a27fc7f94971bca6848ee2f347"
	got := alertmanagerWebhookToken(&config.Config{SecretsEncryptionKey: "k", JWTSecret: "ignored"})
	if got != want {
		t.Fatalf("token %q, want %q", got, want)
	}
	if alertmanagerWebhookToken(&config.Config{JWTSecret: "k"}) != got {
		t.Error("JWT_SECRET must be the fallback key")
	}
	if alertmanagerWebhookToken(&config.Config{}) != "" {
		t.Error("no key must give no token")
	}
}

func TestAlertRoutingSendsPlatformAlertsToAPI(t *testing.T) {
	cfg := &config.Config{SecretsEncryptionKey: "secret-key"}
	v := renderRouting(t, cfg)
	if !strings.Contains(v, "    route:\n      receiver: \"null\"\n") {
		t.Error("default receiver must stay null")
	}
	routes := routeBlocks(v)
	if len(routes) != 3 {
		t.Fatalf("want Watchdog, label and name routes, got %d: %q", len(routes), routes)
	}
	if !strings.HasPrefix(routes[0], `receiver: "null"`) || !strings.Contains(routes[0], `alertname = "Watchdog"`) {
		t.Errorf("Watchdog route must stay first: %q", routes[0])
	}
	for _, r := range routes[1:] {
		if !strings.HasPrefix(r, "receiver: platform-api\n") {
			t.Errorf("route must go to platform-api: %q", r)
		}
		if !strings.Contains(r, `- project = ""`) {
			t.Errorf("platform route must exclude project alerts: %q", r)
		}
		if strings.Contains(r, "continue: true") {
			t.Errorf("platform routes must not continue (one delivery per alert): %q", r)
		}
	}
	if !strings.Contains(routes[1], `- platform = "true"`) {
		t.Errorf("first platform route must match platform=\"true\": %q", routes[1])
	}
	if !strings.Contains(routes[2], "- alertname =~ ") {
		t.Errorf("second platform route must match platform rule names: %q", routes[2])
	}
	receivers := v[strings.Index(v, "    receivers:\n"):]
	for _, want := range []string{
		`      - name: "null"`,
		"      - name: platform-api",
		"          - url: http://platform-api.platform.svc.cluster.local:3000/api/alerting/alertmanager/webhook",
		"            send_resolved: true",
		"                type: Bearer",
		`                credentials: "` + alertmanagerWebhookToken(cfg) + `"`,
	} {
		if !strings.Contains(receivers, want+"\n") {
			t.Errorf("receivers lack %q:\n%s", want, receivers)
		}
	}
	if strings.Contains(v, "{{") {
		t.Error("unrendered placeholder left in the values")
	}
}

// Every platform rule platformctl installs is routed: it carries platform="true"
// and its name matches the fallback name route (installs from before the label).
func TestEveryPlatformRuleIsRouted(t *testing.T) {
	m := regexp.MustCompile(`- alertname =~ "([^"]+)"`).FindStringSubmatch(renderRouting(t, &config.Config{SecretsEncryptionKey: "k"}))
	if m == nil {
		t.Fatal("no alertname route")
	}
	namePattern := regexp.MustCompile("^(?:" + m[1] + ")$")
	files := map[string]string{}
	for _, name := range []string{"longhorn-monitoring.yaml", "postgresql-ha-monitoring.yaml", "telemetry-rules.yaml"} {
		b, err := manifests.Read(name)
		if err != nil {
			t.Fatal(err)
		}
		files[name] = string(b)
	}
	backup, err := os.ReadFile(filepath.Join("..", "backup", "alerts.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	files["backup/alerts.yaml"] = string(backup)
	alertLine := regexp.MustCompile(`(?m)^\s*- alert: (\S+)\s*$`)
	total := 0
	for name, data := range files {
		data = strings.ReplaceAll(data, "\r\n", "\n")
		locs := alertLine.FindAllStringSubmatchIndex(data, -1)
		for i, loc := range locs {
			end := len(data)
			if i+1 < len(locs) {
				end = locs[i+1][0]
			}
			alert, rule := data[loc[2]:loc[3]], data[loc[0]:end]
			total++
			if !regexp.MustCompile(`platform: "true"`).MatchString(rule) {
				t.Errorf("%s: %s lacks platform=\"true\"", name, alert)
			}
			if regexp.MustCompile(`(?m)^\s*project:|\bproject: `).MatchString(rule) {
				t.Errorf("%s: %s must not carry a project label", name, alert)
			}
			if !namePattern.MatchString(alert) {
				t.Errorf("%s: %s does not match the name route %s", name, alert, namePattern)
			}
		}
	}
	if total < 20 {
		t.Errorf("found only %d platform rules", total)
	}
}

func TestReconcileAlertRoutingSkips(t *testing.T) {
	state.SetPath(filepath.Join(t.TempDir(), "state"))
	defer state.SetPath(state.DefaultPath)
	// No monitoring, or the full profile (telemetry layers the values): nothing to run.
	if err := ReconcileAlertRouting(&config.Config{InstallMonitoring: false}); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileAlertRouting(&config.Config{InstallMonitoring: true, Profile: config.ProfileFull}); err != nil {
		t.Fatal(err)
	}
	// Already applied: the marker makes upgrades idempotent without touching Helm.
	if err := state.MarkDone(AlertRoutingMarker); err != nil {
		t.Fatal(err)
	}
	if err := ReconcileAlertRouting(&config.Config{InstallMonitoring: true}); err != nil {
		t.Fatal(err)
	}
}
