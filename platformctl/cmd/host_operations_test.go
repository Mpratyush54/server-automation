package cmd

import (
	"bytes"
	"errors"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/components"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
)

func TestResolvePortalHostOperations(t *testing.T) {
	old := enablePortalHostOpsFlag
	t.Cleanup(func() { enablePortalHostOpsFlag = old })
	cases := []struct {
		flag        bool
		saved, want string
	}{
		{false, "", "false"},    // fresh install: off by default
		{true, "", "true"},      // --enable-portal-host-operations
		{false, "true", "true"}, // re-run keeps the saved choice
		{true, "false", "true"},
	}
	for _, c := range cases {
		enablePortalHostOpsFlag = c.flag
		cfg := &config.Config{PortalHostOperations: c.saved}
		resolvePortalHostOperations(cfg)
		if cfg.PortalHostOperations != c.want {
			t.Errorf("flag=%t saved=%q: got %q, want %q", c.flag, c.saved, cfg.PortalHostOperations, c.want)
		}
	}
	if provisionCmd.Flags().Lookup("enable-portal-host-operations") == nil {
		t.Fatal("provision flag missing")
	}
}

func stubHostOpsCmd(t *testing.T) *[]string {
	t.Helper()
	e, d, s, sv := hostOpsEnable, hostOpsDisable, hostOpsStatus, hostOpsSaveEnv
	t.Cleanup(func() { hostOpsEnable, hostOpsDisable, hostOpsStatus, hostOpsSaveEnv = e, d, s, sv })
	var calls []string
	hostOpsEnable = func() error { calls = append(calls, "enable"); return nil }
	hostOpsDisable = func() error { calls = append(calls, "disable"); return nil }
	hostOpsSaveEnv = func(v string) error { calls = append(calls, "save="+v); return nil }
	return &calls
}

func TestSetHostOperationsAppliesThenSaves(t *testing.T) {
	calls := stubHostOpsCmd(t)
	var out bytes.Buffer
	if err := setHostOperations(&out, true); err != nil {
		t.Fatal(err)
	}
	if err := setHostOperations(&out, false); err != nil {
		t.Fatal(err)
	}
	if strings.Join(*calls, ",") != "enable,save=true,disable,save=false" {
		t.Fatalf("calls %v", *calls)
	}
	if !strings.Contains(out.String(), "PORTAL_HOST_OPERATIONS=true") || !strings.Contains(out.String(), "server command") {
		t.Fatalf("output %q", out.String())
	}

	// A failed apply saves nothing, so .env never claims a state the cluster lacks.
	*calls = nil
	hostOpsEnable = func() error { *calls = append(*calls, "enable"); return errors.New("apply failed") }
	if err := setHostOperations(&out, true); err == nil || strings.Join(*calls, ",") != "enable" {
		t.Fatalf("err %v calls %v", err, *calls)
	}
}

func TestPrintHostOperationsStatus(t *testing.T) {
	stubHostOpsCmd(t)
	for _, c := range []struct {
		st   components.HostOperationsState
		want string
	}{
		{components.HostOperationsState{CanCreateJobs: true, PolicyBound: true}, "Portal host operations: on"},
		{components.HostOperationsState{}, "Turn on with: sudo platformctl host-operations enable"},
		{components.HostOperationsState{CanCreateJobs: true}, "incomplete"},
	} {
		st := c.st
		hostOpsStatus = func() (components.HostOperationsState, error) { return st, nil }
		var out bytes.Buffer
		if err := printHostOperationsStatus(&out); err != nil || !strings.Contains(out.String(), c.want) {
			t.Errorf("%+v: %q %v", c.st, out.String(), err)
		}
	}
}
