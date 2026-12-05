package cmd

import (
	"io"

	"github.com/fatih/color"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/components"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/installlog"
)

// legacyBackupSecret returns the cluster's backup target Secret data, used to
// confirm a leftover backup env file is safe to delete.
var legacyBackupSecret = func() (map[string]string, error) {
	t, err := components.ReadBackupTarget()
	if err != nil {
		return nil, err
	}
	return t.SecretData(), nil
}

// startRunLog opens the private, redacted log of a long-running command.
// A failure to open it is reported and the command goes on without it.
var startRunLog = func(name string) *installlog.Session {
	s, err := installlog.Start(installlog.Path(name))
	if err != nil {
		color.Yellow("  ⚠ could not open the log %s: %v", installlog.Path(name), err)
		return nil
	}
	color.Cyan("  Log: %s (mode 0600; credentials removed)", s.Path)
	return s
}

// cleanupLegacyFiles restricts, scrubs or deletes console logs and backup
// credential files that earlier installs left in /root, and reports what it
// did. yes deletes old logs without asking.
func cleanupLegacyFiles(w io.Writer, in io.Reader, yes bool) {
	_, err := installlog.CleanupLegacy(installlog.LegacyOptions{
		Yes:           yes,
		Interactive:   !yes && !cfg.NonInteractive && stdinIsTerminal(),
		In:            in,
		Out:           w,
		ClusterSecret: legacyBackupSecret,
	})
	if err != nil {
		color.Yellow("  ⚠ %v", err)
	}
}
