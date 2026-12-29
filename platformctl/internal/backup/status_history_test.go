package backup

import (
	"encoding/json"
	"fmt"
	"strings"
	"testing"
	"time"
)

func TestAppendHistoryKeepsLastRunsAndOnlyWhitelistedFields(t *testing.T) {
	at := time.Date(2026, 12, 1, 2, 15, 0, 0, time.UTC)
	var prev []map[string]any
	for i := 0; i < HistoryLimit; i++ {
		prev = append(prev, map[string]any{"id": fmt.Sprintf("b%d", i), "success": true, "finishedAt": at.Add(time.Duration(i) * time.Hour), "durationSeconds": 3, "bytes": 10, "secret": "leak"})
	}
	b, _ := json.Marshal(prev)
	got := AppendHistory(string(b), Status{ID: "new", Success: false, FinishedAt: at.Add(48 * time.Hour), DurationSeconds: 1})
	if len(got) != HistoryLimit {
		t.Fatalf("len = %d, want %d", len(got), HistoryLimit)
	}
	if got[0].ID != "b1" || got[len(got)-1].ID != "new" || got[len(got)-1].Success {
		t.Fatalf("unexpected order: first %q last %+v", got[0].ID, got[len(got)-1])
	}
	out, _ := json.Marshal(got)
	if strings.Contains(string(out), "leak") || strings.Contains(string(out), "lastSuccessTimestamp") {
		t.Fatalf("history carries extra fields: %s", out)
	}
}

func TestAppendHistoryStartsFreshWithoutOrWithBadHistory(t *testing.T) {
	s := Status{ID: "a", Success: true, FinishedAt: time.Now().UTC()}
	for _, prev := range []string{"", "not json", `{"id":"x"}`} {
		if got := AppendHistory(prev, s); len(got) != 1 || got[0].ID != "a" {
			t.Fatalf("prev %q: got %+v", prev, got)
		}
	}
	// Entries without an id or time are dropped.
	if got := AppendHistory(`[{"id":""},{"id":"ok","finishedAt":"2026-12-01T00:00:00Z"}]`, s); len(got) != 2 || got[0].ID != "ok" {
		t.Fatalf("got %+v", got)
	}
}

func TestStatusDataCarriesLastSuccessAndAddsHistory(t *testing.T) {
	prevStatus, _ := json.Marshal(Status{ID: "old", Success: true, FinishedAt: time.Unix(1767225600, 0).UTC(), LastSuccessTimestamp: 1767225600})
	failed := Status{ID: "new", Success: false, FinishedAt: time.Now().UTC()}
	data, s, e := statusData("backup", failed, map[string]string{"status.json": string(prevStatus)})
	if e != nil {
		t.Fatal(e)
	}
	if s.LastSuccessTimestamp != 1767225600 {
		t.Fatalf("lastSuccessTimestamp = %d", s.LastSuccessTimestamp)
	}
	var h []HistoryEntry
	if json.Unmarshal([]byte(data["history.json"]), &h) != nil || len(h) != 1 || h[0].ID != "new" {
		t.Fatalf("history = %s", data["history.json"])
	}
	if !strings.Contains(data["status.json"], `"lastSuccessTimestamp":1767225600`) || data["metrics"] == "" {
		t.Fatalf("data = %v", data)
	}
	// An older ConfigMap (nil data) still works.
	if _, s, e = statusData("backup", failed, nil); e != nil || s.LastSuccessTimestamp != 0 {
		t.Fatalf("nil previous: %v %+v", e, s)
	}
}
