package backup

import (
	"encoding/json"
	"strings"
	"testing"
)

func TestScheduleCronRoundTrip(t *testing.T) {
	for at, cron := range map[string]string{"02:15": "15 2 * * *", "00:00": "0 0 * * *", "23:59": "59 23 * * *", " 07:05 ": "5 7 * * *"} {
		got, err := ScheduleCron(at)
		if err != nil || got != cron {
			t.Fatalf("ScheduleCron(%q) = %q, %v; want %q", at, got, err, cron)
		}
		if back := ScheduleAtFromCron(got); back != strings.TrimSpace(at) {
			t.Fatalf("ScheduleAtFromCron(%q) = %q, want %q", got, back, at)
		}
	}
	for _, bad := range []string{"", "2:15", "24:00", "12:60", "12:5", "1215", "02:15; rm -rf /", "02:15 03:15"} {
		if _, err := ScheduleCron(bad); err == nil {
			t.Fatalf("ScheduleCron(%q) accepted", bad)
		}
	}
	for _, other := range []string{"*/5 * * * *", "15 2 * * 1", "x 2 * * *", ""} {
		if got := ScheduleAtFromCron(other); got != "" {
			t.Fatalf("ScheduleAtFromCron(%q) = %q, want empty", other, got)
		}
	}
}

func TestScheduleManifestSetsOnlyTheTime(t *testing.T) {
	def, err := ScheduleManifest(DefaultScheduleAt)
	if err != nil || def != ScheduleYAML {
		t.Fatalf("default schedule differs from ScheduleYAML (err %v)", err)
	}
	m, err := ScheduleManifest("04:30")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(m, `schedule: "30 4 * * *"`) || strings.Contains(m, `"15 2 * * *"`) {
		t.Fatalf("schedule not replaced:\n%s", m)
	}
	if strings.ReplaceAll(m, `"30 4 * * *"`, `"15 2 * * *"`) != ScheduleYAML {
		t.Fatal("ScheduleManifest changed more than the schedule")
	}
	if _, err := ScheduleManifest("4:30"); err == nil {
		t.Fatal("bad time accepted")
	}
}

func TestSettingsManifestHasNoSecretsOrBucketDetails(t *testing.T) {
	c := Config{Target: "s3://myalias/bucket/prefix", Recipient: "age1qqqq", Retention: Retention{Daily: 7, Weekly: 4, Monthly: 12}, Components: []string{"config", "postgres"}}
	b, err := SettingsManifest(SettingsFromConfig(c, "02:15"))
	if err != nil {
		t.Fatal(err)
	}
	var cm struct {
		Kind     string
		Metadata struct{ Name, Namespace string }
		Data     map[string]string
	}
	if err := json.Unmarshal(b, &cm); err != nil {
		t.Fatal(err)
	}
	if cm.Kind != "ConfigMap" || cm.Metadata.Name != SettingsConfigMap || cm.Metadata.Namespace != "platform" {
		t.Fatalf("unexpected object %+v", cm)
	}
	var s Settings
	if err := json.Unmarshal([]byte(cm.Data["settings.json"]), &s); err != nil {
		t.Fatal(err)
	}
	if s.Recipient != "age1qqqq" || s.ScheduleAt != "02:15" || s.Retention.Monthly != 12 || s.Target != "s3" {
		t.Fatalf("settings %+v", s)
	}
	if strings.Contains(string(b), "myalias") || strings.Contains(string(b), "bucket/prefix") || strings.Contains(string(b), "AGE-SECRET-KEY") {
		t.Fatalf("settings leak target details: %s", b)
	}
	ext := SettingsFromConfig(Config{Target: ExternalTargetKeyword}, "")
	if ext.Target != ExternalTargetKeyword || ext.ScheduleAt != "" {
		t.Fatalf("external settings %+v", ext)
	}
}
