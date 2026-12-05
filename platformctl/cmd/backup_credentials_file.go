package cmd

import (
	"fmt"
	"os"
	"strings"

	"github.com/fatih/color"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/installlog"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"
)

// backupCredentialsFile is provision's --backup-credentials-file.
var backupCredentialsFile string

func init() {
	provisionCmd.Flags().StringVar(&backupCredentialsFile, "backup-credentials-file", "",
		"read BACKUP_S3_* settings and keys from this file (KEY=value lines) and delete it once read")
}

// loadBackupCredentialsFile reads BACKUP_S3_* lines from path into c and
// deletes the file straight away: the keys stay in memory until provision
// stores them in Kubernetes Secrets. The file is deleted on every path,
// errors included. Values already set in the environment win.
func loadBackupCredentialsFile(path string, c *config.Config) error {
	if path == "" {
		return nil
	}
	defer func() {
		if err := os.Remove(path); err != nil && !os.IsNotExist(err) {
			color.Yellow("  ⚠ could not delete %s: %v; delete it by hand", path, err)
		}
	}()
	_ = os.Chmod(path, 0o600)
	data, err := os.ReadFile(path)
	if err != nil {
		return fmt.Errorf("--backup-credentials-file: %w", err)
	}
	env := installlog.ParseEnv(string(data))
	redact.Register(env["BACKUP_S3_ACCESS_KEY"], env["BACKUP_S3_SECRET_KEY"])
	b := &c.Backup
	for key, dst := range map[string]*string{
		"BACKUP_S3_ACCESS_KEY": &b.AccessKey, "BACKUP_S3_SECRET_KEY": &b.SecretKey,
		"BACKUP_S3_ENDPOINT": &b.Endpoint, "BACKUP_S3_BUCKET": &b.Bucket,
		"BACKUP_S3_REGION": &b.Region, "BACKUP_S3_PREFIX": &b.Prefix,
	} {
		if v := strings.TrimSpace(env[key]); v != "" && *dst == "" {
			if key == "BACKUP_S3_PREFIX" {
				v = strings.Trim(v, "/")
			}
			*dst = v
		}
	}
	if b.AccessKey == "" || b.SecretKey == "" {
		return fmt.Errorf("--backup-credentials-file: %s needs BACKUP_S3_ACCESS_KEY and BACKUP_S3_SECRET_KEY", path)
	}
	color.Cyan("  · backup keys read from %s; file deleted", path)
	return nil
}
