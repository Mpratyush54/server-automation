package secretmigrate

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
)

// Options of an --apply run.
type Options struct {
	// Host is recorded in the audit entries.
	Host string
	// KeepTokens skips revoking the SDK token of a deleted SDK secret.
	KeepTokens bool
	// DB runs the database statements (alias list, token revocation, audit).
	DB *DB
}

// Outcome of one finding after --apply.
type Outcome struct {
	Namespace string `json:"namespace"`
	Secret    string `json:"secret"`
	Kind      Kind   `json:"kind"`
	// Result: adopted | deleted | skipped | failed | rolled-back
	Result string `json:"result"`
	Detail string `json:"detail,omitempty"`
	// RevokedTokens are ids of SDK credentials revoked with the secret.
	RevokedTokens []string `json:"revokedTokens,omitempty"`
	// AuditError is set when the change was made but its audit log entry could not be written.
	AuditError string `json:"auditError,omitempty"`
}

// audited records on the outcome that its audit log entry could not be written.
func audited(o Outcome, err error) Outcome {
	if err != nil {
		o.AuditError = "the audit log entry could not be written"
	}
	return o
}

// Apply carries out the adopt and delete actions of the report. Every change is audit-logged;
// a failure in one finding does not stop the others.
func Apply(run Runner, rep Report, opt Options) []Outcome {
	var out []Outcome
	tokens := &tokenIndex{run: run}
	for _, f := range rep.Findings {
		switch {
		case f.Kind == KindRegistry && f.Action == ActionAdopt:
			out = append(out, adopt(run, f, opt))
		case f.Kind == KindSDK && f.Action == ActionDelete:
			out = append(out, deleteSDK(run, f, opt, tokens))
		}
	}
	return out
}

// tokenIndex finds the Secrets, in every environment namespace of a project, that still carry an
// SDK token. The report may cover one namespace only (--namespace), while the same token can sit
// in another environment, so the check before a revocation always looks at all of them. Key
// names are listed without values; PLATFORM_SDK_TOKEN is read only from Secrets that have that
// key, and hashed at once (tokenHash).
type tokenIndex struct {
	run     Runner
	holders map[string][]string // project id -> "ns/name" of Secrets with PLATFORM_SDK_TOKEN
	blind   map[string][]string // project id -> namespaces that could not be listed
	hashes  map[string]string   // "ns/name" -> token hash ("" when it has no token)
	gone    map[string]bool     // "ns/name" deleted in this run
}

func (ix *tokenIndex) load(projectID string) {
	if ix.holders == nil {
		ix.holders, ix.blind, ix.hashes, ix.gone = map[string][]string{}, map[string][]string{}, map[string]string{}, map[string]bool{}
	}
	if _, ok := ix.holders[projectID]; ok {
		return
	}
	ix.holders[projectID] = []string{}
	out, err := kubectl(ix.run, "get", "namespaces", "-l", ProjectLabel+"="+projectID+","+EnvLabel, "-o", "go-template="+NamespaceTemplate)
	if err != nil {
		ix.blind[projectID] = append(ix.blind[projectID], "the project's namespaces")
		return
	}
	for _, n := range ParseNamespaces(out) {
		if n.ProjectID != projectID {
			continue
		}
		list, err := kubectl(ix.run, "-n", n.Name, "get", "secrets", "-o", "go-template="+SecretTemplate)
		if err != nil {
			ix.blind[projectID] = append(ix.blind[projectID], n.Name)
			continue
		}
		for _, s := range ParseSecrets(list) {
			if hasKey(s.Keys, "PLATFORM_SDK_TOKEN") {
				ix.holders[projectID] = append(ix.holders[projectID], n.Name+"/"+s.Name)
			}
		}
	}
}

// usersOf returns the Secrets (other than self) that still carry the token with this hash, and
// the places that could not be checked.
func (ix *tokenIndex) usersOf(projectID, hash, self string) (users, unchecked []string) {
	ix.load(projectID)
	unchecked = append(unchecked, ix.blind[projectID]...)
	for _, ref := range ix.holders[projectID] {
		if ref == self || ix.gone[ref] {
			continue
		}
		h, ok := ix.hashes[ref]
		if !ok {
			parts := strings.SplitN(ref, "/", 2)
			var err error
			if h, err = tokenHash(ix.run, parts[0], parts[1]); err != nil {
				unchecked = append(unchecked, ref)
				continue
			}
			ix.hashes[ref] = h
		}
		if h == hash {
			users = append(users, ref)
		}
	}
	return users, unchecked
}

func outcome(f Finding, result, detail string) Outcome {
	return Outcome{Namespace: f.Namespace, Secret: f.Secret, Kind: f.Kind, Result: result, Detail: detail}
}

// serverFields are dropped from a Secret read back for re-creation.
var serverFields = []string{"resourceVersion", "uid", "creationTimestamp", "managedFields", "selfLink", "generation", "deletionTimestamp", "deletionGracePeriodSeconds"}

func readObject(run Runner, ns, name string) (map[string]any, error) {
	raw, err := kubectl(run, "-n", ns, "get", "secret", name, "-o", "json")
	if err != nil {
		return nil, err
	}
	var obj map[string]any
	if err := json.Unmarshal([]byte(raw), &obj); err != nil {
		return nil, errors.New("secret is not JSON")
	}
	return obj, nil
}

func forCreate(obj map[string]any) map[string]any {
	c := map[string]any{}
	for k, v := range obj {
		if k != "status" {
			c[k] = v
		}
	}
	if md, ok := obj["metadata"].(map[string]any); ok {
		m := map[string]any{}
		for k, v := range md {
			m[k] = v
		}
		for _, f := range serverFields {
			delete(m, f)
		}
		c["metadata"] = m
	}
	return c
}

const lastApplied = "kubectl.kubernetes.io/last-applied-configuration"

// adoptedBody is Cairn's alias in place of the user's Secret: the user's own labels and
// annotations are kept (only Cairn's labels are added or set; kubectl apply's last-applied copy,
// which holds the old data, is dropped), the data and type are Cairn's.
func adoptedBody(f Finding, configB64, resourceVersion string, orig map[string]any) map[string]any {
	body := AliasBody(f, configB64, resourceVersion)
	md := body["metadata"].(map[string]any)
	om, _ := orig["metadata"].(map[string]any)
	if ol, ok := om["labels"].(map[string]any); ok && len(ol) > 0 {
		labels := map[string]any{}
		for k, v := range ol {
			labels[k] = v
		}
		for k, v := range md["labels"].(map[string]any) {
			labels[k] = v
		}
		md["labels"] = labels
	}
	if oa, ok := om["annotations"].(map[string]any); ok && len(oa) > 0 {
		ann := map[string]any{}
		for k, v := range oa {
			// kubectl apply's copy of the old object embeds the old credential: not carried over.
			if k != lastApplied {
				ann[k] = v
			}
		}
		if len(ann) > 0 {
			md["annotations"] = ann
		}
	}
	return body
}

// AliasBody is the Secret Cairn's API writes for an alias (lib/env-secrets.ts buildRegistrySecret).
func AliasBody(f Finding, configB64, resourceVersion string) map[string]any {
	md := map[string]any{
		"name":      f.Secret,
		"namespace": f.Namespace,
		"labels": map[string]any{
			ManagedByLabel: "platform",
			ProjectLabel:   f.ProjectID,
			EnvLabel:       f.Env,
			AliasLabel:     "true",
		},
	}
	if resourceVersion != "" {
		md["resourceVersion"] = resourceVersion
	}
	return map[string]any{
		"apiVersion": "v1", "kind": "Secret", "type": typeDockerConfigJSON,
		"metadata": md,
		"data":     map[string]any{".dockerconfigjson": configB64},
	}
}

func toJSON(v any) string {
	b, _ := json.Marshal(v)
	return string(b)
}

// adopt replaces the user's pull secret with Cairn's alias of the same name, then lists the name
// in the project's "Also create as", so the API keeps the alias current afterwards.
//
//   - same type (dockerconfigjson): one `kubectl replace` guarded by the resourceVersion that was
//     read, so the swap is atomic and a concurrent edit makes it fail without a change;
//   - legacy dockercfg (the type is immutable): delete, then create; if the create fails the
//     user's Secret is created again from the copy held in memory.
//
// The database is checked (read-only) before the Secret is touched and written only after the
// Secret was swapped. If that write fails, the user's Secret is put back, so the project never
// lists an alias that the namespace does not have.
func adopt(run Runner, f Finding, opt Options) Outcome {
	if opt.DB == nil {
		return outcome(f, "skipped", "database not reachable")
	}
	can, err := opt.DB.CanListAlias(f.ProjectID, f.Secret)
	if err != nil {
		return outcome(f, "failed", "could not check the project's registry aliases: "+err.Error()+"; nothing changed")
	}
	if !can {
		return outcome(f, "skipped", "the project has no registry credential, or already lists 5 extra names; nothing changed")
	}
	cfg, err := kubectl(run, "-n", f.Namespace, "get", "secret", RegistrySecret, "-o", `jsonpath={.data.\.dockerconfigjson}`)
	cfg = strings.TrimSpace(cfg)
	if err != nil || cfg == "" {
		return outcome(f, "failed", RegistrySecret+" could not be read; nothing changed")
	}
	orig, err := readObject(run, f.Namespace, f.Secret)
	if err != nil {
		return outcome(f, "failed", "could not read the Secret; nothing changed")
	}
	defer clear(orig)
	meta := map[string]any{"namespace": f.Namespace, "secret": f.Secret, "environment": f.Env, "via": "platformctl secrets migrate", "host": opt.Host}
	sameType := false
	if t, _ := orig["type"].(string); t == typeDockerConfigJSON {
		sameType = true
		rv := ""
		if md, ok := orig["metadata"].(map[string]any); ok {
			rv, _ = md["resourceVersion"].(string)
		}
		if _, err := run(toJSON(adoptedBody(f, cfg, rv, orig)), "kubectl", "replace", "-f", "-"); err != nil {
			return outcome(f, "failed", "replace refused; the Secret is unchanged")
		}
		meta["mode"] = "replace"
	} else {
		meta["mode"] = "recreate"
		if _, err := kubectl(run, "-n", f.Namespace, "delete", "secret", f.Secret); err != nil {
			return outcome(f, "failed", "delete refused; the Secret is unchanged")
		}
		if _, err := run(toJSON(adoptedBody(f, cfg, "", orig)), "kubectl", "create", "-f", "-"); err != nil {
			if _, rerr := run(toJSON(forCreate(orig)), "kubectl", "create", "-f", "-"); rerr != nil {
				meta["rollback"] = "failed"
				return audited(outcome(f, "failed", "creating the alias failed and the original Secret could not be restored; re-create it from your manifests"), opt.DB.Audit("secret_migration.alias_rollback_failed", "Project", f.ProjectID, meta))
			}
			meta["rollback"] = "restored"
			return audited(outcome(f, "rolled-back", "creating the alias failed; the original Secret was restored"), opt.DB.Audit("secret_migration.alias_rolled_back", "Project", f.ProjectID, meta))
		}
	}
	listed, err := opt.DB.ListAlias(f.ProjectID, f.Secret)
	if err != nil || !listed {
		why := "the project's registry aliases could not be updated"
		if err == nil {
			why = "the project's registry aliases changed meanwhile (no credential, or 5 names already)"
		}
		if restoreOriginal(run, f, orig, sameType) {
			meta["rollback"] = "restored"
			return audited(outcome(f, "rolled-back", why+"; the original Secret was restored"), opt.DB.Audit("secret_migration.alias_rolled_back", "Project", f.ProjectID, meta))
		}
		meta["rollback"] = "failed"
		return audited(outcome(f, "failed", why+" and the original Secret could not be restored; re-create it from your manifests"), opt.DB.Audit("secret_migration.alias_rollback_failed", "Project", f.ProjectID, meta))
	}
	what := "replaced in place with Cairn's alias"
	if !sameType {
		what = "re-created as Cairn's alias"
	}
	detail := withOtherEnvs(what, propagateAlias(run, f), meta)
	return audited(outcome(f, "adopted", detail), opt.DB.Audit("secret_migration.alias_adopted", "Project", f.ProjectID, meta))
}

// restoreOriginal puts the user's Secret back after the alias was written but the database was
// not updated: replace it (same type) guarded by the alias's resourceVersion, or delete the
// alias and create the original again (legacy type).
func restoreOriginal(run Runner, f Finding, orig map[string]any, sameType bool) bool {
	body := forCreate(orig)
	if sameType {
		rv, err := kubectl(run, "-n", f.Namespace, "get", "secret", f.Secret, "-o", "jsonpath={.metadata.resourceVersion}")
		if err != nil || strings.TrimSpace(rv) == "" {
			return false
		}
		if md, ok := body["metadata"].(map[string]any); ok {
			md["resourceVersion"] = strings.TrimSpace(rv)
		}
		_, err = run(toJSON(body), "kubectl", "replace", "-f", "-")
		return err == nil
	}
	if _, err := kubectl(run, "-n", f.Namespace, "delete", "secret", f.Secret); err != nil {
		return false
	}
	_, err := run(toJSON(body), "kubectl", "create", "-f", "-")
	return err == nil
}

// aliasSpread is where propagateAlias wrote the alias, and where it left a Secret alone.
type aliasSpread struct {
	Written []string // environment names
	Foreign []string // environment names with a Secret of that name Cairn did not create
	Failed  []string // environment names where the write was refused
}

// withOtherEnvs adds the other environments to the outcome detail and the audit metadata.
func withOtherEnvs(detail string, s aliasSpread, meta map[string]any) string {
	if len(s.Written) > 0 {
		meta["alsoWritten"] = s.Written
		detail += "; also written in " + strings.Join(s.Written, ", ")
	}
	if len(s.Foreign) > 0 {
		meta["leftAlone"] = s.Foreign
		detail += "; not written in " + strings.Join(s.Foreign, ", ") + " (a Secret of that name exists there that Cairn did not create)"
	}
	if len(s.Failed) > 0 {
		meta["writeFailed"] = s.Failed
		detail += "; could not be written in " + strings.Join(s.Failed, ", ") + " (the next deploy there writes it)"
	}
	return detail
}

// aliasStatePath prints resourceVersion|managed-by|registry-alias of a Secret (no data).
const aliasStatePath = `{.metadata.resourceVersion}{"|"}{.metadata.labels.app\.kubernetes\.io/managed-by}{"|"}{.metadata.labels.platform\.io/registry-alias}`

// propagateAlias writes the adopted alias in the project's other environment namespaces, next to
// their cairn-registry, as the API does when the credential is saved (lib/env-secrets.ts
// applyRegistrySecret). Without it, the alias reached the other environments only on their next
// deploy or credential save: the API's namespace-baseline reconcile cannot see aliases, because
// its RBAC reads only cairn-sdk, cairn-registry and cairn-env. A Secret of that name that Cairn
// did not create is left alone; an environment without cairn-registry gets the alias with it on
// its first deploy. Only names, labels and resourceVersions are read, never another Secret's data.
func propagateAlias(run Runner, f Finding) aliasSpread {
	var s aliasSpread
	out, err := kubectl(run, "get", "namespaces", "-l", ProjectLabel+"="+f.ProjectID+","+EnvLabel, "-o", "go-template="+NamespaceTemplate)
	if err != nil {
		return s
	}
	for _, ns := range ParseNamespaces(out) {
		if ns.Name == f.Namespace || ns.ProjectID != f.ProjectID {
			continue
		}
		cfg, err := kubectl(run, "-n", ns.Name, "get", "secret", RegistrySecret, "--ignore-not-found", "-o", `jsonpath={.data.\.dockerconfigjson}`)
		if cfg = strings.TrimSpace(cfg); err != nil || cfg == "" {
			continue
		}
		g := f
		g.Namespace, g.Env = ns.Name, ns.Env
		env := ns.Env
		if env == "" {
			env = ns.Name
		}
		cur, err := kubectl(run, "-n", ns.Name, "get", "secret", f.Secret, "--ignore-not-found", "-o", "jsonpath="+aliasStatePath)
		if err != nil {
			s.Failed = append(s.Failed, env)
			continue
		}
		verb, rv := "create", ""
		if cur = strings.TrimSpace(cur); cur != "" {
			parts := strings.Split(cur, "|")
			if len(parts) < 3 || parts[1] != "platform" || parts[2] != "true" {
				s.Foreign = append(s.Foreign, env)
				continue
			}
			verb, rv = "replace", parts[0]
		}
		if _, err := run(toJSON(AliasBody(g, cfg, rv)), "kubectl", verb, "-f", "-"); err != nil {
			s.Failed = append(s.Failed, env)
			continue
		}
		s.Written = append(s.Written, env)
	}
	return s
}

// tokenHash reads PLATFORM_SDK_TOKEN of a Secret and returns its SHA-256 (hex); the value is
// cleared at once. "" when the Secret has no token.
func tokenHash(run Runner, ns, name string) (string, error) {
	out, err := kubectl(run, "-n", ns, "get", "secret", name, "-o", "jsonpath={.data.PLATFORM_SDK_TOKEN}")
	if err != nil {
		return "", err
	}
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(out))
	if err != nil {
		return "", errors.New("token is not base64")
	}
	defer clear(raw)
	tok := []byte(strings.TrimSpace(string(raw)))
	defer clear(tok)
	if len(tok) == 0 {
		return "", nil
	}
	sum := sha256.Sum256(tok)
	return hex.EncodeToString(sum[:]), nil
}

// deleteSDK deletes an SDK secret after checking again that no workload references it, then
// revokes the token it carried if Cairn issued it for this project (not a managed cairn-sdk token).
func deleteSDK(run Runner, f Finding, opt Options, tokens *tokenIndex) Outcome {
	if opt.DB == nil {
		return outcome(f, "skipped", "database not reachable")
	}
	raw, err := kubectl(run, "-n", f.Namespace, "get", WorkloadKinds, "-o", "json")
	if err != nil {
		return outcome(f, "failed", "could not re-check the workloads; nothing changed")
	}
	uses, err := ParseUses(raw)
	if err != nil {
		return outcome(f, "failed", "could not re-check the workloads; nothing changed")
	}
	if n := len(uses[f.Secret]); n > 0 {
		return outcome(f, "skipped", fmt.Sprintf("now referenced by %s; not deleted", uses[f.Secret][0].Workload))
	}
	hash := ""
	if !opt.KeepTokens && hasKey(f.Keys, "PLATFORM_SDK_TOKEN") {
		hash, _ = tokenHash(run, f.Namespace, f.Secret)
	}
	if _, err := kubectl(run, "-n", f.Namespace, "delete", "secret", f.Secret); err != nil {
		return outcome(f, "failed", "delete refused; the Secret is unchanged")
	}
	meta := map[string]any{"namespace": f.Namespace, "secret": f.Secret, "environment": f.Env, "replacement": SDKSecret, "via": "platformctl secrets migrate", "host": opt.Host}
	o := audited(outcome(f, "deleted", ""), opt.DB.Audit("secret_migration.sdk_secret_deleted", "Project", f.ProjectID, meta))
	self := f.Namespace + "/" + f.Secret
	var users, unchecked []string
	if !opt.KeepTokens && hash != "" {
		tokens.load(f.ProjectID)
		tokens.gone[self] = true
		users, unchecked = tokens.usersOf(f.ProjectID, hash, self)
	}
	switch {
	case opt.KeepTokens || hash == "":
		o.Detail = "token left as it is"
	case len(users) > 0:
		o.Detail = "token not revoked: still in " + strings.Join(users, ", ")
	case len(unchecked) > 0:
		o.Detail = "token not revoked: could not check " + strings.Join(unchecked, ", ") + " for it; revoke it in the portal once nothing uses it"
	default:
		ids, err := opt.DB.RevokeToken(f.ProjectID, hash, meta)
		switch {
		case err != nil:
			o.Detail = "token could not be revoked: " + err.Error()
		case len(ids) == 0:
			o.Detail = "its token is not an active Cairn SDK token of this project; nothing revoked"
		default:
			o.RevokedTokens = ids
			o.Detail = fmt.Sprintf("revoked %d SDK token(s)", len(ids))
		}
	}
	return o
}
