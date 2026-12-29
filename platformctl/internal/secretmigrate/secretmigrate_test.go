package secretmigrate

import (
	"bytes"
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"strings"
	"testing"
	"text/template"
)

const (
	projectID = "11111111-2222-3333-4444-555555555555"
	ns        = "shop-production"
	userToken = "sdk_live_0123456789abcdef0123456789abcdef"
)

func b64(s string) string { return base64.StdEncoding.EncodeToString([]byte(s)) }

func dockerConfig(hosts ...string) string {
	auths := map[string]any{}
	for _, h := range hosts {
		auths[h] = map[string]string{"username": "u", "password": "hunter2-secret", "auth": b64("u:hunter2-secret")}
	}
	b, _ := json.Marshal(map[string]any{"auths": auths})
	return b64(string(b))
}

type call struct {
	stdin string
	args  []string
}

// fakeKube answers kubectl calls from canned data and records every call.
type fakeKube struct {
	calls     []call
	secrets   string            // SecretTemplate output
	workloads string            // workload list JSON
	values    map[string]string // "name/jsonpath" -> output
	objects   map[string]string // name -> full JSON
	fail      map[string]bool   // "verb" or "verb name" -> error
	dbOut     map[string]string // SQL prefix -> output
	dbFail    map[string]bool   // SQL prefix -> error
	nsList    string            // NamespaceTemplate output (default: ns only)
	noList    map[string]bool   // namespaces whose Secrets cannot be listed
}

func (f *fakeKube) run(stdin, name string, args ...string) (string, error) {
	f.calls = append(f.calls, call{stdin, append([]string(nil), args...)})
	j := strings.Join(args, " ")
	switch {
	case strings.Contains(j, " exec -i "):
		for prefix := range f.dbFail {
			if strings.Contains(stdin, prefix) {
				return "", errors.New("psql failed")
			}
		}
		for prefix, out := range f.dbOut {
			if strings.Contains(stdin, prefix) {
				return out, nil
			}
		}
		return "", nil
	case strings.Contains(j, "-n databases get pods"):
		return "postgresql-0", nil
	case strings.Contains(j, "secret platform-env"):
		return b64("platform"), nil
	case strings.HasPrefix(j, "get namespaces"):
		if f.nsList != "" {
			return f.nsList, nil
		}
		return ns + "\t" + projectID + "\tproduction\n", nil
	case strings.Contains(j, "get secrets -o go-template"):
		if f.noList[args[1]] {
			return "", errors.New("forbidden")
		}
		return f.secrets, nil
	case strings.Contains(j, "get "+WorkloadKinds):
		return f.workloads, nil
	case strings.Contains(j, "get secret ") && strings.Contains(j, "jsonpath="):
		secret := args[4]
		path := strings.TrimPrefix(args[len(args)-1], "jsonpath=")
		if v, ok := f.values[args[1]+"/"+secret+"/"+path]; ok && args[0] == "-n" {
			return v, nil // namespace-specific answer
		}
		return f.values[secret+"/"+path], nil
	case strings.Contains(j, "get secret ") && strings.HasSuffix(j, "-o json"):
		return f.objects[args[4]], nil
	case len(args) > 0 && (args[0] == "replace" || args[0] == "create"):
		if f.fail[args[0]] {
			if args[0] == "create" && strings.Contains(stdin, `"registry-alias":"true"`) == false && strings.Contains(stdin, AliasLabel) == false {
				return "", nil // the rollback create succeeds
			}
			return "", errors.New(args[0] + " refused")
		}
		return "", nil
	case strings.Contains(j, " delete secret "):
		if f.fail["delete"] {
			return "", errors.New("delete refused")
		}
		return "", nil
	}
	return "", errors.New("unexpected kubectl " + j)
}

func (f *fakeKube) count(sub string) int {
	n := 0
	for _, c := range f.calls {
		if strings.Contains(strings.Join(c.args, " "), sub) {
			n++
		}
	}
	return n
}

const workloadsJSON = `{"items":[
 {"kind":"Deployment","metadata":{"name":"web"},"spec":{"template":{"spec":{
   "imagePullSecrets":[{"name":"ghcr-pull"}],
   "containers":[{"name":"app","image":"ghcr.io/acme/web:1","envFrom":[{"secretRef":{"name":"app-sdk"}}],
     "env":[{"name":"DB_URL","valueFrom":{"secretKeyRef":{"name":"db","key":"url"}}}]}]}}}},
 {"kind":"CronJob","metadata":{"name":"nightly"},"spec":{"jobTemplate":{"spec":{"template":{"spec":{
   "containers":[{"name":"job","image":"ghcr.io/acme/job:1","env":[{"name":"PLATFORM_SDK_TOKEN","valueFrom":{"secretKeyRef":{"name":"job-sdk","key":"PLATFORM_SDK_TOKEN"}}}]}]}}}}}},
 {"kind":"Pod","metadata":{"name":"web-abc","ownerReferences":[{"kind":"ReplicaSet","name":"web-1"}]},"spec":{
   "containers":[{"name":"app","envFrom":[{"secretRef":{"name":"old-sdk"}}]}]}}
]}`

func secretLine(name, typ, managed, alias, keys string) string {
	return strings.Join([]string{name, typ, managed, alias, keys}, "\t") + "\n"
}

func scenario() *fakeKube {
	return &fakeKube{
		secrets: secretLine("cairn-registry", typeDockerConfigJSON, "platform", "<no value>", ".dockerconfigjson,") +
			secretLine("cairn-sdk", typeOpaque, "platform", "<no value>", "PLATFORM_ENVIRONMENT,PLATFORM_PROJECT_NAME,PLATFORM_SDK_TOKEN,PLATFORM_URL,") +
			secretLine("ghcr-pull", typeDockerConfigJSON, "<no value>", "<no value>", ".dockerconfigjson,") +
			secretLine("hub-pull", typeDockerConfigJSON, "", "", ".dockerconfigjson,") +
			secretLine("multi-pull", typeDockerConfigJSON, "", "", ".dockerconfigjson,") +
			secretLine("legacy-pull", typeDockerCfg, "", "", ".dockercfg,") +
			secretLine("already-alias", typeDockerConfigJSON, "platform", "true", ".dockerconfigjson,") +
			secretLine("app-sdk", typeOpaque, "", "", "PLATFORM_SDK_TOKEN,PLATFORM_URL,STRIPE_KEY,") +
			secretLine("job-sdk", typeOpaque, "", "", "PLATFORM_SDK_TOKEN,") +
			secretLine("old-sdk", typeOpaque, "", "", "PLATFORM_SDK_TOKEN,PLATFORM_URL,") +
			secretLine("mixed-sdk", typeOpaque, "", "", "PLATFORM_URL,SMTP_PASSWORD,") +
			secretLine("db", typeOpaque, "", "", "url,") +
			strings.TrimSuffix(secretLine("helm-pull", typeDockerConfigJSON, "Helm", "", ".dockerconfigjson,"), "\n") + "\thelm,\n" +
			strings.TrimSuffix(secretLine("argo-pull", typeDockerConfigJSON, "", "", ".dockerconfigjson,"), "\n") + "\targocd,\n" +
			strings.TrimSuffix(secretLine("argo-sdk", typeOpaque, "", "", "PLATFORM_SDK_TOKEN,PLATFORM_URL,"), "\n") + "\targocd,\n" +
			secretLine("tf-pull", typeDockerConfigJSON, "terraform", "", ".dockerconfigjson,"),
		workloads: workloadsJSON,
		values: map[string]string{
			`cairn-registry/{.data.\.dockerconfigjson}`: dockerConfig("ghcr.io"),
			`ghcr-pull/{.data.\.dockerconfigjson}`:      dockerConfig("https://GHCR.io/v1/"),
			`hub-pull/{.data.\.dockerconfigjson}`:       dockerConfig("https://index.docker.io/v1/"),
			`multi-pull/{.data.\.dockerconfigjson}`:     dockerConfig("ghcr.io", "quay.io"),
			`legacy-pull/{.data.\.dockercfg}`:           b64(`{"ghcr.io":{"auth":"eDp5"}}`),
			`old-sdk/{.data.PLATFORM_SDK_TOKEN}`:        b64(userToken),
			`helm-pull/{.data.\.dockerconfigjson}`:      dockerConfig("ghcr.io"),
			`argo-pull/{.data.\.dockerconfigjson}`:      dockerConfig("ghcr.io"),
			`tf-pull/{.data.\.dockerconfigjson}`:        dockerConfig("ghcr.io"),
		},
		objects: map[string]string{
			"ghcr-pull":   `{"apiVersion":"v1","kind":"Secret","type":"kubernetes.io/dockerconfigjson","metadata":{"name":"ghcr-pull","namespace":"` + ns + `","resourceVersion":"42","uid":"u-1","labels":{"team":"payments","platform.io/env":"wrong"},"annotations":{"owner":"ops@acme.test","kubectl.kubernetes.io/last-applied-configuration":"{\"data\":\"b2xk\"}"}},"data":{".dockerconfigjson":"b2xk"}}`,
			"legacy-pull": `{"apiVersion":"v1","kind":"Secret","type":"kubernetes.io/dockercfg","metadata":{"name":"legacy-pull","namespace":"` + ns + `","resourceVersion":"7","uid":"u-2","creationTimestamp":"2026-01-01T00:00:00Z","labels":{"team":"a"}},"data":{".dockercfg":"b2xk"}}`,
		},
		fail:  map[string]bool{},
		dbOut: map[string]string{"SELECT 'ok=1'": "ok=1\n", "SELECT 'can='": "can=1\n", "UPDATE project_registry_credentials": "listed=1\n", "UPDATE sdk_credentials": "revoked=99999999-0000-0000-0000-000000000001\n"},
	}
}

func byName(t *testing.T, rep Report) map[string]Finding {
	t.Helper()
	m := map[string]Finding{}
	for _, f := range rep.Findings {
		m[f.Secret] = f
	}
	return m
}

func TestTemplatesPrintNoValues(t *testing.T) {
	fixtureValue := b64("fixture-" + "value") // built at runtime: not a credential
	list := map[string]any{"items": []any{
		map[string]any{"metadata": map[string]any{"name": "ghcr-pull"}, "type": typeDockerConfigJSON,
			"data": map[string]any{".dockerconfigjson": fixtureValue}},
		map[string]any{"metadata": map[string]any{"name": "cairn-sdk", "labels": map[string]any{ManagedByLabel: "platform"}}, "type": typeOpaque,
			"data": map[string]any{"PLATFORM_SDK_TOKEN": fixtureValue, "PLATFORM_URL": "aHR0cA=="}},
		map[string]any{"metadata": map[string]any{"name": "chart-pull", "labels": map[string]any{ManagedByLabel: "Helm"},
			"annotations": map[string]any{"meta.helm.sh/release-name": "web", "argocd.argoproj.io/tracking-id": "shop:/Secret:ns/chart-pull"}},
			"type": typeDockerConfigJSON, "data": map[string]any{".dockerconfigjson": fixtureValue}},
		map[string]any{"metadata": map[string]any{"name": "flux-pull", "labels": map[string]any{"kustomize.toolkit.fluxcd.io/name": "apps"}},
			"type": typeDockerConfigJSON, "data": map[string]any{".dockerconfigjson": fixtureValue}},
	}}
	var buf bytes.Buffer
	if err := template.Must(template.New("s").Parse(SecretTemplate)).Execute(&buf, list); err != nil {
		t.Fatal(err)
	}
	out := buf.String()
	if strings.Contains(out, fixtureValue) || strings.Contains(out, "aHR0cA==") {
		t.Fatalf("template printed a value: %q", out)
	}
	got := ParseSecrets(out)
	if len(got) != 4 || got[0].Name != "ghcr-pull" || got[0].Managed || got[0].Tool != "" || got[1].Name != "cairn-sdk" || !got[1].Managed || got[1].Tool != "" ||
		strings.Join(got[1].Keys, ",") != "PLATFORM_SDK_TOKEN,PLATFORM_URL" || got[2].Tool != "Argo CD" || got[3].Tool != "Flux" {
		t.Fatalf("parsed %+v from %q", got, out)
	}
	nsList := map[string]any{"items": []any{map[string]any{"metadata": map[string]any{"name": ns, "labels": map[string]any{ProjectLabel: projectID, EnvLabel: "production"}}}}}
	buf.Reset()
	if err := template.Must(template.New("n").Parse(NamespaceTemplate)).Execute(&buf, nsList); err != nil {
		t.Fatal(err)
	}
	if n := ParseNamespaces(buf.String()); len(n) != 1 || n[0] != (Namespace{ns, projectID, "production"}) {
		t.Fatalf("namespaces %+v", n)
	}
}

func TestDetectClassifiesHandMadeSecrets(t *testing.T) {
	f := scenario()
	rep, err := Detect(f.run, "")
	if err != nil {
		t.Fatal(err)
	}
	m := byName(t, rep)
	want := map[string]Action{
		"ghcr-pull": ActionAdopt, "legacy-pull": ActionAdopt, "multi-pull": ActionKeep,
		"app-sdk": ActionChangeManifests, "job-sdk": ActionChangeManifests, "old-sdk": ActionDelete, "mixed-sdk": ActionKeep,
		"helm-pull": ActionKeep, "argo-pull": ActionKeep, "argo-sdk": ActionKeep, "tf-pull": ActionKeep,
	}
	if len(m) != len(want) {
		t.Fatalf("findings %v", m)
	}
	for name, a := range want {
		if m[name].Action != a {
			t.Errorf("%s: action %s, want %s (%s)", name, m[name].Action, a, m[name].Reason)
		}
	}
	for _, skip := range []string{"hub-pull", "already-alias", "cairn-sdk", "cairn-registry", "db"} {
		if _, ok := m[skip]; ok {
			t.Errorf("%s must not be a finding", skip)
		}
	}
	for name, tool := range map[string]string{"helm-pull": "Helm", "argo-pull": "Argo CD", "argo-sdk": "Argo CD", "tf-pull": "terraform"} {
		if !strings.HasPrefix(m[name].Reason, "managed by "+tool+", left alone") {
			t.Errorf("%s: reason %q", name, m[name].Reason)
		}
	}
	if got := m["ghcr-pull"].Hosts; len(got) != 1 || got[0] != "ghcr.io" {
		t.Errorf("hosts %v", got)
	}
	if len(m["app-sdk"].ExtraKeys) != 1 || !strings.Contains(strings.Join(m["app-sdk"].Manifest, "\n"), "add `envFrom: [{ secretRef: { name: cairn-sdk } }]`") {
		t.Errorf("app-sdk manifest %v", m["app-sdk"].Manifest)
	}
	if !strings.Contains(strings.Join(m["job-sdk"].Manifest, "\n"), "CronJob/nightly, container job: `secretKeyRef: { name: job-sdk, key: PLATFORM_SDK_TOKEN }` -> `secretKeyRef: { name: cairn-sdk") {
		t.Errorf("job-sdk manifest %v", m["job-sdk"].Manifest)
	}
	// The owned pod's reference to old-sdk does not count: its owner's template is what matters.
	if len(m["old-sdk"].Uses) != 0 {
		t.Errorf("old-sdk uses %v", m["old-sdk"].Uses)
	}
	// Detection never reads an SDK token and never runs a write.
	if f.count("PLATFORM_SDK_TOKEN}") != 0 || f.count("replace") != 0 || f.count("delete") != 0 || f.count("create") != 0 {
		t.Fatalf("detection made unexpected calls: %+v", f.calls)
	}
	for _, c := range f.calls {
		if strings.Contains(strings.Join(c.args, " "), "get secrets -o json") {
			t.Fatal("detection listed Secret values")
		}
	}
}

func TestDetectWithoutCairnRegistryOffersNoPullAdoption(t *testing.T) {
	f := scenario()
	f.secrets = strings.Replace(f.secrets, secretLine("cairn-registry", typeDockerConfigJSON, "platform", "<no value>", ".dockerconfigjson,"), "", 1)
	rep, err := Detect(f.run, ns)
	if err != nil {
		t.Fatal(err)
	}
	for _, x := range rep.Findings {
		if x.Kind == KindRegistry {
			t.Fatalf("pull secret %s offered without a stored credential", x.Secret)
		}
	}
	if _, err := Detect(f.run, "other-ns"); err == nil {
		t.Fatal("unknown namespace must be refused")
	}
}

func applyWith(t *testing.T, f *fakeKube, only ...string) []Outcome {
	t.Helper()
	rep, err := Detect(f.run, "")
	if err != nil {
		t.Fatal(err)
	}
	keep := map[string]bool{}
	for _, n := range only {
		keep[n] = true
	}
	var sel Report
	for _, x := range rep.Findings {
		if keep[x.Secret] {
			sel.Findings = append(sel.Findings, x)
		}
	}
	db, err := OpenDB(f.run)
	if err != nil {
		t.Fatal(err)
	}
	f.calls = nil
	return Apply(f.run, sel, Options{Host: "node-1", DB: db})
}

func TestAdoptReplacesInPlaceWithResourceVersion(t *testing.T) {
	f := scenario()
	out := applyWith(t, f, "ghcr-pull")
	if len(out) != 1 || out[0].Result != "adopted" {
		t.Fatalf("outcome %+v", out)
	}
	var replaced *call
	for i, c := range f.calls {
		if c.args[0] == "replace" {
			replaced = &f.calls[i]
		}
		if strings.Contains(strings.Join(c.args, " "), "delete") {
			t.Fatal("same-type adoption must not delete")
		}
	}
	if replaced == nil {
		t.Fatal("no replace")
	}
	var body map[string]any
	if err := json.Unmarshal([]byte(replaced.stdin), &body); err != nil {
		t.Fatal(err)
	}
	md := body["metadata"].(map[string]any)
	labels := md["labels"].(map[string]any)
	if md["resourceVersion"] != "42" || labels[AliasLabel] != "true" || labels[ManagedByLabel] != "platform" || labels[ProjectLabel] != projectID || labels[EnvLabel] != "production" {
		t.Fatalf("alias body %v", body)
	}
	// The user's own labels and annotations stay; kubectl apply's copy of the old data does not.
	ann, _ := md["annotations"].(map[string]any)
	if labels["team"] != "payments" || ann["owner"] != "ops@acme.test" || ann["kubectl.kubernetes.io/last-applied-configuration"] != nil {
		t.Fatalf("metadata not kept: labels %v annotations %v", labels, ann)
	}
	if body["data"].(map[string]any)[".dockerconfigjson"] != dockerConfig("ghcr.io") {
		t.Fatal("alias must carry cairn-registry's data")
	}
	// Checked (read-only) before the swap; listed in the project's aliases and audit-logged after it.
	sqls := dbStdins(f)
	if len(sqls) != 3 || !strings.Contains(sqls[0], "SELECT 'can='") || !strings.Contains(sqls[1], "UPDATE project_registry_credentials") || !strings.Contains(sqls[2], "INSERT INTO audit_logs") {
		t.Fatalf("db calls %v", sqls)
	}
	replaceAt, listAt := -1, -1
	for i, c := range f.calls {
		if c.args[0] == "replace" && replaceAt < 0 {
			replaceAt = i
		}
		if strings.Contains(c.stdin, "UPDATE project_registry_credentials") {
			listAt = i
		}
	}
	if replaceAt < 0 || listAt < replaceAt {
		t.Fatalf("the alias must be listed only after the Secret was replaced: %+v", f.calls)
	}
	if !strings.Contains(strings.Join(lastExecArgs(f), " "), "action=secret_migration.alias_adopted") {
		t.Fatalf("audit args %v", lastExecArgs(f))
	}
}

func TestAdoptLegacyTypeRollsBackWhenCreateFails(t *testing.T) {
	f := scenario()
	f.fail["create"] = true
	out := applyWith(t, f, "legacy-pull")
	if len(out) != 1 || out[0].Result != "rolled-back" {
		t.Fatalf("outcome %+v", out)
	}
	var creates []call
	deleted := false
	for _, c := range f.calls {
		if c.args[0] == "create" {
			creates = append(creates, c)
		}
		if strings.Contains(strings.Join(c.args, " "), "delete secret legacy-pull") {
			deleted = true
		}
	}
	if !deleted || len(creates) != 2 {
		t.Fatalf("want delete + alias create + restore, got %+v", f.calls)
	}
	var restored map[string]any
	if err := json.Unmarshal([]byte(creates[1].stdin), &restored); err != nil {
		t.Fatal(err)
	}
	md := restored["metadata"].(map[string]any)
	if restored["type"] != typeDockerCfg || md["labels"].(map[string]any)["team"] != "a" || md["resourceVersion"] != nil || md["uid"] != nil || md["creationTimestamp"] != nil {
		t.Fatalf("restored body %v", restored)
	}
	if !strings.Contains(strings.Join(lastExecArgs(f), " "), "action=secret_migration.alias_rolled_back") {
		t.Fatalf("rollback not audited: %v", lastExecArgs(f))
	}
}

func TestAdoptSkipsWhenAliasCannotBeListed(t *testing.T) {
	f := scenario()
	f.dbOut["SELECT 'can='"] = "can=0\n"
	out := applyWith(t, f, "ghcr-pull")
	if out[0].Result != "skipped" || f.count("replace") != 0 {
		t.Fatalf("outcome %+v calls %+v", out, f.calls)
	}
	for _, s := range dbStdins(f) {
		if strings.Contains(s, "UPDATE project_registry_credentials") {
			t.Fatal("a skipped adoption must not write the alias list")
		}
	}
}

func TestAdoptPutsTheSecretBackWhenTheAliasListFails(t *testing.T) {
	f := scenario()
	f.dbFail = map[string]bool{"UPDATE project_registry_credentials": true}
	f.values["ghcr-pull/{.metadata.resourceVersion}"] = "43"
	out := applyWith(t, f, "ghcr-pull")
	if len(out) != 1 || out[0].Result != "rolled-back" || !strings.Contains(out[0].Detail, "original Secret was restored") {
		t.Fatalf("outcome %+v", out)
	}
	var replaces []call
	for _, c := range f.calls {
		if c.args[0] == "replace" {
			replaces = append(replaces, c)
		}
	}
	if len(replaces) != 2 {
		t.Fatalf("want alias replace + restore, got %+v", f.calls)
	}
	var restored map[string]any
	if err := json.Unmarshal([]byte(replaces[1].stdin), &restored); err != nil {
		t.Fatal(err)
	}
	md := restored["metadata"].(map[string]any)
	if md["resourceVersion"] != "43" || md["uid"] != nil || restored["data"].(map[string]any)[".dockerconfigjson"] != "b2xk" {
		t.Fatalf("restored body %v", restored)
	}
	if md["labels"] != nil && md["labels"].(map[string]any)[AliasLabel] != nil {
		t.Fatal("the restored Secret must not carry the alias label")
	}
	if !strings.Contains(strings.Join(lastExecArgs(f), " "), "action=secret_migration.alias_rolled_back") {
		t.Fatalf("rollback not audited: %v", lastExecArgs(f))
	}
	// Nothing was written to the other environments.
	if f.count("create") != 0 {
		t.Fatalf("alias spread despite the failure: %+v", f.calls)
	}
}

func TestAdoptWritesAliasInOtherEnvironments(t *testing.T) {
	const other = "99999999-8888-7777-6666-555555555555"
	f := scenario()
	f.nsList = "shop-development\t" + projectID + "\tdevelopment\n" +
		"shop-preview\t" + projectID + "\tpreview\n" +
		ns + "\t" + projectID + "\tproduction\n" +
		"shop-qa\t" + projectID + "\tqa\n" +
		"shop-staging\t" + projectID + "\tstaging\n" +
		"elsewhere\t" + other + "\tproduction\n"
	cfgPath := `{.data.\.dockerconfigjson}`
	f.values["shop-staging/cairn-registry/"+cfgPath] = dockerConfig("ghcr.io", "staging")
	f.values["shop-preview/cairn-registry/"+cfgPath] = "" // not deployed yet: skipped
	f.values["shop-development/ghcr-pull/"+aliasStatePath] = "9|platform|true"
	f.values["shop-qa/ghcr-pull/"+aliasStatePath] = "5||" // the user's own Secret
	rep, err := Detect(f.run, ns)
	if err != nil {
		t.Fatal(err)
	}
	var sel Report
	for _, x := range rep.Findings {
		if x.Secret == "ghcr-pull" {
			sel.Findings = append(sel.Findings, x)
		}
	}
	db, err := OpenDB(f.run)
	if err != nil {
		t.Fatal(err)
	}
	f.calls = nil
	out := Apply(f.run, sel, Options{Host: "node-1", DB: db})
	if len(out) != 1 || out[0].Result != "adopted" {
		t.Fatalf("outcome %+v", out)
	}
	if !strings.Contains(out[0].Detail, "also written in development, staging") || !strings.Contains(out[0].Detail, "not written in qa") {
		t.Fatalf("detail %q", out[0].Detail)
	}
	writes := map[string]map[string]any{} // namespace -> body
	verbs := map[string]string{}
	for _, c := range f.calls {
		if c.args[0] != "replace" && c.args[0] != "create" {
			continue
		}
		var body map[string]any
		if err := json.Unmarshal([]byte(c.stdin), &body); err != nil {
			t.Fatal(err)
		}
		n := body["metadata"].(map[string]any)["namespace"].(string)
		writes[n], verbs[n] = body, c.args[0]
	}
	if len(writes) != 3 || verbs[ns] != "replace" || verbs["shop-development"] != "replace" || verbs["shop-staging"] != "create" {
		t.Fatalf("writes %v", verbs)
	}
	st := writes["shop-staging"]
	md := st["metadata"].(map[string]any)
	labels := md["labels"].(map[string]any)
	if md["name"] != "ghcr-pull" || md["resourceVersion"] != nil || labels[EnvLabel] != "staging" || labels[AliasLabel] != "true" || labels[ProjectLabel] != projectID {
		t.Fatalf("staging alias %v", st)
	}
	if st["data"].(map[string]any)[".dockerconfigjson"] != dockerConfig("ghcr.io", "staging") {
		t.Fatal("the alias must carry that namespace's cairn-registry data")
	}
	if writes["shop-development"]["metadata"].(map[string]any)["resourceVersion"] != "9" {
		t.Fatal("an existing alias is replaced guarded by its resourceVersion")
	}
	audit := strings.Join(lastExecArgs(f), " ")
	if !strings.Contains(audit, `"alsoWritten":["development","staging"]`) || !strings.Contains(audit, `"leftAlone":["qa"]`) {
		t.Fatalf("audit %s", audit)
	}
	// In other namespaces only labels and resourceVersions are read, never a Secret's data.
	for _, c := range f.calls {
		j := strings.Join(c.args, " ")
		if strings.Contains(j, "get secret ghcr-pull") && !strings.Contains(j, "-n "+ns+" ") && !strings.Contains(j, aliasStatePath) {
			t.Fatalf("read another namespace's Secret: %s", j)
		}
	}
}

func TestDBExecNamesTheCNPGContainer(t *testing.T) {
	f := scenario()
	db, err := OpenDB(f.run)
	if err != nil {
		t.Fatal(err)
	}
	if db.Container != "postgres" {
		t.Fatalf("container %q", db.Container)
	}
	if !strings.Contains(strings.Join(lastExecArgs(f), " "), "exec -i postgresql-0 -c postgres -- bash") {
		t.Fatalf("exec args %v", lastExecArgs(f))
	}
}

func TestDeleteRefusedWhileReferenced(t *testing.T) {
	f := scenario()
	rep, _ := Detect(f.run, "")
	var sel Report
	for _, x := range rep.Findings {
		if x.Secret == "old-sdk" {
			sel.Findings = append(sel.Findings, x)
		}
	}
	// A workload started using it between the dry run and --apply.
	f.workloads = `{"items":[{"kind":"Deployment","metadata":{"name":"api"},"spec":{"template":{"spec":{"containers":[{"name":"c","envFrom":[{"secretRef":{"name":"old-sdk"}}]}]}}}}]}`
	db, _ := OpenDB(f.run)
	out := Apply(f.run, sel, Options{DB: db})
	if out[0].Result != "skipped" || !strings.Contains(out[0].Detail, "Deployment/api") || f.count("delete") != 0 {
		t.Fatalf("outcome %+v", out)
	}
	// And a referenced SDK secret is never planned for deletion in the first place.
	for _, x := range rep.Findings {
		if x.Action == ActionDelete && len(x.Uses) > 0 {
			t.Fatalf("%s planned for deletion while referenced", x.Secret)
		}
	}
}

func TestDeleteRevokesTokenByHashOnly(t *testing.T) {
	f := scenario()
	out := applyWith(t, f, "old-sdk")
	if len(out) != 1 || out[0].Result != "deleted" || len(out[0].RevokedTokens) != 1 {
		t.Fatalf("outcome %+v", out)
	}
	sum := sha256.Sum256([]byte(userToken))
	hash := hex.EncodeToString(sum[:])
	found := false
	for _, c := range f.calls {
		all := c.stdin + strings.Join(c.args, " ")
		if strings.Contains(all, userToken) || strings.Contains(all, b64(userToken)) && !strings.Contains(strings.Join(c.args, " "), "jsonpath") {
			t.Fatalf("token value sent in %+v", c)
		}
		if strings.Contains(c.stdin, "UPDATE sdk_credentials") && strings.Contains(strings.Join(c.args, " "), "hash="+hash) {
			found = true
		}
	}
	if !found {
		t.Fatalf("no revoke by hash in %+v", f.calls)
	}
}

func detectOnly(t *testing.T, f *fakeKube, namespace, secret string) Report {
	t.Helper()
	rep, err := Detect(f.run, namespace)
	if err != nil {
		t.Fatal(err)
	}
	var sel Report
	for _, x := range rep.Findings {
		if x.Secret == secret {
			sel.Findings = append(sel.Findings, x)
		}
	}
	return sel
}

func TestTokenKeptWhileAnotherEnvironmentStillCarriesIt(t *testing.T) {
	f := scenario()
	// --namespace shop-production; shop-staging (not in the report) has a Secret with the same token.
	f.nsList = ns + "\t" + projectID + "\tproduction\n" + "shop-staging\t" + projectID + "\tstaging\n"
	sel := detectOnly(t, f, ns, "old-sdk")
	db, _ := OpenDB(f.run)
	out := Apply(f.run, sel, Options{DB: db})
	if len(out) != 1 || out[0].Result != "deleted" || len(out[0].RevokedTokens) != 0 || !strings.Contains(out[0].Detail, "still in shop-staging/old-sdk") {
		t.Fatalf("outcome %+v", out)
	}
	for _, s := range dbStdins(f) {
		if strings.Contains(s, "UPDATE sdk_credentials") {
			t.Fatal("revoked a token another environment still uses")
		}
	}
}

func TestTokenKeptWhenAnEnvironmentCannotBeChecked(t *testing.T) {
	f := scenario()
	f.nsList = ns + "\t" + projectID + "\tproduction\n" + "shop-staging\t" + projectID + "\tstaging\n"
	f.noList = map[string]bool{"shop-staging": true}
	sel := detectOnly(t, f, ns, "old-sdk")
	db, _ := OpenDB(f.run)
	out := Apply(f.run, sel, Options{DB: db})
	if len(out) != 1 || out[0].Result != "deleted" || len(out[0].RevokedTokens) != 0 || !strings.Contains(out[0].Detail, "could not check shop-staging") {
		t.Fatalf("outcome %+v", out)
	}
}

func TestLastCopyOfATokenIsRevokedAfterBothAreDeleted(t *testing.T) {
	f := scenario()
	f.nsList = ns + "\t" + projectID + "\tproduction\n" + "shop-staging\t" + projectID + "\tstaging\n"
	rep, err := Detect(f.run, "")
	if err != nil {
		t.Fatal(err)
	}
	var sel Report
	for _, x := range rep.Findings {
		if x.Secret == "old-sdk" {
			sel.Findings = append(sel.Findings, x)
		}
	}
	if len(sel.Findings) != 2 {
		t.Fatalf("findings %+v", sel.Findings)
	}
	db, _ := OpenDB(f.run)
	out := Apply(f.run, sel, Options{DB: db})
	if len(out) != 2 || len(out[0].RevokedTokens) != 0 || len(out[1].RevokedTokens) != 1 {
		t.Fatalf("outcomes %+v", out)
	}
}

func TestAuditFailureIsReportedOnTheOutcome(t *testing.T) {
	f := scenario()
	f.dbFail = map[string]bool{"INSERT INTO audit_logs (user_id, action, target_type, target_id, metadata)\nVALUES": true}
	out := applyWith(t, f, "ghcr-pull", "old-sdk")
	if len(out) != 2 {
		t.Fatalf("outcomes %+v", out)
	}
	for _, o := range out {
		if o.Result != "adopted" && o.Result != "deleted" {
			t.Fatalf("the change itself still happens: %+v", o)
		}
		if o.AuditError == "" {
			t.Fatalf("missing audit warning on %+v", o)
		}
	}
	if !AuditFailed(out) {
		t.Fatal("AuditFailed must report it")
	}
	var buf bytes.Buffer
	PrintOutcomes(&buf, out)
	if !strings.Contains(buf.String(), "warning: the audit log entry could not be written") {
		t.Fatalf("output %q", buf.String())
	}
	if AuditFailed([]Outcome{{Result: "adopted"}}) {
		t.Fatal("no warning without an audit error")
	}
}

func TestKeepTokensSkipsRevocation(t *testing.T) {
	f := scenario()
	rep, _ := Detect(f.run, "")
	var sel Report
	for _, x := range rep.Findings {
		if x.Secret == "old-sdk" {
			sel.Findings = append(sel.Findings, x)
		}
	}
	db, _ := OpenDB(f.run)
	out := Apply(f.run, sel, Options{DB: db, KeepTokens: true})
	if out[0].Result != "deleted" || f.count("PLATFORM_SDK_TOKEN}") != 0 {
		t.Fatalf("outcome %+v", out)
	}
	for _, s := range dbStdins(f) {
		if strings.Contains(s, "sdk_credentials") {
			t.Fatal("revoked despite --keep-tokens")
		}
	}
}

func TestPrintDryRunAndNotice(t *testing.T) {
	f := scenario()
	rep, _ := Detect(f.run, "")
	var buf bytes.Buffer
	Print(&buf, rep, true)
	out := buf.String()
	for _, want := range []string{
		"dry run: nothing was changed",
		"ghcr-pull: pull secret for ghcr.io, used by Deployment/web",
		"would replace with cairn-registry under the name ghcr-pull",
		"old-sdk: SDK secret (PLATFORM_SDK_TOKEN, PLATFORM_URL), used by no workload",
		"would delete; replaced by cairn-sdk",
		"change manifests to use cairn-sdk",
		"platformctl secrets migrate --apply",
	} {
		if !strings.Contains(out, want) {
			t.Errorf("dry run output lacks %q:\n%s", want, out)
		}
	}
	if strings.Contains(out, "hunter2") {
		t.Fatal("output carries a credential")
	}
	// Counted: ghcr-pull, legacy-pull (adopt), old-sdk (delete), app-sdk, job-sdk (manifests).
	// Not counted: the six Secrets Cairn leaves alone.
	n := Notice(rep)
	if !strings.HasPrefix(n, "Notice: 5 hand-made Secret(s)") || !strings.HasSuffix(n, CommandDryRun) || strings.Contains(n, "\n") {
		t.Fatalf("notice %q", n)
	}
	if Notice(Report{}) != "" {
		t.Fatal("empty report must print no notice")
	}
	if Notice(Report{Findings: []Finding{{Secret: "multi-pull", Action: ActionKeep}}}) != "" {
		t.Fatal("findings that need nothing must print no notice")
	}
}

func TestConfigHostsAndNormalize(t *testing.T) {
	h, err := ConfigHosts(dockerConfig("https://index.docker.io/v1/", "GHCR.IO", "registry.example.com:5000/path"), false)
	if err != nil || strings.Join(h, ",") != "docker.io,ghcr.io,registry.example.com:5000" {
		t.Fatalf("%v %v", h, err)
	}
	if _, err := ConfigHosts("!!", false); err == nil {
		t.Fatal("bad base64 must fail")
	}
}

func dbStdins(f *fakeKube) []string {
	var out []string
	for _, c := range f.calls {
		if strings.Contains(strings.Join(c.args, " "), " exec -i ") {
			out = append(out, c.stdin)
		}
	}
	return out
}

func lastExecArgs(f *fakeKube) []string {
	for i := len(f.calls) - 1; i >= 0; i-- {
		if strings.Contains(strings.Join(f.calls[i].args, " "), " exec -i ") {
			return f.calls[i].args
		}
	}
	return nil
}
