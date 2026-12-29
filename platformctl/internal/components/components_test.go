package components

import (
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
)

func TestAllComponents(t *testing.T) {
	all := All()
	if len(all) == 0 {
		t.Fatal("All() returned no components")
	}
	if len(all) != 27 { // platform alert routing; Infisical removed; ingress (early TLS); kyverno (#28); storage-scoped (#36); telemetry (#37); synthetics (#42); Longhorn + monitoring (#50); PostgreSQL HA backups + monitoring (#51); KEDA (#56); source builds + registry GC (#55); ingress metrics
		t.Errorf("expected 27 components, got %d", len(all))
	}
}

func TestAllComponentsHaveNames(t *testing.T) {
	for _, c := range All() {
		if c.Name == "" {
			t.Error("component has empty Name")
		}
		if c.Description == "" {
			t.Errorf("component %q has empty Description", c.Name)
		}
		if c.Install == nil {
			t.Errorf("component %q has nil Install function", c.Name)
		}
	}
}

func TestAllUniqueNames(t *testing.T) {
	seen := make(map[string]bool)
	for _, c := range All() {
		if seen[c.Name] {
			t.Errorf("duplicate component name: %s", c.Name)
		}
		seen[c.Name] = true
	}
}

func TestFindExisting(t *testing.T) {
	names := []string{"longhorn", "longhorn-monitoring", "argocd", "postgresql", "monitoring", "ingress-nginx", "cert-manager", "platform"}
	for _, name := range names {
		c := Find(name)
		if c == nil {
			t.Errorf("Find(%q) returned nil", name)
		}
	}
}

func TestFindMissing(t *testing.T) {
	c := Find("nonexistent-component")
	if c != nil {
		t.Errorf("expected nil for missing component, got %+v", c)
	}
}

func TestFindCaseSensitive(t *testing.T) {
	c := Find("ArgoCD")
	if c != nil {
		t.Error("Find should be case-sensitive, 'ArgoCD' should not match 'argocd'")
	}
}

func TestAllDescriptionsCoverage(t *testing.T) {
	descriptions := map[string]string{}
	for _, c := range All() {
		descriptions[c.Name] = c.Description
	}

	tests := []struct {
		name     string
		contains string
	}{
		{"argocd", "GitOps"},
		{"postgresql", "database"},
		{"monitoring", "Grafana"},
		{"ingress-nginx", "Ingress"},
		{"cert-manager", "certificate"},
		{"platform", "API"},
	}

	for _, tt := range tests {
		desc, ok := descriptions[tt.name]
		if !ok {
			t.Errorf("component %q not found", tt.name)
			continue
		}
		if !contains(desc, tt.contains) {
			t.Errorf("description for %q should contain %q, got %q", tt.name, tt.contains, desc)
		}
	}
}

func TestComponentNamesKebabCase(t *testing.T) {
	for _, c := range All() {
		for _, r := range c.Name {
			if r >= 'A' && r <= 'Z' {
				t.Errorf("component name %q should be kebab-case (no uppercase)", c.Name)
				break
			}
		}
	}
}

func contains(s, substr string) bool {
	return len(s) >= len(substr) && containsStr(s, substr)
}

func containsStr(s, substr string) bool {
	for i := 0; i <= len(s)-len(substr); i++ {
		if s[i:i+len(substr)] == substr {
			return true
		}
	}
	return false
}

// The MinIO chart rejects defaultBuckets in distributed mode (found on the
// 3-node ha test); storage-scoped creates the buckets there.
func TestMinioHelmArgsDefaultBucketsOnlyStandalone(t *testing.T) {
	ha := strings.Join(minioHelmArgs(&config.Config{Profile: config.ProfileHA}, "v.yaml", "25Gi"), " ")
	if strings.Contains(ha, "defaultBuckets") {
		t.Fatalf("ha must not set defaultBuckets: %s", ha)
	}
	full := strings.Join(minioHelmArgs(&config.Config{Profile: config.ProfileFull}, "v.yaml", "50Gi"), " ")
	if !strings.Contains(full, "defaultBuckets=platform-backups") {
		t.Fatalf("single-node must keep defaultBuckets: %s", full)
	}
}

// The portal was a single replica on ha (found on the 3-node test).
func TestPortalReplicasAndSpreadOnHA(t *testing.T) {
	ha := &config.Config{Profile: config.ProfileHA}
	full := &config.Config{Profile: config.ProfileFull}
	if portalReplicas(ha) != 2 || portalReplicas(full) != 1 {
		t.Fatalf("portal replicas: ha=%d full=%d", portalReplicas(ha), portalReplicas(full))
	}
	if a := spreadAffinityYAML(ha, "platform-portal"); !strings.Contains(a, "app: platform-portal") || !strings.Contains(a, "whenUnsatisfiable: DoNotSchedule") {
		t.Fatalf("ha portal affinity: %q", a)
	}
	if spreadAffinityYAML(full, "platform-portal") != "" {
		t.Fatal("single-node profiles need no affinity")
	}
}

func TestDaemonSetReadyCheck(t *testing.T) {
	c := daemonSetReadyCheck("ingress-nginx", "ingress-nginx-controller")
	if !strings.Contains(c, "get daemonset -n ingress-nginx ingress-nginx-controller") || !strings.Contains(c, "desiredNumberScheduled") {
		t.Fatalf("unexpected check: %s", c)
	}
}

func TestPlatformNamespacesSkipStorageWithExternalObjectStorage(t *testing.T) {
	has := func(list []string, ns string) bool {
		for _, n := range list {
			if n == ns {
				return true
			}
		}
		return false
	}
	bundled := platformNamespaces(&config.Config{Profile: config.ProfileHA})
	if !has(bundled, "storage") || !has(bundled, "platform") || !has(bundled, "databases") {
		t.Fatalf("bundled: %v", bundled)
	}
	external := platformNamespaces(&config.Config{Profile: config.ProfileHA, ObjectStorage: config.ObjectStorageSettings{Mode: "external"}})
	if has(external, "storage") || !has(external, "platform") || len(external) != len(bundled)-1 {
		t.Fatalf("external: %v", external)
	}
}

// The Portainer chart defaults to pullPolicy Always, which fails offline even
// though the bundle imported the pinned image.
func TestPortainerValuesUseLocalImage(t *testing.T) {
	v := readManifest("portainer-values.yaml")
	if !strings.Contains(v, "image:\n  pullPolicy: IfNotPresent") && !strings.Contains(v, "image:\r\n  pullPolicy: IfNotPresent") {
		t.Fatalf("portainer-values.yaml must set image.pullPolicy: IfNotPresent:\n%s", v)
	}
}
