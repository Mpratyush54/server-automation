package components

import (
	"encoding/json"
	"fmt"
	"io"
	"os"
	"strconv"
	"strings"
	"sync"

	"github.com/fatih/color"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/installlog"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/manifests"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/shell"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/state"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/versions"
)

// chart returns the pinned chart reference for `helm upgrade --install` /
// `helm template` (a cached local tarball when available).
func chart(name string) string { return versions.Get(name).Ref() }

// helmLockHelper clears stuck Helm release secrets (pending-install/upgrade/rollback)
// so re-provision can continue after an interrupted helm --wait.
const helmLockHelper = `
clear_helm_lock() {
  local release="$1" ns="$2"
  kubectl -n "$ns" get secrets -l "owner=helm,name=${release}" -o jsonpath='{range .items[*]}{.metadata.name}{"\t"}{.metadata.labels.status}{"\n"}{end}' 2>/dev/null \
  | while IFS="$(printf '\t')" read -r name status; do
      case "$status" in
        pending-install|pending-upgrade|pending-rollback)
          echo "Clearing stuck Helm lock: $name ($status)"
          kubectl -n "$ns" delete secret "$name" --ignore-not-found
          ;;
      esac
    done
}
`

// helmLockClear returns shell that clears the lock an interrupted run left on
// release in ns (a pending-install/upgrade/rollback release secret). Every
// `helm upgrade --install` runs it first: a provision killed mid-step (SIGTERM,
// power loss, an API reset while servers join) otherwise fails every later run
// with "another operation (install/upgrade/rollback) is in progress". The
// installer holds its global lock, so no live Helm operation owns the release.
func helmLockClear(release, ns string) string {
	return helmLockHelper + fmt.Sprintf("if kubectl get namespace %s >/dev/null 2>&1; then clear_helm_lock %s %s; fi\n",
		shellQuote(ns), shellQuote(release), shellQuote(ns))
}

// clearStuckHelmRelease is helmLockClear for installs that run helm directly
// (an argv, not a script). A variable so tests can record the calls.
var clearStuckHelmRelease = func(release, ns string) {
	_ = shell.RunBash(helmLockClear(release, ns))
}

// monitoringLockClear clears interrupted Loki and kube-prometheus releases; both
// install concurrently in one script.
func monitoringLockClear() string {
	return helmLockClear("loki", "monitoring") + helmLockClear("kube-prometheus", "monitoring")
}

// certManagerInstallScript installs or repairs the cert-manager release.
func certManagerInstallScript() string {
	return helmLockClear("cert-manager", "cert-manager") + `helm upgrade --install cert-manager ` + chart("cert-manager") + ` \
			--namespace cert-manager --create-namespace \
			--set installCRDs=true --wait --timeout 5m`
}

type Component struct {
	Name        string
	Description string
	Install     func(cfg *config.Config) error
}

func All() []Component {
	return []Component{
		{"longhorn", "Longhorn replicated block storage (ha profile; default StorageClass)", InstallLonghorn},
		{"longhorn-monitoring", "Longhorn ServiceMonitor and volume alerts (ha profile + monitoring)", InstallLonghornMonitoring},
		{"ingress-nginx", "Kubernetes Ingress Controller", InstallIngressNginx},
		{"cert-manager", "Let's Encrypt certificate management", InstallCertManager},
		{"postgresql", "PostgreSQL database (CloudNativePG cluster; Bitnami release on installs not yet migrated)", InstallPostgreSQL},
		{"postgresql-backup", "PostgreSQL WAL archiving and daily base backups to the backup target (CloudNativePG)", InstallPostgresBackup},
		{"postgresql-monitoring", "PostgreSQL PodMonitor and alerts (CloudNativePG + monitoring)", InstallPostgresMonitoring},
		{"mongodb", "MongoDB database", InstallMongoDB},
		{"redis", "Redis cache", InstallRedis},
		{"minio", "S3-compatible object storage", InstallMinIO},
		{"argocd", "ArgoCD GitOps", InstallArgoCD},
		{"monitoring", "Grafana + Prometheus + Loki", InstallMonitoring},
		{"alert-routing", "Route platform alerts (backups, WAL archiving, Longhorn, disks) from Alertmanager to the platform API", ReconcileAlertRouting},
		{"telemetry", "Full profile telemetry backends and collector", InstallTelemetry},
		{"registry-gc", "Collect unreferenced registry blobs during a maintenance window", InstallRegistryGC},
		{"builds", "Source builds and authenticated S3 registry (opt-in)", InstallBuilds},
		{"synthetics", "Synthetic monitoring namespace, egress policies and API RBAC (full profile)", InstallSynthetics},
		{"keda", "Request autoscaling and preview activation (full profile, opt-in)", InstallKEDA},
		{"ingress-metrics", "Prometheus scrape of ingress-nginx metrics (monitoring)", InstallIngressMetrics},
		{"oauth2-proxy", "OAuth2 authentication proxy", InstallOAuthProxy},
		{"portainer", "Container management UI (subdomain + Platform SSO)", InstallPortainer},
		{"platform", "Platform API + Portal", InstallPlatform},
		{"storage-scoped", "Bucket-scoped MinIO credentials for the API (after platform)", SetupBundledStorage},
		{"ingress", "Create the Ingresses early so the TLS certificate issues during install", InstallIngress},
		{"routing", "Ingress: ArgoCD /argocd, Grafana /grafana, Portainer subdomain+SSO", InstallRouting},
		{"auto-update", "Image auto-update CronJob (AUTO_UPDATE) and daily patch upgrades (AUTO_UPGRADE)", InstallAutoUpdate},
		{"kyverno", "Admission policies (image signature verify; full profile + INSTALL_KYVERNO)", InstallKyverno},
	}
}

func Find(name string) *Component {
	for _, c := range All() {
		if c.Name == name {
			return &c
		}
	}
	return nil
}

// platformNamespaces are the namespaces provision creates. The storage
// namespace only holds the bundled MinIO, so it is left out with
// OBJECT_STORAGE_MODE=external. Nothing is ever deleted here: an install that
// switched from bundled to external keeps its storage namespace and data.
func platformNamespaces(cfg *config.Config) []string {
	nss := []string{"platform", "databases", "monitoring"}
	if !cfg.ObjectStorageExternal() {
		nss = append(nss, "storage")
	}
	return append(nss, "argocd", "portainer", "cert-manager", "ingress-nginx", "oauth2-proxy")
}

func Namespace(cfg *config.Config) error {
	if state.IsDone("namespaces") {
		color.Green("  ✓ Namespaces already created")
		return nil
	}
	color.Cyan("\n  ■ Creating namespaces...")
	for _, ns := range platformNamespaces(cfg) {
		if err := shell.RunBash(fmt.Sprintf(
			`kubectl create namespace %s --dry-run=client -o yaml | kubectl apply -f -`, ns)); err != nil {
			return err
		}
	}
	color.Green("  ✓ Namespaces created")
	return state.MarkDone("namespaces")
}

func readManifest(name string) string {
	data, err := manifests.Read(name)
	if err != nil {
		color.Yellow("  ⚠ Manifest %s not found", name)
		return ""
	}
	return string(data)
}

// internalOIDC is the in-cluster base URL SSO clients use for server-to-server
// OIDC calls (token, userinfo, jwks), so SSO never depends on the public TLS
// certificate. Only the browser-facing authorize URL uses the public domain.
const internalOIDC = "http://platform-api.platform.svc.cluster.local:3000/api/oauth"

func writeTemplatedManifest(name string, cfg *config.Config, dest string) error {
	vals := readManifest(name)
	if vals == "" {
		return fmt.Errorf("%s manifest not found", name)
	}
	domain := cfg.Domain
	r := strings.NewReplacer(
		"{{DOMAIN}}", domain,
		"{{BASEHREF}}", "/argocd",
		"{{ARGOCD_URL}}", "https://"+domain+"/argocd",
		"{{OIDC_INTERNAL}}", internalOIDC,
		"{{OIDC_SECRET_GRAFANA}}", cfg.OIDCSecretGrafana,
		"{{OIDC_SECRET_ARGOCD}}", cfg.OIDCSecretArgoCD,
		"{{OIDC_SECRET_OAUTH2_PROXY}}", cfg.OIDCSecretOAuth2Proxy,
		"{{OIDC_SECRET_MINIO}}", cfg.OIDCSecretMinio,
		"{{ALERTMANAGER_WEBHOOK_TOKEN}}", alertmanagerWebhookToken(cfg),
	)
	// Values files can carry client secrets: keep them private.
	return os.WriteFile(dest, []byte(r.Replace(vals)), 0600)
}

func doneOrSkip(step, label string) bool {
	if state.IsDone(step) {
		color.Green("  ✓ %s already done", label)
		return true
	}
	return false
}

func InstallIngressNginx(cfg *config.Config) error {
	// Reconcile security defaults on existing installations too.
	color.Cyan("\n  ■ Installing ingress-nginx...")
	// allowSnippetAnnotations is required so portal iframes can hide
	// X-Frame-Options / CSP from ArgoCD/Grafana/Portainer backends.
	// Disable HSTS includeSubDomains so project hosts like
	// {app}.{ip}.sslip.io are not force-HTTPS'd with the default fake cert
	// before their own Let's Encrypt Ingress exists.
	err := helmValues("ingress-nginx", "ingress-nginx", "ingress-nginx", IngressSecurityValues(cfg), "--wait", "--timeout", "10m")
	if err != nil {
		return err
	}
	color.Green("  ✓ ingress-nginx installed")
	return state.MarkDone("ingress")
}

func InstallCertManager(cfg *config.Config) error {
	if doneOrSkip("cert-manager", "cert-manager") {
		return nil
	}
	color.Cyan("\n  ■ Installing cert-manager...")
	if err := shell.RunBash(certManagerInstallScript()); err != nil {
		return err
	}
	// Let's Encrypt + internal-CA fallback issuers; an unusable contact email
	// is dropped instead of breaking ACME registration.
	if err := EnsureIssuers(cfg); err != nil {
		return err
	}
	color.Green("  ✓ cert-manager installed")
	return state.MarkDone("cert-manager")
}

func InstallPostgreSQL(cfg *config.Config) error {
	if PostgresUsesCNPG(cfg) {
		// Every fresh install (all profiles) runs CloudNativePG, so WAL
		// archiving and point-in-time recovery work everywhere (#186).
		return installPostgresCNPG(cfg)
	}
	return postgresqlRelease(cfg).reconcile("--wait", "--timeout", "10m")
}

func InstallMongoDB(cfg *config.Config) error {
	if err := checkHAMigration(cfg, "mongodb"); err != nil {
		return err
	}
	return installHADatastore(cfg, mongodbRelease(cfg), "mongodb-0")
}

func InstallRedis(cfg *config.Config) error {
	if err := checkHAMigration(cfg, "redis"); err != nil {
		return err
	}
	return installHADatastore(cfg, redisRelease(cfg), "redis-node-0")
}

func InstallMinIO(cfg *config.Config) error {
	if cfg.ObjectStorageExternal() {
		return nil
	}
	if err := checkHAMigration(cfg, "minio"); err != nil {
		return err
	}
	if doneOrSkip("minio", "MinIO") {
		return nil
	}
	color.Cyan("\n  ■ Installing MinIO...")
	if cfg.InstallCertManager {
		// Its OpenID sign-in must trust the internal CA from the first start
		// (see minio_ca.go); provision runs this step after cert-manager.
		prepareMinioCA()
	}
	tmpFile, err := temporaryManifest("minio-values.yaml", cfg)
	if err != nil {
		return err
	}
	defer os.Remove(tmpFile)

	persistSize := minioPersistSize(cfg)
	err = helmValues("minio", "minio", "storage", minioInstallValues(cfg), minioHelmArgs(cfg, tmpFile, persistSize)...)
	if err != nil {
		return err
	}
	color.Green("  ✓ MinIO installed")
	return state.MarkDone("minio")
}

// minioHelmArgs are the MinIO helm flags besides the values map. The chart only
// creates defaultBuckets in standalone mode and refuses the value in distributed
// mode (ha); there the storage-scoped step creates the buckets.
func minioHelmArgs(cfg *config.Config, valuesFile, persistSize string) []string {
	args := []string{"-f", valuesFile, "--set", "persistence.size=" + persistSize, "--set", "image.repository=bitnamilegacy/minio", "--set", "console.image.repository=bitnamilegacy/minio-object-browser"}
	if !cfg.IsHA() {
		args = append(args, "--set", `defaultBuckets=platform-backups\,platform-logs\,platform-uploads`)
	}
	return append(args, "--wait", "--timeout", "10m")
}

func InstallArgoCD(cfg *config.Config) error {
	if state.IsDone("argocd") && argocdLooksHealthy() {
		color.Green("  ✓ ArgoCD already done")
		_ = patchArgoCDSubpath(cfg)
		return nil
	}
	_ = state.MarkInProgress("argocd")
	color.Cyan("\n  ■ Installing ArgoCD (path /argocd)...")
	tmpFile, err := temporaryManifest("argocd-values.yaml", cfg)
	if err != nil {
		return err
	}
	defer os.Remove(tmpFile)

	err = shell.RunBash(argocdInstallScript(tmpFile, chart("argo-cd")))
	if err != nil {
		return err
	}
	_ = patchArgoCDSubpath(cfg)
	color.Green("  ✓ ArgoCD installed (/argocd subpath)")
	_ = state.MarkDone("argocd")
	return nil
}

// argocdInstallScript installs or repairs the Argo CD release. A provision
// interrupted during the Helm step (for example when servers join mid-install
// and the API server briefly resets) can leave the release pending-install or
// pending-upgrade; the lock is cleared first, as for the other Helm steps, so a
// re-run continues instead of failing with "another operation is in progress".
func argocdInstallScript(valuesFile, chartRef string) string {
	return fmt.Sprintf(`
		set -euo pipefail
		export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
		ARGO_CHART="%[2]s"
`+helmLockHelper+`
		if kubectl get namespace argocd >/dev/null 2>&1; then clear_helm_lock argocd argocd; fi

		reset_argocd() {
		  echo "Resetting ArgoCD for clean Helm install..."
		  helm uninstall argocd -n argocd --wait --timeout 3m 2>/dev/null || true
		  kubectl delete namespace argocd --wait=true --timeout=180s 2>/dev/null || true
		  for i in $(seq 1 90); do
		    kubectl get ns argocd >/dev/null 2>&1 || break
		    sleep 2
		  done
		  if kubectl get ns argocd >/dev/null 2>&1; then
		    echo "Forcing removal of stuck argocd namespace finalizers..."
		    kubectl get ns argocd -o json | python3 -c '
import json,sys
d=json.load(sys.stdin)
d.setdefault("spec",{})["finalizers"]=[]
json.dump(d,sys.stdout)
' | kubectl replace --raw /api/v1/namespaces/argocd/finalize -f - 2>/dev/null || true
		    for i in $(seq 1 30); do
		      kubectl get ns argocd >/dev/null 2>&1 || break
		      sleep 2
		    done
		  fi
		  kubectl get clusterrole,clusterrolebinding -o name 2>/dev/null \
		    | grep -E 'argocd|argo-cd' \
		    | xargs -r kubectl delete --ignore-not-found 2>/dev/null || true
		  kubectl create namespace argocd
		}

		apply_argocd_crds() {
		  # One render of the pinned (usually cached) chart for both CRDs.
		  helm template argocd $ARGO_CHART \
		    --set crds.install=true \
		    --show-only templates/crds/crd-application.yaml \
		    --show-only templates/crds/crd-appproject.yaml \
		    | kubectl apply --server-side --force-conflicts -f -
		}

		helm_install_argocd() {
		  helm upgrade --install argocd $ARGO_CHART \
		    --namespace argocd \
		    --create-namespace \
		    -f %[1]s \
		    --set crds.install=false \
		    --set applicationSet.enabled=false \
		    --set applicationSet.replicas=0 \
		    --set notifications.enabled=false \
		    --set dex.enabled=false \
		    --wait --timeout 10m
		}

		argocd_healthy() {
		  helm status argocd -n argocd >/dev/null 2>&1 \
		    && kubectl -n argocd get deploy argocd-server >/dev/null 2>&1 \
		    && kubectl -n argocd get configmap argocd-cm >/dev/null 2>&1
		}

		if argocd_healthy; then
		  if ! helm_install_argocd; then
		    echo "ArgoCD Helm upgrade failed — self-healing with clean reinstall"
		    reset_argocd
		    apply_argocd_crds
		    helm_install_argocd
		  fi
		elif ! kubectl get ns argocd >/dev/null 2>&1 || [[ -z "$(kubectl -n argocd get all -o name 2>/dev/null)" ]]; then
		  # Fresh server (or empty namespace): nothing to reset.
		  apply_argocd_crds
		  helm_install_argocd
		else
		  reset_argocd
		  apply_argocd_crds
		  helm_install_argocd
		fi

		if ! argocd_healthy; then
		  echo "ArgoCD install finished but argocd-server/argocd-cm missing — retrying clean install" >&2
		  reset_argocd
		  apply_argocd_crds
		  helm_install_argocd
		fi
		argocd_healthy
	`, valuesFile, chartRef)
}

func argocdLooksHealthy() bool {
	out, err := shell.OutputBash(`
		export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
		helm status argocd -n argocd >/dev/null 2>&1 \
		  && kubectl -n argocd get deploy argocd-server >/dev/null 2>&1 \
		  && kubectl -n argocd get configmap argocd-cm >/dev/null 2>&1
	`)
	_ = out
	return err == nil
}

func patchArgoCDSubpath(cfg *config.Config) error {
	if cfg.Domain == "" {
		return nil
	}
	return shell.RunBash(fmt.Sprintf(`
		export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
		kubectl -n argocd create configmap argocd-cmd-params-cm \
		  --from-literal=server.rootpath=/argocd \
		  --from-literal=server.basehref=/argocd \
		  --from-literal=server.insecure=true \
		  --dry-run=client -o yaml | kubectl apply -f - >/dev/null 2>&1 || true
		kubectl -n argocd patch configmap argocd-cm --type merge -p '{"data":{"url":"https://%s/argocd","server.basehref":"/argocd","server.rootpath":"/argocd"}}' >/dev/null 2>&1 || true
	`, cfg.Domain))
}

func InstallMonitoring(cfg *config.Config) error {
	if !cfg.InstallMonitoring {
		return nil
	}
	if FullTelemetry(cfg) {
		return nil
	} // installed after platform by telemetry

	if doneOrSkip("monitoring", "monitoring") {
		return nil
	}
	color.Cyan("\n  ■ Installing monitoring stack...")
	tmpFile, err := temporaryManifest("grafana-values.yaml", cfg)
	if err != nil {
		return err
	}
	defer os.Remove(tmpFile)
	routingFile, err := temporaryManifest(alertRoutingValues, cfg)
	if err != nil {
		return err
	}
	defer os.Remove(routingFile)

	secretFile, cleanup, err := privateJSON(map[string]any{"grafana": map[string]string{"adminPassword": cfg.GrafanaPassword}})
	if err != nil {
		return err
	}
	defer cleanup()
	err = shell.RunBash(monitoringLockClear() + fmt.Sprintf(`
		set -uo pipefail
		# Loki is independent of kube-prometheus-stack: install both concurrently.
		# No --wait: nothing later needs the monitoring pods ready (routing only
		# creates the Grafana Ingress), so Grafana and Prometheus finish starting
		# while the rest of the platform installs. Waiting cost ~2 minutes.
		# Loki must not claim the default datasource: Grafana refuses to start when
		# two datasources are marked default (the kube-prometheus datasource already is).
		mkdir -p -m 700 /var/log/platformctl
		helm upgrade --install loki %[3]s \
			--namespace monitoring --create-namespace \
			--set grafana.enabled=false \
			--set prometheus.enabled=false \
			--set loki.isDefault=false \
			--timeout 10m > /var/log/platformctl/loki-install.log 2>&1 &
		loki_pid=$!
		helm upgrade --install kube-prometheus %[4]s \
			--namespace monitoring --create-namespace \
			-f %[1]s \
			-f %[5]s \
			-f %[2]s \
			--set grafana.assertNoLeakedSecrets=false \
			--set prometheus.prometheusSpec.retention=30d \
			--timeout 10m
		rc=$?
		wait "$loki_pid" || { echo "WARN: loki install failed (non-fatal):"; tail -20 /var/log/platformctl/loki-install.log; }
		exit $rc
	`, shellQuote(tmpFile), shellQuote(secretFile), chart("loki-stack"), chart("kube-prometheus-stack"), shellQuote(routingFile)))
	if err != nil {
		return err
	}
	color.Green("  ✓ Monitoring stack installed")
	if err := state.MarkDone(AlertRoutingMarker); err != nil {
		return err
	}
	return state.MarkDone("monitoring")
}

func InstallOAuthProxy(cfg *config.Config) error {
	if doneOrSkip("oauth2-proxy", "oauth2-proxy") {
		return nil
	}
	_ = state.MarkInProgress("oauth2-proxy")
	color.Cyan("\n  ■ Installing oauth2-proxy...")
	tmpFile, err := temporaryManifest("oauth2-proxy-values.yaml", cfg)
	if err != nil {
		color.Yellow("  ⚠ oauth2-proxy values missing — skipping")
		return nil
	}
	// oauth2-proxy requires cookie secret of exactly 16 or 32 bytes.
	cookie := cfg.WebhookSecret
	if len(cookie) < 16 {
		cookie = cfg.JWTSecret
	}
	if len(cookie) < 16 {
		cookie = "platform-oauth2-cookie" // 22 chars — pad below
	}
	for len(cookie) < 16 {
		cookie += "0"
	}
	if len(cookie) > 16 && len(cookie) < 32 {
		cookie = cookie[:16]
	}
	if len(cookie) > 32 {
		cookie = cookie[:32]
	}
	data, _ := os.ReadFile(tmpFile)
	_ = os.WriteFile(tmpFile, []byte(strings.ReplaceAll(string(data), "REPLACE_COOKIE_SECRET", cookie)), 0644)
	defer os.Remove(tmpFile)

	err = shell.RunBash(fmt.Sprintf(`
		set -euo pipefail
		export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
		%s
		clear_helm_lock oauth2-proxy oauth2-proxy
		if ! helm upgrade --install oauth2-proxy %[3]s \
			--namespace oauth2-proxy --create-namespace \
			-f %[2]s \
			--wait --timeout 5m; then
		  echo "oauth2-proxy upgrade failed — clearing lock and retrying"
		  clear_helm_lock oauth2-proxy oauth2-proxy
		  helm upgrade --install oauth2-proxy %[3]s \
			--namespace oauth2-proxy --create-namespace \
			-f %[2]s \
			--wait --timeout 5m
		fi
	`, helmLockHelper, tmpFile, chart("oauth2-proxy")))
	if err != nil {
		color.Yellow("  ⚠ oauth2-proxy install failed (non-fatal): %v", err)
		return nil
	}
	color.Green("  ✓ oauth2-proxy installed")
	return state.MarkDone("oauth2-proxy")
}

func InstallPortainer(cfg *config.Config) error {
	if cfg.ResetPortainer {
		if err := shell.Run("kubectl", "-n", "portainer", "delete", "deployment", "portainer", "--ignore-not-found", "--wait=true"); err != nil {
			return err
		}
		if err := shell.Run("kubectl", "-n", "portainer", "delete", "pvc", "portainer", "--ignore-not-found", "--wait=true"); err != nil {
			return err
		}
		if err := state.Clear("portainer"); err != nil {
			return err
		}
		if err := state.Clear("portainer-sso"); err != nil {
			return err
		}
	}
	if doneOrSkip("portainer", "Portainer") {
		return nil
	}
	_ = state.MarkInProgress("portainer")
	// Guarantees on every install/reinstall:
	//  1. Admin is pre-seeded (no "create administrator" wizard)
	//  2. Platform OAuth/SSO is enabled (SSO button on login page)
	//  3. Portainer is only reachable on portainer.<domain> (path /portainer redirects)
	color.Cyan("\n  ■ Installing Portainer...")
	pass := cfg.PortainerPassword
	if pass == "" {
		pass = cfg.AdminPassword
	}
	if len(pass) < 12 {
		return fmt.Errorf("Portainer admin password must be at least 12 characters (set PORTAINER_ADMIN_PASSWORD or ADMIN_PASSWORD)")
	}
	if cfg.Domain == "" {
		return fmt.Errorf("DOMAIN is empty — required for Portainer SSO redirect URI")
	}
	tmpFile, err := temporaryManifest("portainer-values.yaml", cfg)
	if err != nil {
		return err
	}
	defer os.Remove(tmpFile)

	if err := shell.RunBash(`set -euo pipefail; kubectl create namespace portainer --dry-run=client -o yaml | kubectl apply -f -`); err != nil {
		return err
	}
	if err := applySecret("portainer", "portainer-admin-password", map[string]string{"password": pass}); err != nil {
		return err
	}
	if err := shell.RunBash(fmt.Sprintf(`
		set -euo pipefail
		export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
		%[1]s
		kubectl create namespace portainer --dry-run=client -o yaml | kubectl apply -f -
		clear_helm_lock portainer portainer
		helm_install_portainer() {
		  helm upgrade --install portainer %[3]s \
			--namespace portainer --create-namespace \
			-f %[2]s \
			--set service.type=ClusterIP \
			--set ingress.enabled=false \
			--set adminPassword.existingSecret=portainer-admin-password \
			--set persistence.size=%[4]s \
			--set 'feature.flags[0]=--no-setup-token' \
			--wait --timeout 5m
		}
		helm_install_portainer
		kubectl rollout status deploy/portainer -n portainer --timeout=180s
	`, helmLockHelper, tmpFile, chart("portainer"), shellQuote(portainerPersistSize()))); err != nil {
		return err
	}

	if err := ensurePortainerAdminAndSSO(cfg, pass); err != nil {
		return err
	} else {
		// Lets InstallRouting skip a second SSO pass when this one succeeded.
		_ = state.MarkDone("portainer-sso")
	}
	color.Green("  ✓ Portainer installed (https://portainer.%s — Platform SSO)", cfg.Domain)
	_ = state.MarkDone("portainer")
	return nil
}

// ensurePortainerAdminAndSSO logs in without modifying persistent storage
// and configures Platform OAuth so the SSO button always appears.
func ensurePortainerAdminAndSSO(cfg *config.Config, pass string) error {
	// Portainer's own client secret (registered with the API via OIDC_CLIENTS).
	oauthSecret := cfg.OIDCSecretPortainer
	domain := cfg.Domain
	authFile, authCleanup, err := privateJSON(map[string]string{"username": "admin", "password": pass})
	if err != nil {
		return err
	}
	defer authCleanup()
	authBody := shellQuote("@" + authFile)
	settingsJSON := fmt.Sprintf(`{
  "AuthenticationMethod": 3,
  "OAuthSettings": {
    "ClientID": "portainer",
    "ClientSecret": %q,
    "AccessTokenURI": "%[2]s/token",
    "AuthorizationURI": "https://%[3]s/api/oauth/authorize",
    "ResourceURI": "%[2]s/userinfo",
    "RedirectURI": "https://portainer.%[3]s/",
    "UserIdentifier": "email",
    "Scopes": "openid profile email groups",
    "OAuthAutoCreateUsers": true,
    "DefaultTeamID": 0,
    "SSO": true,
    "LogoutURI": "",
    "AuthStyle": 1
  }
}`, oauthSecret, internalOIDC, domain)
	settingsFile, settingsCleanup, err := privateFile([]byte(settingsJSON))
	if err != nil {
		return err
	}
	defer settingsCleanup()
	settingsBody := shellQuote("@" + settingsFile)

	return shell.RunBash(fmt.Sprintf(`
set -euo pipefail
export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
CURL=(curl -sk --connect-timeout 5 --max-time 20)

portainer_base() {
  local ip
  ip="$(kubectl -n portainer get svc portainer -o jsonpath='{.spec.clusterIP}' 2>/dev/null || true)"
  if [[ -n "$ip" ]]; then
    echo "http://${ip}:9000"
    return
  fi
  echo "https://portainer.%s"
}

wait_ready() {
  local base="$1"
  local i
  for i in $(seq 1 24); do
    "${CURL[@]}" -f "$base/api/system/status" >/dev/null 2>&1 && return 0
    sleep 5
  done
  return 1
}

login() {
  local base="$1"
  "${CURL[@]}" -X POST "$base/api/auth" \
    -H 'Content-Type: application/json' \
    -d %s | grep -o '"jwt":"[^"]*"' | cut -d'"' -f4 || true
}

configure_sso() {
  local base="$1" token="$2"
  "${CURL[@]}" -X PUT "$base/api/settings" \
    -H "Authorization: Bearer $token" \
    -H 'Content-Type: application/json' \
    -d %s >/dev/null
  local method
  method="$("${CURL[@]}" "$base/api/settings/public" | grep -o '"AuthenticationMethod":[0-9]*' | head -1 | cut -d: -f2 || true)"
  if [[ "$method" != "3" ]]; then
    echo "Portainer AuthenticationMethod=$method (want 3=OAuth)" >&2
    return 1
  fi
  echo "Portainer SSO OK (AuthenticationMethod=3) via $base"
}

BASE="$(portainer_base)"
wait_ready "$BASE" || { echo "Portainer API not ready at $BASE" >&2; exit 1; }

TOKEN="$(login "$BASE")"
if [[ -z "$TOKEN" ]]; then
  echo "Portainer admin login failed. Check credentials/connectivity; to wipe Portainer data explicitly run: platformctl install portainer --reset" >&2
  exit 1
fi

configure_sso "$BASE" "$TOKEN"
`, domain, authBody, settingsBody))
}

// pullPlatformImages pulls API + portal in parallel. With force=false images
// already in containerd are skipped (provision); force=true re-pulls so a moved
// tag such as :latest is refreshed (update).
func pullPlatformImages(cfg *config.Config, force bool) error {
	apiImg := fmt.Sprintf("%s/platform-api:%s", cfg.ImageRegistry, cfg.ImageTag)
	portalImg := fmt.Sprintf("%s/platform-portal:%s", cfg.ImageRegistry, cfg.ImageTag)
	color.Cyan("  ■ Pulling pre-built images from registry...")
	color.Cyan("    %s", apiImg)
	color.Cyan("    %s", portalImg)

	// GHCR credentials (if any) come from /etc/rancher/k3s/registries.yaml,
	// written before k3s starts — that is what containerd/crictl read.
	imgs := []string{apiImg, portalImg}
	errs := make([]error, len(imgs))
	var wg sync.WaitGroup
	for i, img := range imgs {
		wg.Add(1)
		go func(i int, img string) {
			defer wg.Done()
			skip := ""
			if !force {
				skip = fmt.Sprintf("k3s crictl inspecti %s >/dev/null 2>&1 && exit 0", shellQuote(img))
			}
			errs[i] = shell.RunBash(fmt.Sprintf(`
				%[2]s
				for i in 1 2 3; do
				  k3s crictl pull %[1]s && exit 0
				  sleep 5
				done
				exit 1
			`, shellQuote(img), skip))
		}(i, img)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			return fmt.Errorf("failed to pull %s: %w (is the package public on GHCR, or GITHUB_TOKEN set?)", imgs[i], err)
		}
	}
	return nil
}

func shellQuote(s string) string {
	return "'" + strings.ReplaceAll(s, "'", `'\''`) + "'"
}

// apiReplicas is the platform-api replica count (at least 1).
func apiReplicas(cfg *config.Config) int {
	if cfg.APIReplicas < 1 {
		return 1
	}
	return cfg.APIReplicas
}

// apiAffinityYAML spreads platform-api replicas across nodes in the ha profile
// (#53) so losing one node keeps the API serving. It is a preference, not a
// requirement: a cluster that is still joining nodes schedules both replicas
// on the first server. Single-node profiles render nothing (manifest unchanged).
func apiAffinityYAML(cfg *config.Config) string {
	return spreadAffinityYAML(cfg, "platform-api")
}

// rolloutStrategy for the API and portal Deployments. One replica surges (a
// new pod is ready before the old one stops). With two or more, one old pod
// stops first and its replacement starts in the space it freed: the spread
// constraint below counts each ReplicaSet revision separately
// (pod-template-hash), so on 2-vCPU ha servers (90%+ of CPU requested) the
// surge pod found no node and the rollout hung with the old pod still running
// (seen on a 3-server cluster). One ready replica keeps serving throughout,
// behind the preStop drain and the readiness gate.
func rolloutStrategy(replicas int) map[string]any {
	if replicas >= 2 {
		return map[string]any{"type": "RollingUpdate", "rollingUpdate": map[string]any{"maxUnavailable": 1, "maxSurge": 0}}
	}
	return map[string]any{"type": "RollingUpdate", "rollingUpdate": map[string]any{"maxUnavailable": 0, "maxSurge": 1}}
}

// rolloutStrategyYAML is rolloutStrategy as Deployment spec lines (2-space indent).
func rolloutStrategyYAML(replicas int) string {
	ru := rolloutStrategy(replicas)["rollingUpdate"].(map[string]any)
	return fmt.Sprintf("  strategy:\n    type: RollingUpdate\n    rollingUpdate:\n      maxUnavailable: %d\n      maxSurge: %d\n", ru["maxUnavailable"], ru["maxSurge"])
}

// spreadAffinityYAML spreads the app's pods across nodes on ha. A topology
// spread constraint with DoNotSchedule never stacks two replicas on one node
// while another node is schedulable, yet still schedules everything on a
// single-node cluster that is still growing (skew is 0 there). Soft pod
// anti-affinity let both API replicas land on one node when CPU was short
// (3-node test), so one node loss took the whole API down.
func spreadAffinityYAML(cfg *config.Config, app string) string {
	if !cfg.IsHA() {
		return ""
	}
	return `      topologySpreadConstraints:
      - maxSkew: 1
        topologyKey: kubernetes.io/hostname
        whenUnsatisfiable: DoNotSchedule
        labelSelector:
          matchLabels:
            app: ` + app + `
        matchLabelKeys:
        - pod-template-hash
`
}

// portalReplicas is 2 on ha (the portal survives a node loss), else 1.
func portalReplicas(cfg *config.Config) int {
	if cfg.IsHA() {
		return 2
	}
	return 1
}

// apiPDBScript applies a PodDisruptionBudget (minAvailable: 1) when the API runs
// more than one replica so node drains keep one pod serving. With a single
// replica a PDB would block drains forever, so any old one is removed.
func apiPDBScript(replicas int) string {
	if replicas < 2 {
		return "kubectl delete pdb platform-api -n platform --ignore-not-found"
	}
	return `kubectl apply -n platform -f - <<'EOF'
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: platform-api
  namespace: platform
spec:
  minAvailable: 1
  selector:
    matchLabels:
      app: platform-api
EOF`
}

// apiRolloutPatch is a strategic-merge patch carrying the #18 rollout settings
// of the InstallPlatform manifest (replicas, rollout strategy, drain grace,
// preStop, readiness on /api/health/ready, liveness on /api/health). `update`
// applies it after the new image is rolled, so an existing install converges
// to the same Deployment as a fresh provision. Never before: an image older
// than this release has no /api/health/ready and would never become ready.
func apiRolloutPatch(replicas int) string {
	probe := func(path string, initial, period int) map[string]any {
		return map[string]any{
			"httpGet":             map[string]any{"path": path, "port": 3000},
			"initialDelaySeconds": initial, "periodSeconds": period,
			"timeoutSeconds": 3, "failureThreshold": 3,
		}
	}
	patch := map[string]any{"spec": map[string]any{
		"replicas": replicas,
		"strategy": rolloutStrategy(replicas),
		"template": map[string]any{"spec": map[string]any{
			"terminationGracePeriodSeconds": 45,
			"containers": []any{map[string]any{
				"name":           "api",
				"lifecycle":      map[string]any{"preStop": map[string]any{"exec": map[string]any{"command": []string{"sleep", "10"}}}},
				"readinessProbe": probe("/api/health/ready", 5, 5),
				"livenessProbe":  probe("/api/health", 30, 20),
			}},
		}},
	}}
	b, _ := json.Marshal(patch)
	return string(b)
}

// reconcileAPIRollout applies apiRolloutPatch and the matching PDB to the live
// platform-api Deployment and waits for the rollout.
func reconcileAPIRollout(cfg *config.Config) error {
	replicas := apiReplicas(cfg)
	return shell.RunBash(`set -euo pipefail
export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
kubectl -n platform patch deployment platform-api --type strategic -p ` + shellQuote(apiRolloutPatch(replicas)) + ` >/dev/null
` + apiPDBScript(replicas) + `
kubectl -n platform rollout status deployment/platform-api --timeout=300s
`)
}

// deploymentReadyCheck succeeds when every desired replica of the deployment is ready.
// daemonSetReadyCheck succeeds when every scheduled pod of the DaemonSet is ready.
func daemonSetReadyCheck(ns, name string) string {
	return fmt.Sprintf(`k3s kubectl get daemonset -n %s %s -o jsonpath='{.status.numberReady} {.status.desiredNumberScheduled}' 2>/dev/null | awk '$1 != "" && $1 > 0 && $1 == $2 { ok = 1 } END { exit !ok }'`, ns, name)
}

func deploymentReadyCheck(ns, name string) string {
	return fmt.Sprintf(`k3s kubectl get deployment -n %s %s -o jsonpath='{.status.readyReplicas} {.spec.replicas}' 2>/dev/null | awk '$1 != "" && $1 == $2 { ok = 1 } END { exit !ok }'`, ns, name)
}

// platformImages, when set, are the exact (digest-pinned) images InstallPlatform
// deploys instead of <registry>/<name>:<tag>. upgrade sets them to the images
// its transaction verified, so re-applying the platform step afterwards keeps
// digest pins (needed for the next rollback) and does not change the images.
var platformImages struct{ api, portal string }

// UsePlatformImages pins the images InstallPlatform deploys in this process.
func UsePlatformImages(api, portal string) { platformImages.api, platformImages.portal = api, portal }

// platformEnvValues is the platform-env Secret data for InstallPlatform.
func platformEnvValues(cfg *config.Config) map[string]string {
	m := map[string]string{
		"NODE_ENV": "production", "PORT": "3000", "JWT_SECRET": cfg.JWTSecret,
		"SECRETS_ENCRYPTION_KEY": cfg.SecretsEncryptionKey, "PLATFORM_WEBHOOK_SECRET": cfg.WebhookSecret,
		"POSTGRES_HOST": "postgresql.databases", "POSTGRES_PORT": "5432", "POSTGRES_DB": "platform", "POSTGRES_USER": "postgres",
		"REDIS_HOST": "redis-master.databases", "REDIS_PORT": "6379",
		// Telemetry block in /api/sdk/config (#49): on only when the full-profile backend (#37) is installed.
		"PLATFORM_OBSERVABILITY": observabilityFlag(cfg),
		// Usage bandwidth comes from ingress-nginx metrics in Prometheus: monitoring stack only.
		"PLATFORM_MONITORING": monitoringFlag(cfg),
		// Global Loki/Tempo/Pyroscope retention: the API reports it as the logs/traces/profiles default.
		"TELEMETRY_RETENTION_DAYS": cfg.TelemetryRetentionDays,
		"UPLOADS_BUCKET":           "platform-uploads", "BACKUP_BUCKET": "platform-backups",
		"PLATFORM_NAME": cfg.PlatformName, "DOMAIN": cfg.Domain, "ADMIN_EMAIL": cfg.AdminEmail,
		"OIDC_ISSUER": cfg.OIDCIssuer(), "OIDC_CLIENTS": cfg.OIDCClientsJSON(),
		"CORS_ORIGINS": "https://" + cfg.Domain,
	}
	if cfg.ObjectStorageExternal() {
		for k, v := range objectStorageEnvValues(cfg) {
			m[k] = v
		}
	}
	if !cfg.ObjectStorageExternal() {
		m["MINIO_ENDPOINT"] = "http://minio.storage:9000"
		m["MINIO_API_ACCESS_KEY"] = kubeSecretValue("platform", "platform-storage", "MINIO_API_ACCESS_KEY")
		m["MINIO_API_SECRET_KEY"] = kubeSecretValue("platform", "platform-storage", "MINIO_API_SECRET_KEY")
	}
	for k, v := range buildsEnvValues(cfg) {
		m[k] = v
	}
	if cfg.IsHA() {
		m["REDIS_SENTINEL_HOSTS"] = RedisSentinelHosts()
		m["REDIS_SENTINEL_MASTER"] = RedisSentinelMaster
	}
	return m
}

func InstallPlatform(cfg *config.Config) error {
	// Always reconcile security settings on existing installations as well.
	color.Cyan("\n  ■ Deploying Platform API + Portal...")

	if err := verifyPlatformImages(cfg); err != nil {
		return err
	}
	if err := pullPlatformImages(cfg, false); err != nil {
		return err
	}

	apiImg := fmt.Sprintf("%s/platform-api:%s", cfg.ImageRegistry, cfg.ImageTag)
	portalImg := fmt.Sprintf("%s/platform-portal:%s", cfg.ImageRegistry, cfg.ImageTag)
	if platformImages.api != "" && platformImages.portal != "" {
		apiImg, portalImg = platformImages.api, platformImages.portal
	}

	// Credentials (incl. ones the API rotated at runtime) → platform-credentials,
	// OIDC signing key → platform-oidc-signing-key; /etc/platform becomes a
	// root-only break-glass copy. Must run before platform-env is applied so a
	// rotated webhook secret is adopted rather than overwritten.
	if err := MigrateHostState(cfg); err != nil {
		return err
	}
	if err := applySecret("platform", "platform-env", platformEnvValues(cfg)); err != nil {
		return err
	}
	if err := applyAPIRBAC(); err != nil {
		return err
	}
	if err := ReconcileHostOperations(cfg); err != nil {
		return err
	}
	// Backup + platform-api-migrate Job before the API Deployment changes (#17).
	if err := RunAPIMigrations(cfg, apiImg); err != nil {
		return err
	}
	err := shell.RunBash(fmt.Sprintf(`
set -euo pipefail
export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
kubectl delete clusterrolebinding platform-api-admin-binding --ignore-not-found
kubectl apply -n platform -f - <<'EOF'
apiVersion: apps/v1
kind: Deployment
metadata:
  name: platform-api
  namespace: platform
  labels:
    app: platform-api
spec:
  replicas: %[3]d
  # Zero-downtime rollouts (rolloutStrategyYAML): one ready pod always serves.
%[8]s  selector:
    matchLabels:
      app: platform-api
  template:
    metadata:
      labels:
        app: platform-api
    spec:
      serviceAccountName: platform-api
      # preStop sleep (10s) + in-process drain (SHUTDOWN_TIMEOUT_MS, 25s) + margin.
      terminationGracePeriodSeconds: 45
%[5]s      securityContext:
        runAsNonRoot: true
        runAsUser: 1000
        runAsGroup: 1000
        seccompProfile:
          type: RuntimeDefault
      containers:
      - name: api
        image: %[1]s
        securityContext:
          allowPrivilegeEscalation: false
          capabilities:
            drop: ["ALL"]
        imagePullPolicy: IfNotPresent
        ports:
        - containerPort: 3000
        # The release this API runs: Settings > Upgrade and the upgrade banner
        # compare it with the latest release. A new value rolls the pods.
        env:
        - name: PLATFORM_IMAGE_TAG
          value: %[10]s
        # Config and keys come from Secrets only (no node mounts): the pod can
        # be rescheduled to any node. platform-credentials wins on duplicates.
        envFrom:
        - secretRef:
            name: platform-env
        - secretRef:
            name: platform-credentials
        - secretRef:
            name: platform-object-storage
            optional: true
        lifecycle:
          preStop:
            # Keep serving while the endpoint is removed from Services/ingress;
            # SIGTERM then drains in-flight requests (server.ts).
            exec:
              command: ["sleep", "10"]
        readinessProbe:
          # PostgreSQL reachable + not draining (Redis outages must not empty the Service).
          httpGet:
            path: /api/health/ready
            port: 3000
          initialDelaySeconds: 5
          periodSeconds: 5
          timeoutSeconds: 3
          failureThreshold: 3
        livenessProbe:
          # Process only; dependency outages must not restart the API.
          httpGet:
            path: /api/health
            port: 3000
          initialDelaySeconds: 30
          periodSeconds: 20
          timeoutSeconds: 3
          failureThreshold: 3
        resources:
          requests:
            memory: "256Mi"
            cpu: "250m"
          limits:
            memory: "1Gi"
            cpu: "1000m"
---
apiVersion: v1
kind: Service
metadata:
  name: platform-api
  namespace: platform
spec:
  selector:
    app: platform-api
  ports:
  - name: http
    port: 3000
    targetPort: 3000
---
apiVersion: v1
kind: Service
metadata:
  name: api
  namespace: platform
spec:
  selector:
    app: platform-api
  ports:
  - name: http
    port: 3000
    targetPort: 3000
---
apiVersion: apps/v1
kind: Deployment
metadata:
  name: platform-portal
  namespace: platform
  labels:
    app: platform-portal
spec:
  replicas: %[6]d
%[9]s  selector:
    matchLabels:
      app: platform-portal
  template:
    metadata:
      labels:
        app: platform-portal
    spec:
      automountServiceAccountToken: false
%[7]s      securityContext:
        runAsNonRoot: true
        seccompProfile:
          type: RuntimeDefault
      containers:
      - name: portal
        image: %[2]s
        securityContext:
          allowPrivilegeEscalation: false
          capabilities:
            drop: ["ALL"]
        imagePullPolicy: IfNotPresent
        ports:
        - containerPort: 8080
        resources:
          requests:
            memory: "64Mi"
            cpu: "50m"
          limits:
            memory: "256Mi"
            cpu: "200m"
---
apiVersion: v1
kind: Service
metadata:
  name: platform-portal
  namespace: platform
spec:
  selector:
    app: platform-portal
  ports:
  - name: http
    port: 80
    targetPort: 8080

EOF

%[4]s
kubectl wait --for=condition=Available deployment/platform-api -n platform --timeout=300s
kubectl wait --for=condition=Available deployment/platform-portal -n platform --timeout=180s
`, strconv.Quote(apiImg), strconv.Quote(portalImg), apiReplicas(cfg), apiPDBScript(apiReplicas(cfg)),
		apiAffinityYAML(cfg), portalReplicas(cfg), spreadAffinityYAML(cfg, "platform-portal"),
		rolloutStrategyYAML(apiReplicas(cfg)), rolloutStrategyYAML(portalReplicas(cfg)),
		strconv.Quote(cfg.ImageTag),
	))
	if err != nil {
		return err
	}
	if err := stripCredentialKeysFromEnvSecret(); err != nil {
		color.Yellow("  ⚠ %v", err)
	}
	// Ingress/routing is applied once by InstallRouting (runs after platform).
	color.Green("  ✓ Platform deployed")
	return state.MarkDone("platform")
}

// InstallRouting re-applies ingress so ArgoCD (full-page /argocd), Grafana
// (iframe /grafana), and Portainer (subdomain + /portainer redirect) stay correct.
// Also re-applies Portainer SSO in case Portainer was installed before ingress existed.
// InstallIngress creates every Ingress (and the certificate issuers) as soon
// as ingress-nginx and cert-manager run, so cert-manager requests the TLS
// certificate while the databases and the platform are still installing.
// Backends that do not exist yet just answer 503 until they start. Routing
// re-applies the same objects later and then finds the certificate issued:
// waiting for Let's Encrypt at the end cost ~45 s on every install.
func InstallIngress(cfg *config.Config) error {
	color.Cyan("\n  ■ Creating Ingresses early (TLS certificate issues during install)...")
	if cfg.InstallCertManager {
		if err := EnsureIssuers(cfg); err != nil {
			// Not fatal: routing applies the issuers again and handles fallback.
			color.Yellow("  ⚠ certificate issuers: %v (routing will retry)", err)
		}
	}
	if err := ApplyServiceRouting(cfg); err != nil {
		return err
	}
	color.Green("  ✓ Ingresses created")
	return nil
}

func InstallRouting(cfg *config.Config) error {
	if doneOrSkip("routing", "routing") {
		return nil
	}
	_ = state.MarkInProgress("routing")
	color.Cyan("\n  ■ Fixing service routing (ArgoCD / Grafana / Portainer)...")
	if err := ApplyServiceRouting(cfg); err != nil {
		return err
	}
	// Light subpath patch only — never wipe/reinstall ArgoCD during routing.
	if cfg.InstallArgoCD {
		_ = patchArgoCDSubpath(cfg)
	}
	// Grafana subpath/embedding settings are already in grafana-values.yaml at
	// install time — no second kube-prometheus-stack upgrade is needed.

	// Portainer SSO only if the install-time pass did not succeed (non-fatal).
	pass := cfg.PortainerPassword
	if pass == "" {
		pass = cfg.AdminPassword
	}
	// Only once Portainer's own step finished: routing no longer waits for it,
	// and that step configures SSO itself on the first install.
	if cfg.InstallPortainer && state.IsDone("portainer") && !state.IsDone("portainer-sso") && len(pass) >= 12 {
		if err := ensurePortainerAdminAndSSO(cfg, pass); err != nil {
			color.Yellow("  ⚠ Portainer SSO refresh: %v", err)
		} else {
			_ = state.MarkDone("portainer-sso")
		}
	}
	// A valid certificate (Let's Encrypt, or the internal CA as fallback) plus
	// SSO client trust. Failure here is reported, not fatal: `platformctl
	// repair` re-runs it, and the internal-endpoint SSO wiring keeps Grafana,
	// Portainer and oauth2-proxy working regardless.
	if err := EnsureTLS(cfg); err != nil {
		color.Yellow("  ⚠ TLS not ready: %v — run `sudo platformctl repair`", err)
	}
	color.Green("  ✓ Routing applied")
	return state.MarkDone("routing")
}

// ApplyServiceRouting installs ExternalName proxies + platform Ingress.
// ArgoCD: full-page at /argocd (with base-href sub_filter).
// Grafana: iframe at /grafana.
// Portainer: subdomain only — /portainer permanently redirects (no shared-host /api clash).
func ApplyServiceRouting(cfg *config.Config) error {
	if cfg.Domain == "" {
		return fmt.Errorf("DOMAIN is empty — set DOMAIN or ensure /etc/platform/.env exists")
	}
	script := serviceRoutingScript(cfg.Domain)
	if cfg.ObjectStorageExternal() {
		script = externalStorageRoutingScript(script)
	}
	return shell.RunBash(script)
}

// serviceRoutingScript renders the routing script (Services + Ingresses).
func serviceRoutingScript(d string) string {
	// Use __DOMAIN__ + ReplaceAll (not fmt.Sprintf) so nginx /$2 rewrite tokens
	// and quoted heredocs are not mangled by bash set -u or fmt verbs.
	script := strings.ReplaceAll(`
set -euo pipefail
export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"

# Grafana/Portainer iframes need X-Frame-Options stripped; ArgoCD needs base-href fix.
# ingress-nginx 1.12+ blocks snippet annotations unless explicitly allowed.
# InstallIngressNginx already sets both at install; this cheap idempotent patch
# only covers clusters installed by older platformctl versions (no helm upgrade).
kubectl -n ingress-nginx patch configmap ingress-nginx-controller --type merge \
  -p '{"data":{"allow-snippet-annotations":"true","annotations-risk-level":"Critical"}}' >/dev/null || true

kubectl apply -n platform -f - <<'EOF'
apiVersion: v1
kind: Service
metadata:
  name: argocd-proxy
  namespace: platform
spec:
  type: ExternalName
  externalName: argocd-server.argocd.svc.cluster.local
---
apiVersion: v1
kind: Service
metadata:
  name: grafana-proxy
  namespace: platform
spec:
  type: ExternalName
  externalName: kube-prometheus-grafana.monitoring.svc.cluster.local
---
apiVersion: v1
kind: Service
metadata:
  name: portainer-proxy
  namespace: platform
spec:
  type: ExternalName
  externalName: portainer.portainer.svc.cluster.local
---
apiVersion: v1
kind: Service
metadata:
  name: minio-proxy
  namespace: platform
spec:
  type: ExternalName
  externalName: minio-console.storage.svc.cluster.local
---
apiVersion: v1
kind: Service
metadata:
  name: oauth2-proxy-proxy
  namespace: platform
spec:
  type: ExternalName
  externalName: oauth2-proxy.oauth2-proxy.svc.cluster.local
---
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: platform
  namespace: platform
  annotations:
    kubernetes.io/ingress.class: nginx
    nginx.ingress.kubernetes.io/proxy-body-size: "50m"
    cert-manager.io/cluster-issuer: __ISSUER__
    # No header rewriting here: the portal and the API send their own
    # X-Frame-Options and Content-Security-Policy, which must reach browsers.
    # Only the embedded Grafana path relaxes framing (platform-grafana-embed).
spec:
  ingressClassName: nginx
  tls:
  - hosts:
    - __DOMAIN__
    - api.__DOMAIN__
    - argocd.__DOMAIN__
    - grafana.__DOMAIN__
    - portainer.__DOMAIN__
    - minio.__DOMAIN__
    secretName: platform-tls
  rules:
  # MinIO console on its own host: its SSO redirect is https://minio.DOMAIN/oauth_callback.
  - host: minio.__DOMAIN__
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: minio-proxy
            port:
              number: 9090
  - host: __DOMAIN__
    http:
      paths:
      - path: /api
        pathType: Prefix
        backend:
          service:
            name: platform-api
            port:
              number: 3000
      - path: /minio
        pathType: Prefix
        backend:
          service:
            name: minio-proxy
            port:
              number: 9090
      - path: /oauth2
        pathType: Prefix
        backend:
          service:
            name: oauth2-proxy-proxy
            port:
              number: 4180
      - path: /
        pathType: Prefix
        backend:
          service:
            name: platform-portal
            port:
              number: 80
  - host: api.__DOMAIN__
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: platform-api
            port:
              number: 3000
  - host: argocd.__DOMAIN__
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: argocd-proxy
            port:
              number: 80
  - host: grafana.__DOMAIN__
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: grafana-proxy
            port:
              number: 80
  - host: portainer.__DOMAIN__
    http:
      paths:
      - path: /
        pathType: Prefix
        backend:
          service:
            name: portainer-proxy
            port:
              number: 9000
EOF

# Grafana is embedded by the portal (same origin, /grafana/). Grafana's own
# X-Frame-Options would block that, so on this path only it is replaced by a
# same-origin policy: the portal can frame Grafana, other sites cannot.
kubectl apply -n platform -f - <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: platform-grafana-embed
  namespace: platform
  annotations:
    kubernetes.io/ingress.class: nginx
    nginx.ingress.kubernetes.io/configuration-snippet: |
      proxy_hide_header X-Frame-Options;
      proxy_hide_header Content-Security-Policy;
      add_header X-Frame-Options "SAMEORIGIN" always;
      add_header Content-Security-Policy "frame-ancestors 'self'" always;
spec:
  ingressClassName: nginx
  tls:
  - hosts:
    - __DOMAIN__
    secretName: platform-tls
  rules:
  - host: __DOMAIN__
    http:
      paths:
      - path: /grafana
        pathType: Prefix
        backend:
          service:
            name: grafana-proxy
            port:
              number: 80
EOF

# Remote MCP endpoint for AI assistants and its OAuth discovery documents are
# served by the API at the site root (https://__DOMAIN__/mcp). Tool calls such as
# guarded commands can run for up to a minute, so this path gets longer proxy
# timeouts and no response buffering; nothing else changes.
kubectl apply -n platform -f - <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: platform-mcp
  namespace: platform
  annotations:
    kubernetes.io/ingress.class: nginx
    nginx.ingress.kubernetes.io/proxy-read-timeout: "120"
    nginx.ingress.kubernetes.io/proxy-send-timeout: "120"
    nginx.ingress.kubernetes.io/proxy-buffering: "off"
spec:
  ingressClassName: nginx
  tls:
  - hosts:
    - __DOMAIN__
    secretName: platform-tls
  rules:
  - host: __DOMAIN__
    http:
      paths:
      - path: /mcp
        pathType: Prefix
        backend:
          service:
            name: platform-api
            port:
              number: 3000
      - path: /.well-known/oauth-protected-resource
        pathType: Prefix
        backend:
          service:
            name: platform-api
            port:
              number: 3000
      - path: /.well-known/oauth-authorization-server
        pathType: Prefix
        backend:
          service:
            name: platform-api
            port:
              number: 3000
EOF

# Argo CD is full-page at /argocd/. 3.x keeps <base href="/"> even with --basehref;
# fix assets via sub_filter so the UI loads under the subpath.
kubectl apply -n platform -f - <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: platform-argocd
  namespace: platform
  annotations:
    kubernetes.io/ingress.class: nginx
    nginx.ingress.kubernetes.io/backend-protocol: HTTP
    nginx.ingress.kubernetes.io/proxy-body-size: "50m"
    nginx.ingress.kubernetes.io/configuration-snippet: |
      proxy_set_header Accept-Encoding "";
      sub_filter '<base href="/">' '<base href="/argocd/">';
      sub_filter_once on;
spec:
  ingressClassName: nginx
  tls:
  - hosts:
    - __DOMAIN__
    secretName: platform-tls
  rules:
  - host: __DOMAIN__
    http:
      paths:
      - path: /argocd
        pathType: Prefix
        backend:
          service:
            name: argocd-proxy
            port:
              number: 80
EOF

# Portainer has no subpath support and its /api + static assets collide with the
# portal on the same host. Serve it only on portainer.__DOMAIN__ and redirect
# legacy /portainer links there.
kubectl apply -n platform -f - <<'EOF'
apiVersion: networking.k8s.io/v1
kind: Ingress
metadata:
  name: platform-portainer
  namespace: platform
  annotations:
    kubernetes.io/ingress.class: nginx
    nginx.ingress.kubernetes.io/permanent-redirect: https://portainer.__DOMAIN__/
spec:
  ingressClassName: nginx
  tls:
  - hosts:
    - __DOMAIN__
    secretName: platform-tls
  rules:
  - host: __DOMAIN__
    http:
      paths:
      - path: /portainer
        pathType: Prefix
        backend:
          service:
            name: platform-portal
            port:
              number: 80
EOF

kubectl delete ingress argocd-ingress portainer-ingress -n platform --ignore-not-found
`, "__DOMAIN__", d)
	// Only the main Ingress requests the certificate; the others reuse platform-tls.
	script = strings.ReplaceAll(script, "__ISSUER__", ActiveIssuer())
	return script
}

// seedRunBash and seedStateClear are swapped in tests.
var (
	seedRunBash    = shell.RunBash
	seedStateClear = state.Clear
	seedMarkDone   = state.MarkDone
	// seedVerified reports whether the seed step of this provision confirmed
	// the admin login (SeedAdmin clears the mark first, then sets it on success).
	seedVerified = func() bool { return state.IsDone("seed") }
)

// seedLoginScript waits for the API and signs in as the admin. The API creates
// the admin from ADMIN_EMAIL / ADMIN_PASSWORD when it starts; this step checks
// that the printed password really works and fails when it does not.
func seedLoginScript(authFileArg string) string {
	return fmt.Sprintf(`
		export KUBECONFIG="${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}"
		API_IP="$(kubectl get svc -n platform platform-api -o jsonpath='{.spec.clusterIP}' 2>/dev/null || true)"
		URL="http://${API_IP:-platform-api.platform.svc.cluster.local}:3000"
		healthy=""
		for i in $(seq 1 36); do
		  if curl -sf "$URL/api/health" >/dev/null 2>&1; then healthy=1; break; fi
		  sleep 5
		done
		if [[ -z "$healthy" ]]; then
		  echo "ERROR: the platform API did not become healthy at $URL/api/health" >&2
		  exit 1
		fi
		TOKEN="$(curl -sf -X POST "$URL/api/auth/login" \
		  -H "Content-Type: application/json" \
		  -d %s | grep -o '"token":"[^"]*"' | cut -d'"' -f4 || true)"
		if [[ -z "$TOKEN" ]]; then
		  echo "ERROR: admin login failed. Check ADMIN_EMAIL / ADMIN_PASSWORD in /etc/platform/.env and the API logs (kubectl -n platform logs deploy/platform-api)" >&2
		  exit 1
		fi
		echo "Admin login OK"
	`, authFileArg)
}

// SeedAdmin confirms the admin login works (`platformctl seed`). It exits
// non-zero when the API is not healthy or the login fails; provision treats
// the step as a warning and ProvisionComplete reports the password as unverified.
func SeedAdmin(cfg *config.Config) error {
	color.Cyan("\n  ■ Checking the admin login (email + password)...")
	_ = seedStateClear("seed")

	email := cfg.AdminEmail
	if email == "" {
		email = "admin@pratyushes.dev"
	}
	authFile, cleanup, err := privateJSON(map[string]string{"email": email, "password": cfg.AdminPassword})
	if err != nil {
		return err
	}
	defer cleanup()
	if err := seedRunBash(seedLoginScript(shellQuote("@" + authFile))); err != nil {
		return fmt.Errorf("admin login check failed for %s: %w", email, err)
	}
	color.Green("  ✓ Admin login works (%s)", email)
	return seedMarkDone("seed")
}

// ProvisionComplete prints the access summary. Optional components appear only
// when this install includes them.
func ProvisionComplete(cfg *config.Config) {
	writeProvisionSummary(os.Stdout, cfg, seedVerified())
}

func writeProvisionSummary(w io.Writer, cfg *config.Config, loginVerified bool) {
	ok := color.New(color.FgGreen)
	head := color.New(color.FgCyan)
	warn := color.New(color.FgYellow)
	ok.Fprintln(w, "\n  ========================================")
	ok.Fprintln(w, "   Platform provisioned successfully!")
	ok.Fprintln(w, "  ========================================")
	head.Fprintln(w, "\n  Access URLs:")
	fmt.Fprintf(w, "    Portal:    https://%s\n", cfg.Domain)
	fmt.Fprintf(w, "    API:       https://api.%s\n", cfg.Domain)
	if cfg.InstallArgoCD {
		fmt.Fprintf(w, "    ArgoCD:    https://%s/argocd/\n", cfg.Domain)
	}
	if cfg.InstallMonitoring {
		fmt.Fprintf(w, "    Grafana:   https://%s/grafana/ (admin / see /etc/platform/.env)\n", cfg.Domain)
	}
	if cfg.InstallPortainer {
		fmt.Fprintf(w, "    Portainer: https://portainer.%s/  (Platform SSO; admin fallback in PORTAINER_ADMIN_PASSWORD)\n", cfg.Domain)
	}
	head.Fprintln(w, "\n  Login (password required):")
	fmt.Fprintf(w, "    Email:    %s\n", cfg.AdminEmail)
	// Shown on an interactive terminal only; never written to a log.
	if w == os.Stdout {
		installlog.ShowOnce("Password:", cfg.AdminPassword, "/etc/platform/.env as ADMIN_PASSWORD")
	}
	if !loginVerified {
		warn.Fprintln(w, "    ⚠ This login could not be verified during install (the seed step failed).")
		warn.Fprintln(w, "      Check it with: sudo platformctl seed")
		warn.Fprintln(w, "      If the password is rejected, reset it to ADMIN_PASSWORD from /etc/platform/.env with: sudo platformctl recover")
	}
	head.Fprintln(w, "\n  Docs / landing site:")
	fmt.Fprintf(w, "    https://cairnpaas.dev\n")
	head.Fprintln(w, "\n  Auto-update:")
	if cfg.AutoUpdate {
		fmt.Fprintf(w, "    Enabled (CronJob every 15m). Manual: platformctl update\n")
	} else {
		fmt.Fprintf(w, "    Disabled. Enable with: sudo AUTO_UPDATE=true platformctl install auto-update\n")
	}
	if cfg.AutoUpgrade {
		fmt.Fprintf(w, "    Daily release patch upgrades: enabled\n")
	}
	head.Fprintln(w, "\n  Useful commands:")
	fmt.Fprintf(w, "    export KUBECONFIG=/etc/rancher/k3s/k3s.yaml\n")
	fmt.Fprintf(w, "    platformctl status\n")
	fmt.Fprintf(w, "    platformctl update\n")
	fmt.Fprintf(w, "    platformctl backup\n")
	fmt.Fprintf(w, "    platformctl recover\n")
	fmt.Fprintf(w, "    kubectl get pods -A\n")
}

// ComponentHealth is one result of HealthStatus. Installed is false for an
// optional component this install does not include; it is not checked.
type ComponentHealth struct {
	Name      string
	Healthy   bool
	Installed bool
}

// nodesReadyCheck passes only when there is at least one node and every node
// reports the Ready condition as "True" (a NotReady node fails it).
const nodesReadyCheck = `k3s kubectl get nodes -o jsonpath='{range .items[*]}{.status.conditions[?(@.type=="Ready")].status}{"\n"}{end}' 2>/dev/null | ` + nodesReadyFilter

// nodesReadyFilter reads one Ready status per line.
const nodesReadyFilter = `awk '{ n++ } $1 != "True" { bad = 1 } END { exit !(n > 0 && !bad) }'`

type healthCheck struct {
	name     string
	cmd      string
	optional bool
	enabled  bool
}

func healthChecks(cfg *config.Config) []healthCheck {
	return []healthCheck{
		{name: "K3s nodes", cmd: nodesReadyCheck},
		{name: "Platform API", cmd: deploymentReadyCheck("platform", "platform-api")},
		{name: "Platform Portal", cmd: deploymentReadyCheck("platform", "platform-portal")},
		// A DaemonSet on ha (one controller per node), a Deployment otherwise.
		{name: "Ingress NGINX", cmd: daemonSetReadyCheck("ingress-nginx", "ingress-nginx-controller") + " || " + deploymentReadyCheck("ingress-nginx", "ingress-nginx-controller")},
		{name: "ArgoCD", cmd: deploymentReadyCheck("argocd", "argocd-server"), optional: true, enabled: cfg.InstallArgoCD},
	}
}

// healthRun is swapped in tests.
var healthRun = shell.RunBash

// HealthStatus runs the `platformctl status` component checks without printing.
// Optional components that cfg does not install are returned with Installed
// false and are not checked.
func HealthStatus(cfg *config.Config) []ComponentHealth {
	checks := healthChecks(cfg)
	out := make([]ComponentHealth, 0, len(checks))
	for _, c := range checks {
		if c.optional && !c.enabled {
			out = append(out, ComponentHealth{Name: c.name})
			continue
		}
		out = append(out, ComponentHealth{Name: c.name, Installed: true, Healthy: healthRun(c.cmd) == nil})
	}
	return out
}

func CheckHealth(cfg *config.Config) error {
	var failed []string
	for _, c := range HealthStatus(cfg) {
		switch {
		case !c.Installed:
			color.White("  · %s: not installed", c.Name)
		case !c.Healthy:
			failed = append(failed, c.Name)
			color.Red("  ✗ %s", c.Name)
		default:
			color.Green("  ✓ %s", c.Name)
		}
	}

	if len(failed) > 0 {
		return fmt.Errorf("unhealthy components: %s", strings.Join(failed, ", "))
	}
	return nil
}

// imagePresentLocally reports whether containerd already has the image (e.g.
// imported from an offline bundle). Swapped in tests.
var imagePresentLocally = func(image string) bool {
	return shell.RunSilent("k3s", "crictl", "inspecti", image) == nil
}

// ImagePresentLocally reports whether containerd on this node has the image.
func ImagePresentLocally(image string) bool { return imagePresentLocally(image) }

// UpdateImages resolves moving GHCR tags before changing the pod template.
// Order (after PrepareUpdate moved host state into Secrets, #20): migration Job
// template + database backup, then the digest script runs the migrate Job and
// only then sets the new images (#17); finally the #18 rollout settings and PDB
// are reconciled on the new image.
func UpdateImages(cfg *config.Config) error {
	if err := verifyPlatformImages(cfg); err != nil {
		return err
	}
	apiImg := fmt.Sprintf("%s/platform-api:%s", cfg.ImageRegistry, cfg.ImageTag)
	portalImg := fmt.Sprintf("%s/platform-portal:%s", cfg.ImageRegistry, cfg.ImageTag)
	backup, err := prepareAPIMigrations(cfg)
	if err != nil {
		return err
	}
	env := map[string]string{"REGISTRY_USERNAME": "platformctl", "REGISTRY_PASSWORD": cfg.GitHubToken, "MIGRATE_BACKUP": backup}
	// Offline/bundle installs have no registry to resolve digests from. Allow
	// the already-imported images only when both are present on the node.
	if imagePresentLocally(apiImg) && imagePresentLocally(portalImg) {
		env["ALLOW_LOCAL_IMAGES"] = "true"
	}
	if err := shell.RunBashEnv("export KUBECONFIG=\"${KUBECONFIG:-/etc/rancher/k3s/k3s.yaml}\"\nAPI="+shellQuote(apiImg)+"\nPORTAL="+shellQuote(portalImg)+"\n"+digestUpdateScript, env); err != nil {
		return err
	}
	return reconcileAPIRollout(cfg)
}

// InstallAutoUpdate installs a digest-aware updater for only two deployments.
func InstallAutoUpdate(cfg *config.Config) error {
	if !cfg.AutoUpdate && !cfg.AutoUpgrade {
		color.Yellow("  · AUTO_UPDATE and AUTO_UPGRADE are both false; nothing to install. Enable with: sudo AUTO_UPDATE=true platformctl install auto-update")
		return nil
	}
	if err := installDigestAutoUpdate(cfg); err != nil {
		return err
	}
	if !cfg.AutoUpgrade {
		return nil
	}
	manifest := readManifest("auto-upgrade-cronjob.yaml")
	if manifest == "" {
		return fmt.Errorf("auto-upgrade manifest missing")
	}
	_, err := autoUpdateApply("kubectl", []string{"apply", "-f", "-"}, manifest)
	return err
}

var autoUpdateApply = shell.RunWithInput
var autoUpdateRunBash = shell.RunBash
var autoUpdateMarkDone = state.MarkDone

func installDigestAutoUpdate(cfg *config.Config) error {
	if !cfg.AutoUpdate {
		return nil
	}
	manifest := readManifest("auto-update-cronjob.yaml")
	if manifest == "" {
		return fmt.Errorf("auto-update manifest missing")
	}
	apiImg := fmt.Sprintf("%s/platform-api:%s", cfg.ImageRegistry, cfg.ImageTag)
	portalImg := fmt.Sprintf("%s/platform-portal:%s", cfg.ImageRegistry, cfg.ImageTag)
	if cfg.GitHubToken != "" {
		if err := applySecret("platform", "platform-update-registry", map[string]string{"username": "platformctl", "password": cfg.GitHubToken}); err != nil {
			return err
		}
	}
	apiJSON, _ := json.Marshal(apiImg)
	portalJSON, _ := json.Marshal(portalImg)
	manifest = strings.ReplaceAll(manifest, "\"{{API_IMAGE}}\"", string(apiJSON))
	manifest = strings.ReplaceAll(manifest, "\"{{PORTAL_IMAGE}}\"", string(portalJSON))
	// Retire the old tag-based GitOps updater so it cannot undo digest pins.
	if err := autoUpdateRunBash(`set -euo pipefail
if [[ -n "$(kubectl get crd applications.argoproj.io --ignore-not-found -o name)" ]]; then
 if [[ -n "$(kubectl -n argocd get application platform --ignore-not-found -o name)" ]]; then
  kubectl -n argocd patch application platform --type=merge -p '{"metadata":{"annotations":{"argocd-image-updater.argoproj.io/image-list":null}},"spec":{"syncPolicy":{"automated":null}}}'
 fi
fi`); err != nil {
		return err
	}
	if _, err := autoUpdateApply("kubectl", []string{"apply", "-f", "-"}, manifest); err != nil {
		return err
	}
	return autoUpdateMarkDone("auto-update")
}
