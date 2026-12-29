package components

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"

	"github.com/fatih/color"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/state"
)

// alertRoutingValues routes platform alerts (backups, WAL archiving, Longhorn,
// telemetry disks; no `project` label) from Alertmanager to the platform API
// webhook. Layered on every kube-prometheus-stack install and upgrade.
const alertRoutingValues = "alertmanager-routing-values.yaml"

// AlertRoutingMarker records that the routing values reached the
// kube-prometheus release. Bump the suffix when the values file changes so
// `platformctl upgrade` re-applies it on standard installs.
const AlertRoutingMarker = "alert-routing-v1"

// alertmanagerWebhookToken is the bearer token the platform API accepts on
// /api/alerting/alertmanager/webhook. It matches alertmanagerWebhookToken in
// platform/api/src/lib/alerting-k8s.ts: HMAC-SHA256 of a fixed label, keyed by
// SECRETS_ENCRYPTION_KEY (JWT_SECRET when that is unset), hex encoded.
func alertmanagerWebhookToken(cfg *config.Config) string {
	key := cfg.SecretsEncryptionKey
	if key == "" {
		key = cfg.JWTSecret
	}
	if key == "" {
		return ""
	}
	m := hmac.New(sha256.New, []byte(key))
	m.Write([]byte("platform-alertmanager-webhook-v1"))
	return hex.EncodeToString(m.Sum(nil))
}

// ReconcileAlertRouting applies the platform alert routing to an existing
// kube-prometheus release (standard profile; the full profile re-applies it
// with telemetry on every upgrade). Idempotent: Helm only reloads the
// Alertmanager configuration, and the marker skips later runs.
func ReconcileAlertRouting(cfg *config.Config) error {
	if !cfg.InstallMonitoring || FullTelemetry(cfg) {
		return nil
	}
	if state.IsDone(AlertRoutingMarker) {
		color.Green("  ✓ Platform alert routing already applied")
		return nil
	}
	color.Cyan("\n  ■ Routing platform alerts to the platform API...")
	if err := helmReapplyValues(cfg, "kube-prometheus", "monitoring", "kube-prometheus-stack", alertRoutingValues); err != nil {
		return err
	}
	color.Green("  ✓ Platform alerts routed to the platform API")
	return state.MarkDone(AlertRoutingMarker)
}
