package backup

import (
	_ "embed"
	"encoding/json"
	"fmt"
	"os/exec"
	"regexp"
	"strconv"
	"strings"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/versions"
)

// AlertsYAML is a PrometheusRule for kube-prometheus-stack (release label
// "kube-prometheus"); it is applied by `backup schedule` only when the
// monitoring CRDs exist, so minimal installs stay unaffected.
//
//go:embed alerts.yaml
var AlertsYAML string

// DefaultScheduleAt is the nightly archive time (UTC) when none is chosen.
const DefaultScheduleAt = "02:15"

// ScheduleCronJob is the nightly CronJob's name.
const ScheduleCronJob = "platform-backup-nightly"

var scheduleAtPattern = regexp.MustCompile(`^([01][0-9]|2[0-3]):([0-5][0-9])$`)

// ScheduleCron turns "HH:MM" (UTC, 24-hour) into a daily cron expression.
func ScheduleCron(at string) (string, error) {
	m := scheduleAtPattern.FindStringSubmatch(strings.TrimSpace(at))
	if m == nil {
		return "", fmt.Errorf("backup time must be HH:MM in UTC (24-hour), for example 02:15")
	}
	h, _ := strconv.Atoi(m[1])
	minute, _ := strconv.Atoi(m[2])
	return fmt.Sprintf("%d %d * * *", minute, h), nil
}

// ScheduleAtFromCron is the reverse of ScheduleCron ("15 2 * * *" -> "02:15");
// "" when the expression is not a plain daily time.
func ScheduleAtFromCron(cron string) string {
	f := strings.Fields(cron)
	if len(f) != 5 || f[2] != "*" || f[3] != "*" || f[4] != "*" {
		return ""
	}
	minute, e1 := strconv.Atoi(f[0])
	h, e2 := strconv.Atoi(f[1])
	if e1 != nil || e2 != nil || minute < 0 || minute > 59 || h < 0 || h > 23 {
		return ""
	}
	return fmt.Sprintf("%02d:%02d", h, minute)
}

// ScheduleManifest is ScheduleYAML with the nightly run at `at` (HH:MM UTC).
func ScheduleManifest(at string) (string, error) {
	cron, e := ScheduleCron(at)
	if e != nil {
		return "", e
	}
	return strings.Replace(ScheduleYAML, `schedule: "15 2 * * *"`, fmt.Sprintf("schedule: %q", cron), 1), nil
}

// SettingsConfigMap holds the non-secret backup settings for the portal: the
// public age recipient, retention, components and the nightly time ("" = off).
// It never holds a private key or bucket credentials.
const SettingsConfigMap = "platform-backup-settings"

// Settings is the published summary of /etc/platform/backup.json plus the schedule.
type Settings struct {
	Recipient  string    `json:"recipient"`
	Retention  Retention `json:"retention"`
	Components []string  `json:"components"`
	// Target is "external", a file:// path, or "s3" for a legacy alias target.
	Target string `json:"target"`
	// ScheduleAt is HH:MM UTC, or "" when no nightly CronJob is installed.
	ScheduleAt string `json:"scheduleAt"`
}

// SettingsFromConfig summarises c for the settings ConfigMap.
func SettingsFromConfig(c Config, scheduleAt string) Settings {
	target := c.Target
	if strings.HasPrefix(target, "s3://") {
		target = "s3" // legacy mc-alias URL: do not publish bucket details
	}
	return Settings{Recipient: c.Recipient, Retention: c.Retention, Components: c.Components, Target: target, ScheduleAt: scheduleAt}
}

// SettingsManifest renders the ConfigMap for s.
func SettingsManifest(s Settings) ([]byte, error) {
	b, e := json.Marshal(s)
	if e != nil {
		return nil, e
	}
	return json.Marshal(map[string]any{"apiVersion": "v1", "kind": "ConfigMap",
		"metadata": map[string]any{"name": SettingsConfigMap, "namespace": "platform", "labels": map[string]string{"app.kubernetes.io/managed-by": "platformctl"}},
		"data":     map[string]string{"settings.json": string(b)}})
}

// PublishSettings applies the settings ConfigMap. Swapped in tests.
var PublishSettings = func(s Settings) error {
	m, e := SettingsManifest(s)
	if e != nil {
		return e
	}
	cmd := exec.Command("kubectl", "apply", "-f", "-")
	cmd.Stdin = strings.NewReader(string(m))
	if out, e := cmd.CombinedOutput(); e != nil {
		return fmt.Errorf("publish %s: %w: %s", SettingsConfigMap, e, out)
	}
	return nil
}

// InstalledScheduleAt reads the nightly CronJob's time ("" when absent). Swapped in tests.
var InstalledScheduleAt = func() string {
	out, e := exec.Command("kubectl", "-n", "platform", "get", "cronjob", ScheduleCronJob, "--ignore-not-found", "-o", "jsonpath={.spec.schedule}").Output()
	if e != nil {
		return ""
	}
	return ScheduleAtFromCron(strings.TrimSpace(string(out)))
}

// Opt-in: no additional controller, operator, or always-running service. This
// host maintenance job needs root to snapshot k3s and read installer credentials.
const ScheduleYAML = `apiVersion: scheduling.k8s.io/v1
kind: PriorityClass
metadata:
  name: platform-backup-low
value: -1000
globalDefault: false
description: Low priority platform maintenance
---
apiVersion: batch/v1
kind: CronJob
metadata:
  name: platform-backup-nightly
  namespace: platform
spec:
  schedule: "15 2 * * *"
  timeZone: Etc/UTC
  concurrencyPolicy: Forbid
  startingDeadlineSeconds: 3600
  successfulJobsHistoryLimit: 1
  failedJobsHistoryLimit: 3
  jobTemplate:
    spec:
      backoffLimit: 0
      activeDeadlineSeconds: 14400
      template:
        spec:
          hostPID: true
          nodeSelector:
            node-role.kubernetes.io/control-plane: "true"
          priorityClassName: platform-backup-low
          restartPolicy: Never
          automountServiceAccountToken: false
          containers:
            - name: backup
              image: ` + versions.HostToolsImage + `
              securityContext:
                privileged: true
                runAsUser: 0
              command: ["nsenter", "-t", "1", "-m", "-u", "-i", "-n", "--root", "--wd", "--", "nice", "-n", "19", "ionice", "-c", "3", "/usr/local/bin/platformctl", "backup", "--all"]
              resources:
                requests:
                  cpu: 50m
                  memory: 64Mi
                limits:
                  cpu: "1"
                  memory: 512Mi
`
