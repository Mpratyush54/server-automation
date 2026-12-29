package backup

import (
	"encoding/json"
	"fmt"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"time"
)

// MetricsDir is read by node-exporter's textfile collector (configured in the
// monitoring values), so backup metrics reach Prometheus without a resident
// exporter and even while the API is down.
var MetricsDir = "/var/lib/platform/metrics"

// WriteMetricsFile atomically replaces the textfile for one operation.
func WriteMetricsFile(dir, kind string, s Status) error {
	if kind != "backup" && kind != "restore-test" {
		return fmt.Errorf("invalid backup operation")
	}
	if e := os.MkdirAll(dir, 0755); e != nil {
		return e
	}
	final := filepath.Join(dir, "platform_backup_"+strings.ReplaceAll(kind, "-", "_")+".prom")
	tmp, e := os.CreateTemp(dir, ".platform_backup_*.tmp")
	if e != nil {
		return e
	}
	defer os.Remove(tmp.Name())
	if _, e = tmp.WriteString(Metrics(kind, s)); e != nil {
		tmp.Close()
		return e
	}
	if e = tmp.Chmod(0644); e != nil {
		tmp.Close()
		return e
	}
	if e = tmp.Close(); e != nil {
		return e
	}
	return os.Rename(tmp.Name(), final)
}

type Status struct {
	ID                   string    `json:"id"`
	Success              bool      `json:"success"`
	FinishedAt           time.Time `json:"finishedAt"`
	DurationSeconds      float64   `json:"durationSeconds"`
	Bytes                int64     `json:"bytes"`
	LastSuccessTimestamp int64     `json:"lastSuccessTimestamp"`
}

func Metrics(kind string, s Status) string {
	success := 0
	if s.Success {
		success = 1
	}
	return fmt.Sprintf("platform_backup_success{operation=%q} %d\nplatform_backup_completed_timestamp_seconds{operation=%q} %d\nplatform_backup_last_success_timestamp_seconds{operation=%q} %d\nplatform_backup_size_bytes{operation=%q} %d\nplatform_backup_duration_seconds{operation=%q} %g\n", kind, success, kind, s.FinishedAt.Unix(), kind, s.LastSuccessTimestamp, kind, s.Bytes, kind, s.DurationSeconds)
}

// HistoryLimit is how many runs history.json keeps, oldest first.
const HistoryLimit = 30

// HistoryEntry is one run in history.json. Only these fields are written; the
// API validates them again before showing them.
type HistoryEntry struct {
	ID              string    `json:"id"`
	Success         bool      `json:"success"`
	FinishedAt      time.Time `json:"finishedAt"`
	DurationSeconds float64   `json:"durationSeconds"`
	Bytes           int64     `json:"bytes"`
}

// AppendHistory adds s to the previous history.json (missing or unreadable:
// a ConfigMap from before history existed) and keeps the last HistoryLimit runs.
func AppendHistory(previous string, s Status) []HistoryEntry {
	var prev []HistoryEntry
	if previous != "" && json.Unmarshal([]byte(previous), &prev) != nil {
		prev = nil
	}
	out := make([]HistoryEntry, 0, len(prev)+1)
	for _, h := range prev {
		if h.ID != "" && len(h.ID) <= 100 && !h.FinishedAt.IsZero() {
			out = append(out, HistoryEntry{ID: h.ID, Success: h.Success, FinishedAt: h.FinishedAt.UTC(), DurationSeconds: h.DurationSeconds, Bytes: h.Bytes})
		}
	}
	out = append(out, HistoryEntry{ID: s.ID, Success: s.Success, FinishedAt: s.FinishedAt, DurationSeconds: s.DurationSeconds, Bytes: s.Bytes})
	if len(out) > HistoryLimit {
		out = out[len(out)-HistoryLimit:]
	}
	return out
}

// previousData reads the status ConfigMap's data, or nil when it is missing.
var previousData = func(kind string) map[string]string {
	b, e := exec.Command("kubectl", "-n", "platform", "get", "configmap", "platform-backup-"+kind, "-o", "json").Output()
	if e != nil {
		return nil
	}
	var cm struct {
		Data map[string]string `json:"data"`
	}
	if json.Unmarshal(b, &cm) != nil {
		return nil
	}
	return cm.Data
}

// statusData builds the ConfigMap data: the latest run, its metrics and the
// recent history, carrying lastSuccessTimestamp over from the previous run.
func statusData(kind string, s Status, previous map[string]string) (map[string]string, Status, error) {
	if !s.Success {
		var p Status
		if json.Unmarshal([]byte(previous["status.json"]), &p) == nil {
			s.LastSuccessTimestamp = p.LastSuccessTimestamp
		}
	}
	b, e := json.Marshal(s)
	if e != nil {
		return nil, s, e
	}
	h, e := json.Marshal(AppendHistory(previous["history.json"], s))
	if e != nil {
		return nil, s, e
	}
	return map[string]string{"status.json": string(b), "history.json": string(h), "metrics": Metrics(kind, s)}, s, nil
}

// PublishStatus exposes non-secret state to the API via a ConfigMap. Existing
// portal notifications are inserted with the API pod's DB identity. Neither
// stage sends keys, bucket credentials, SQL errors or object names to users.
func PublishStatus(kind, id string, start time.Time, m Manifest, result error) error {
	s := Status{ID: id, Success: result == nil, FinishedAt: time.Now().UTC(), DurationSeconds: time.Since(start).Seconds()}
	if s.Success {
		s.LastSuccessTimestamp = s.FinishedAt.Unix()
	}
	for _, a := range m.Artifacts {
		s.Bytes += a.Bytes
	}
	cmData, s, e := statusData(kind, s, previousData(kind))
	if e != nil {
		return e
	}
	// The metrics file is independent of the cluster API: write it first.
	metricsErr := WriteMetricsFile(MetricsDir, kind, s)
	cm := map[string]any{"apiVersion": "v1", "kind": "ConfigMap", "metadata": map[string]string{"name": "platform-backup-" + kind, "namespace": "platform"}, "data": cmData}
	data, e := json.Marshal(cm)
	if e != nil {
		return e
	}
	cmd := exec.Command("kubectl", "apply", "-f", "-")
	cmd.Stdin = strings.NewReader(string(data))
	if e = cmd.Run(); e != nil && metricsErr == nil {
		metricsErr = fmt.Errorf("status ConfigMap: %w", e)
	}
	if kind != "restore-test" && result == nil {
		return metricsErr
	}
	title := "Backup failed"
	message := "The backup failed. Inspect the platform-backup job logs."
	level := "error"
	if kind == "restore-test" {
		title = "Backup restore test failed"
		message = "The scratch database restore test failed. Inspect the restore-test logs."
		if result == nil {
			title = "Backup restore test passed"
			message = "The Postgres scratch database restore and sanity queries passed."
			level = "success"
		}
	}
	payload, _ := json.Marshal(map[string]string{"title": title, "body": message, "kind": level})
	script := `const {Client}=require('pg');const p=JSON.parse(process.argv[1]);const c=new Client({host:process.env.POSTGRES_HOST,port:Number(process.env.POSTGRES_PORT||5432),user:process.env.POSTGRES_USER,password:process.env.POSTGRES_PASSWORD,database:process.env.POSTGRES_DB});(async()=>{await c.connect();await c.query('INSERT INTO notifications (id,user_id,title,body,kind) SELECT gen_random_uuid(),id,$1,$2,$3 FROM users WHERE role::text IN (\'admin\',\'devops\')',[p.title,p.body,p.kind]);await c.end()})().catch(()=>process.exit(1));`
	cmd = exec.Command("kubectl", "-n", "platform", "exec", "deployment/platform-api", "--", "node", "-e", script, string(payload))
	if e = cmd.Run(); e != nil {
		return fmt.Errorf("portal notification: %w", e)
	}
	return metricsErr
}

// WriteTargetMetric records whether backups leave the server
// (platform_backup_target_external 1) or stay on it (0); the
// PlatformBackupLocalOnly alert fires on 0.
func WriteTargetMetric(dir string, external bool) error {
	if e := os.MkdirAll(dir, 0755); e != nil {
		return e
	}
	v := 0
	if external {
		v = 1
	}
	tmp, e := os.CreateTemp(dir, ".platform_backup_target_*.tmp")
	if e != nil {
		return e
	}
	defer os.Remove(tmp.Name())
	if _, e = fmt.Fprintf(tmp, "# HELP platform_backup_target_external 1 when backups are stored outside this server.\n# TYPE platform_backup_target_external gauge\nplatform_backup_target_external %d\n", v); e != nil {
		tmp.Close()
		return e
	}
	if e = tmp.Chmod(0644); e != nil {
		tmp.Close()
		return e
	}
	if e = tmp.Close(); e != nil {
		return e
	}
	return os.Rename(tmp.Name(), filepath.Join(dir, "platform_backup_target.prom"))
}
