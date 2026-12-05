package config

import "github.com/Mpratyush54/SERVER-automation/platformctl/internal/redact"

// SecretValues lists every credential the configuration holds (generated,
// typed at a prompt or read from the environment). Empty values are skipped.
func (c *Config) SecretValues() []string {
	all := []string{
		c.AdminPassword, c.GitHubToken,
		c.PostgresPassword, c.MongoPassword, c.RedisPassword,
		c.MinioAccessKey, c.MinioSecretKey,
		c.JWTSecret, c.SecretsEncryptionKey, c.WebhookSecret,
		c.ArgoCDPassword, c.GrafanaPassword, c.PortainerPassword,
		c.OIDCSecretGrafana, c.OIDCSecretArgoCD, c.OIDCSecretPortainer, c.OIDCSecretOAuth2Proxy, c.OIDCSecretMinio,
		c.Backup.AccessKey, c.Backup.SecretKey,
		c.Cluster.EtcdS3AccessKey, c.Cluster.EtcdS3SecretKey,
	}
	out := all[:0]
	for _, v := range all {
		if v != "" {
			out = append(out, v)
		}
	}
	return out
}

// RegisterSecrets hands the configuration's credentials to the redactor so
// they never reach the terminal log or a step log. Call it again after new
// values are generated or entered.
func (c *Config) RegisterSecrets() { redact.Register(c.SecretValues()...) }
