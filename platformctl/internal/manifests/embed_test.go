package manifests

import (
	"strings"
	"testing"
)

func TestReadExisting(t *testing.T) {
	names, err := List()
	if err != nil {
		t.Fatalf("List() failed: %v", err)
	}
	if len(names) == 0 {
		t.Fatal("no manifests found in embedded data")
	}

	data, err := Read(names[0])
	if err != nil {
		t.Fatalf("Read(%q) failed: %v", names[0], err)
	}
	if len(data) == 0 {
		t.Errorf("Read(%q) returned empty data", names[0])
	}
}

func TestReadMissing(t *testing.T) {
	_, err := Read("nonexistent-file.yaml")
	if err == nil {
		t.Error("expected error for missing manifest, got nil")
	}
}

func TestListNonEmpty(t *testing.T) {
	names, err := List()
	if err != nil {
		t.Fatalf("List() failed: %v", err)
	}
	if len(names) == 0 {
		t.Fatal("List() returned no manifests")
	}
}

func TestListContainsExpected(t *testing.T) {
	names, err := List()
	if err != nil {
		t.Fatalf("List() failed: %v", err)
	}

	expected := []string{"argocd-values.yaml", "grafana-values.yaml", "minio-values.yaml", "kyverno-verify-images.yaml"}
	for _, e := range expected {
		found := false
		for _, n := range names {
			if n == e {
				found = true
				break
			}
		}
		if !found {
			t.Errorf("expected manifest %q not found in list", e)
		}
	}
}

func TestReadAllManifests(t *testing.T) {
	names, err := List()
	if err != nil {
		t.Fatalf("List() failed: %v", err)
	}

	for _, name := range names {
		data, err := Read(name)
		if err != nil {
			t.Errorf("Read(%q) failed: %v", name, err)
			continue
		}
		if len(data) == 0 {
			t.Errorf("%q is empty", name)
		}
	}
}

func TestManifestContentIsYAML(t *testing.T) {
	data, err := Read("minio-values.yaml")
	if err != nil {
		t.Fatalf("Read failed: %v", err)
	}

	content := string(data)
	if !strings.Contains(content, ":") {
		t.Error("manifest does not look like YAML (no colon)")
	}
}

// Grafana 13's core Alertmanager data source is frontend-only and shows
// "Plugin unavailable"; the chart default must stay off and the copy left by
// earlier installs must be deleted.
func TestGrafanaAlertmanagerDatasourceDisabled(t *testing.T) {
	data, err := Read("grafana-values.yaml")
	if err != nil {
		t.Fatal(err)
	}
	text := strings.ReplaceAll(string(data), "\r", "")
	for _, want := range []string{
		"\n  sidecar:\n    datasources:\n      alertmanager:\n        enabled: false\n",
		"\n  deleteDatasources:\n    - name: Alertmanager\n      orgId: 1\n",
	} {
		if !strings.Contains(text, want) {
			t.Errorf("grafana-values.yaml must contain %q", want)
		}
	}
	// Both must sit under the top-level grafana: key.
	grafana := strings.Index(text, "grafana:\n")
	next := strings.Index(text, "\nprometheus-node-exporter:")
	if grafana != 0 || next < 0 || strings.Index(text, "deleteDatasources:") > next || strings.Index(text, "alertmanager:") > next {
		t.Error("Alertmanager data source settings are not under grafana:")
	}
	// The full profile layers telemetry-grafana-values.yaml on top; it must
	// not turn the data source back on.
	full, err := Read("telemetry-grafana-values.yaml")
	if err != nil {
		t.Fatal(err)
	}
	if strings.Contains(string(full), "type: alertmanager") || strings.Contains(string(full), "\n      alertmanager:") {
		t.Error("telemetry-grafana-values.yaml must not provision an Alertmanager data source")
	}
}

func TestGrafanaRoleMappingMatchesOIDCGroups(t *testing.T) {
	data, err := Read("grafana-values.yaml")
	if err != nil {
		t.Fatal(err)
	}
	want := "role_attribute_path: \"contains(groups[*], 'admin') && 'Admin' || contains(groups[*], 'devops') && 'Admin' || contains(groups[*], 'tech_lead') && 'Editor' || 'Viewer'\""
	if !strings.Contains(string(data), want) {
		t.Fatal("Grafana must map canonical OIDC groups to Admin, Editor, or Viewer")
	}
}
