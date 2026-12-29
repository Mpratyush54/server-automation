package secretmigrate

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"regexp"
	"sort"
	"strings"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/mfa"
)

// DB runs SQL through psql inside the PostgreSQL pod (as `platformctl mfa disable`): the database
// password is read inside the container, values reach psql as variables, never as SQL text. No
// Secret value is ever sent: tokens are matched by their SHA-256.
type DB struct {
	Run      Runner
	Pod      string
	Database string
	// Container is passed to kubectl exec -c when known: "postgres" for a CloudNativePG pod, whose
	// init container otherwise makes kubectl print "Defaulted container" on every statement.
	Container string
}

// inPodScript: $1 is the database, the rest are psql -v arguments.
const inPodScript = `pw() { local v="${!1:-}" f="${1}_FILE"; if [ -z "$v" ] && [ -n "${!f:-}" ]; then v=$(cat "${!f}"); fi; printf "%s" "$v"; }
export PGPASSWORD="$(pw POSTGRES_PASSWORD)"
db="$1"; shift
exec psql -U postgres -d "$db" -X -q -At -v ON_ERROR_STOP=1 "$@" -f -
`

var uuidRe = regexp.MustCompile(`^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$`)
var hashRe = regexp.MustCompile(`^[0-9a-f]{64}$`)

// OpenDB finds the PostgreSQL pod (CloudNativePG primary first) and the platform database, and
// checks that psql answers, before anything is changed.
func OpenDB(run Runner) (*DB, error) {
	container := "postgres" // CloudNativePG's database container
	pod, err := run("", "kubectl", mfa.PrimaryPodArgs()...)
	if pod = strings.TrimSpace(pod); err != nil || pod == "" {
		container = "" // standalone chart: a single container, kubectl picks it
		pod, err = run("", "kubectl", mfa.PodArgs()...)
		pod = strings.TrimSpace(pod)
	}
	if err != nil || pod == "" {
		return nil, fmt.Errorf("PostgreSQL pod not found in namespace %s", mfa.DatabaseNamespace)
	}
	db := mfa.DefaultDatabase
	if out, err := run("", "kubectl", mfa.DatabaseArgs()...); err == nil {
		if raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(out)); err == nil && strings.TrimSpace(string(raw)) != "" {
			db = strings.TrimSpace(string(raw))
		}
	}
	d := &DB{Run: run, Pod: pod, Database: db, Container: container}
	if out, err := d.exec("SELECT 'ok=1';\n", nil); err != nil || !strings.Contains(out, "ok=1") {
		return nil, errors.New("the platform database does not answer")
	}
	return d, nil
}

func (d *DB) exec(sql string, vars map[string]string) (string, error) {
	args := []string{"-n", mfa.DatabaseNamespace, "exec", "-i", d.Pod}
	if d.Container != "" {
		args = append(args, "-c", d.Container)
	}
	args = append(args, "--", "bash", "-ec", inPodScript, "platformctl-secrets", d.Database)
	for _, k := range sortedKeys(vars) {
		args = append(args, "-v", k+"="+vars[k])
	}
	return d.Run(sql, "kubectl", args...)
}

func sortedKeys(m map[string]string) []string {
	keys := make([]string, 0, len(m))
	for k := range m {
		keys = append(keys, k)
	}
	sort.Strings(keys)
	return keys
}

// ListAliasSQL adds the name to the project's extra registry Secret names (at most 5, no
// duplicates) and reports whether it is listed afterwards.
const ListAliasSQL = `BEGIN;
UPDATE project_registry_credentials
   SET extra_secret_names = COALESCE(extra_secret_names, '[]'::jsonb) || to_jsonb(:'name'::text), updated_at = now()
 WHERE project_id = :'project'::uuid
   AND NOT (COALESCE(extra_secret_names, '[]'::jsonb) ? :'name')
   AND jsonb_array_length(COALESCE(extra_secret_names, '[]'::jsonb)) < 5;
SELECT 'listed=' || count(*) FROM project_registry_credentials
 WHERE project_id = :'project'::uuid AND COALESCE(extra_secret_names, '[]'::jsonb) ? :'name';
COMMIT;
`

// CanListAliasSQL reports, without changing anything, whether ListAlias would succeed: the project
// has a registry credential that already lists the name or has room for one more (at most 5).
const CanListAliasSQL = `SELECT 'can=' || count(*) FROM project_registry_credentials
 WHERE project_id = :'project'::uuid
   AND (COALESCE(extra_secret_names, '[]'::jsonb) ? :'name'
        OR jsonb_array_length(COALESCE(extra_secret_names, '[]'::jsonb)) < 5);
`

// CanListAlias is the read-only check run before a Secret is touched.
func (d *DB) CanListAlias(projectID, name string) (bool, error) {
	if !uuidRe.MatchString(projectID) {
		return false, errors.New("namespace label platform.io/project is not a project id")
	}
	out, err := d.exec(CanListAliasSQL, map[string]string{"project": projectID, "name": name})
	if err != nil {
		return false, errors.New("database read failed")
	}
	return strings.Contains(out, "can=1"), nil
}

// ListAlias makes sure name is one of the project's "Also create as" names.
func (d *DB) ListAlias(projectID, name string) (bool, error) {
	if !uuidRe.MatchString(projectID) {
		return false, errors.New("namespace label platform.io/project is not a project id")
	}
	out, err := d.exec(ListAliasSQL, map[string]string{"project": projectID, "name": name})
	if err != nil {
		return false, errors.New("database update failed")
	}
	return strings.Contains(out, "listed=1"), nil
}

// RevokeSQL revokes the project's active, non-managed SDK tokens whose SHA-256 matches, and
// audit-logs each one in the same transaction.
const RevokeSQL = `BEGIN;
WITH revoked AS (
  UPDATE sdk_credentials SET status = 'revoked'
   WHERE project_id = :'project'::uuid AND managed = false AND status = 'active'
     AND encode(sha256(convert_to(token, 'UTF8')), 'hex') = :'hash'
  RETURNING id, name
)
INSERT INTO audit_logs (user_id, action, target_type, target_id, metadata)
  SELECT NULL, 'sdk_token.revoked', 'SdkCredential', id, :'meta'::jsonb || jsonb_build_object('projectId', :'project', 'tokenName', name)
  FROM revoked
RETURNING 'revoked=' || target_id;
COMMIT;
`

// RevokeToken revokes the token with this SHA-256 and returns the revoked credential ids.
func (d *DB) RevokeToken(projectID, hash string, meta map[string]any) ([]string, error) {
	if !uuidRe.MatchString(projectID) || !hashRe.MatchString(hash) {
		return nil, errors.New("not identifiable")
	}
	m, _ := json.Marshal(meta)
	out, err := d.exec(RevokeSQL, map[string]string{"project": projectID, "hash": hash, "meta": string(m)})
	if err != nil {
		return nil, errors.New("database update failed")
	}
	var ids []string
	for _, line := range strings.Split(out, "\n") {
		if line = strings.TrimSpace(line); strings.HasPrefix(line, "revoked=") {
			ids = append(ids, strings.TrimPrefix(line, "revoked="))
		}
	}
	return ids, nil
}

// AuditSQL writes one audit log entry.
const AuditSQL = `INSERT INTO audit_logs (user_id, action, target_type, target_id, metadata)
VALUES (NULL, :'action', :'target_type', NULLIF(:'target', '')::uuid, :'meta'::jsonb);
`

// Audit writes an audit entry. A failure is reported on the outcome (Outcome.AuditError) and
// makes the command exit non-zero.
func (d *DB) Audit(action, targetType, targetID string, meta map[string]any) error {
	if !uuidRe.MatchString(targetID) {
		targetID = ""
	}
	m, _ := json.Marshal(meta)
	_, err := d.exec(AuditSQL, map[string]string{"action": action, "target_type": targetType, "target": targetID, "meta": string(m)})
	return err
}
