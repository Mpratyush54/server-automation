package components

import (
	"bytes"
	"errors"
	"os/exec"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
)

func stubHealth(t *testing.T, unhealthy ...string) *[]string {
	t.Helper()
	old := healthRun
	t.Cleanup(func() { healthRun = old })
	var ran []string
	healthRun = func(cmd string) error {
		ran = append(ran, cmd)
		for _, u := range unhealthy {
			if strings.Contains(cmd, u) {
				return errors.New("down")
			}
		}
		return nil
	}
	return &ran
}

// `platformctl status` and the diagnostics report must not fail on installs
// without Argo CD (minimal profile, or ArgoCD declined at the prompt).
func TestHealthStatusSkipsArgoCDWhenNotInstalled(t *testing.T) {
	ran := stubHealth(t, "argocd-server")
	got := HealthStatus(&config.Config{InstallArgoCD: false})
	for _, cmd := range *ran {
		if strings.Contains(cmd, "argocd") {
			t.Fatalf("checked Argo CD although it is not installed: %s", cmd)
		}
	}
	var argo *ComponentHealth
	for i := range got {
		if got[i].Name == "ArgoCD" {
			argo = &got[i]
		} else if !got[i].Installed || !got[i].Healthy {
			t.Fatalf("core component %s: %+v", got[i].Name, got[i])
		}
	}
	if argo == nil || argo.Installed {
		t.Fatalf("ArgoCD should be listed as not installed: %+v", argo)
	}
	if err := CheckHealth(&config.Config{InstallArgoCD: false}); err != nil {
		t.Fatalf("status failed without Argo CD: %v", err)
	}
}

func TestHealthStatusChecksArgoCDWhenInstalled(t *testing.T) {
	stubHealth(t, "argocd-server")
	err := CheckHealth(&config.Config{InstallArgoCD: true})
	if err == nil || !strings.Contains(err.Error(), "ArgoCD") {
		t.Fatalf("an installed, unhealthy Argo CD must fail status: %v", err)
	}
}

// grep -q Ready matched "NotReady"; the check reads the Ready condition.
func TestNodesReadyCheckReadsReadyCondition(t *testing.T) {
	if strings.Contains(nodesReadyCheck, "grep -q Ready") || !strings.Contains(nodesReadyCheck, `@.type=="Ready"`) {
		t.Fatalf("nodes check does not read the Ready condition: %s", nodesReadyCheck)
	}
	bash, err := exec.LookPath("bash")
	if err != nil {
		t.Skip("bash not available")
	}
	if _, err := exec.Command(bash, "-c", "command -v awk").Output(); err != nil {
		t.Skip("awk not available")
	}
	for input, want := range map[string]bool{
		"True\n":        true,
		"True\nTrue\n":  true,
		"True\nFalse\n": false,
		"Unknown\n":     false,
		"True\n\n":      false, // a node without a Ready condition
		"":              false, // no nodes, or kubectl failed
	} {
		cmd := exec.Command(bash, "-c", nodesReadyFilter)
		cmd.Stdin = strings.NewReader(input)
		if got := cmd.Run() == nil; got != want {
			t.Errorf("input %q: ready=%v want %v", input, got, want)
		}
	}
}

func stubSeed(t *testing.T, runErr error) (script *string, cleared, marked *bool) {
	t.Helper()
	oldRun, oldClear, oldMark := seedRunBash, seedStateClear, seedMarkDone
	t.Cleanup(func() { seedRunBash, seedStateClear, seedMarkDone = oldRun, oldClear, oldMark })
	var s string
	var c, m bool
	seedRunBash = func(body string) error { s = body; return runErr }
	seedStateClear = func(string) error { c = true; return nil }
	seedMarkDone = func(string) error { m = true; return nil }
	return &s, &c, &m
}

func TestSeedAdminFailsWhenLoginFails(t *testing.T) {
	script, cleared, marked := stubSeed(t, errors.New("exit status 1"))
	err := SeedAdmin(&config.Config{AdminEmail: "ops@example.com", AdminPassword: "correct-horse"})
	if err == nil {
		t.Fatal("seed must fail when the admin login fails")
	}
	if !*cleared || *marked {
		t.Fatalf("seed state: cleared=%v marked=%v", *cleared, *marked)
	}
	if strings.Contains(*script, "init-demo") {
		t.Fatal("seed still calls the removed init-demo endpoint")
	}
	if strings.Contains(*script, "exit 0") || !strings.Contains(*script, "exit 1") {
		t.Fatal("seed script must exit non-zero when the login fails")
	}
	if strings.Contains(*script, "correct-horse") {
		t.Fatal("password must not appear in the script")
	}
}

func TestSeedAdminMarksVerifiedLogin(t *testing.T) {
	_, cleared, marked := stubSeed(t, nil)
	if err := SeedAdmin(&config.Config{AdminEmail: "ops@example.com", AdminPassword: "correct-horse"}); err != nil {
		t.Fatal(err)
	}
	if !*cleared || !*marked {
		t.Fatalf("seed state: cleared=%v marked=%v", *cleared, *marked)
	}
}

func TestProvisionSummaryShowsOnlyInstalledComponents(t *testing.T) {
	var b bytes.Buffer
	writeProvisionSummary(&b, &config.Config{Domain: "p.example.com", AdminEmail: "ops@example.com"}, true)
	out := b.String()
	for _, absent := range []string{"ArgoCD:", "Grafana:", "Portainer:", "Image Updater", "could not be verified"} {
		if strings.Contains(out, absent) {
			t.Errorf("minimal summary mentions %q:\n%s", absent, out)
		}
	}
	if !strings.Contains(out, "sudo AUTO_UPDATE=true platformctl install auto-update") {
		t.Errorf("summary should suggest a command that enables auto-update:\n%s", out)
	}

	b.Reset()
	writeProvisionSummary(&b, &config.Config{Domain: "p.example.com", InstallArgoCD: true, InstallMonitoring: true, InstallPortainer: true, AutoUpdate: true}, true)
	out = b.String()
	for _, present := range []string{"ArgoCD:    https://p.example.com/argocd/", "Grafana:   https://p.example.com/grafana/", "Portainer: https://portainer.p.example.com/", "Enabled (CronJob every 15m)"} {
		if !strings.Contains(out, present) {
			t.Errorf("summary missing %q:\n%s", present, out)
		}
	}
}

func TestProvisionSummaryWarnsWhenLoginUnverified(t *testing.T) {
	var b bytes.Buffer
	writeProvisionSummary(&b, &config.Config{Domain: "p.example.com", AdminEmail: "ops@example.com"}, false)
	out := b.String()
	for _, want := range []string{"could not be verified", "sudo platformctl seed", "sudo platformctl recover"} {
		if !strings.Contains(out, want) {
			t.Errorf("summary missing %q:\n%s", want, out)
		}
	}
}
