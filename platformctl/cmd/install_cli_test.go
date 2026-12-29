package cmd

import "testing"

// AUTO_UPGRADE=true must install the patch-upgrade CronJob even when image
// auto-update is off.
func TestAutoUpdateStepRunsForPatchUpgradesAlone(t *testing.T) {
	for _, tc := range []struct {
		update, upgrade, skip bool
	}{
		{false, false, true},
		{true, false, false},
		{false, true, false},
		{true, true, false},
	} {
		c := allOn()
		c.AutoUpdate, c.AutoUpgrade = tc.update, tc.upgrade
		found := false
		for _, s := range provisionGraph(c) {
			if s.name == "auto-update" {
				found = true
				if s.skip != tc.skip {
					t.Errorf("AutoUpdate=%v AutoUpgrade=%v: skip=%v want %v", tc.update, tc.upgrade, s.skip, tc.skip)
				}
			}
		}
		if !found {
			t.Fatal("auto-update step missing")
		}
	}
}

// --config was never read; it is gone rather than silently ignored.
func TestNoConfigFlag(t *testing.T) {
	if rootCmd.PersistentFlags().Lookup("config") != nil {
		t.Fatal("--config is back; it must load the file and every save path must follow it")
	}
}
