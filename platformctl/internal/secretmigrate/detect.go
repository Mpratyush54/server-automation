// Package secretmigrate finds Secrets that users created by hand before Cairn wrote its own
// (cairn-registry and its "Also create as" aliases, cairn-sdk), and moves environments to the
// Cairn-managed copies: `platformctl secrets migrate`.
//
// It runs on the server with the operator's kubeconfig, not in the platform API: the API's RBAC
// deliberately cannot read arbitrary Secrets, and its admission policy refuses to replace or delete
// a Secret that Cairn did not create. Kubernetes RBAC has no "metadata only" read for Secrets (get
// returns the values), so instead of widening the API's rights the operator-side tool reads:
//
//   - names, types, labels and key names of every Secret in project namespaces (a go-template that
//     never prints a value);
//   - the .dockerconfigjson of pull secrets, only to compare the registry hosts (auth entries are
//     dropped as soon as the host names are known);
//   - on --apply only: the full user pull secret it replaces (kept in memory for rollback), the
//     cairn-registry data it copies, and PLATFORM_SDK_TOKEN of an SDK Secret it deletes, hashed at
//     once to find and revoke the token in the database; before revoking, PLATFORM_SDK_TOKEN of
//     the project's other Secrets with that key, hashed at once, to check nothing still uses it.
//
// It never touches the user's repository; manifest changes are printed for the user to make.
package secretmigrate

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"sort"
	"strings"
)

// Runner executes name with args, feeding stdin, and returns stdout. Injected in tests.
type Runner func(stdin, name string, args ...string) (string, error)

const (
	SDKSecret      = "cairn-sdk"
	RegistrySecret = "cairn-registry"
	EnvSecret      = "cairn-env" // the environment's variables, written by the API
	AliasLabel     = "platform.io/registry-alias"
	ManagedByLabel = "app.kubernetes.io/managed-by"
	ProjectLabel   = "platform.io/project"
	EnvLabel       = "platform.io/env"

	typeDockerConfigJSON = "kubernetes.io/dockerconfigjson"
	typeDockerCfg        = "kubernetes.io/dockercfg"
	typeOpaque           = "Opaque"
)

// reserved names are written by Cairn for other purposes; never findings.
var reserved = map[string]bool{SDKSecret: true, RegistrySecret: true, EnvSecret: true, "source-registry": true}

// SDKKeys are the keys of cairn-sdk.
var SDKKeys = []string{"PLATFORM_URL", "PLATFORM_SDK_TOKEN", "PLATFORM_PROJECT_NAME", "PLATFORM_ENVIRONMENT"}

// Kind of a finding.
type Kind string

const (
	KindRegistry Kind = "registry"
	KindSDK      Kind = "sdk"
)

// Action proposed for a finding.
type Action string

const (
	// ActionAdopt replaces the user's pull secret with Cairn's labelled alias of the same name.
	ActionAdopt Action = "adopt"
	// ActionDelete deletes an SDK secret no workload references any more (cairn-sdk replaces it).
	ActionDelete Action = "delete"
	// ActionChangeManifests: workloads still reference the secret; the user changes them first.
	ActionChangeManifests Action = "change-manifests"
	// ActionKeep: Cairn leaves the secret alone (Reason says why).
	ActionKeep Action = "keep"
)

// Namespace is a project environment namespace.
type Namespace struct{ Name, ProjectID, Env string }

// SecretMeta is what detection keeps about a Secret: never a value.
type SecretMeta struct {
	Name, Type     string
	Managed, Alias bool
	Keys           []string
	// Tool is the deploy tool that owns the Secret ("Helm", "Argo CD", "Flux", or another
	// app.kubernetes.io/managed-by value), "" for a hand-made one. Cairn never adopts or deletes
	// such a Secret: the tool would put its own copy back, or fight Cairn's on every sync.
	Tool string
}

// Use is one reference to a Secret from a workload.
type Use struct {
	Workload  string // Kind/name
	Container string
	Via       string // imagePullSecrets | envFrom | env | volume
	Key       string // env: the secret key
}

// Finding is one hand-made Secret that duplicates a Cairn-managed one.
type Finding struct {
	Namespace   string   `json:"namespace"`
	ProjectID   string   `json:"projectId"`
	Env         string   `json:"environment"`
	Secret      string   `json:"secret"`
	Type        string   `json:"type"`
	Kind        Kind     `json:"kind"`
	Hosts       []string `json:"hosts,omitempty"`
	Keys        []string `json:"keys,omitempty"`
	ExtraKeys   []string `json:"extraKeys,omitempty"`
	Uses        []Use    `json:"uses,omitempty"`
	Action      Action   `json:"action"`
	Replacement string   `json:"replacement"`
	Reason      string   `json:"reason,omitempty"`
	// Manifest lists the manifest lines the user changes (SDK secrets still referenced).
	Manifest []string `json:"manifest,omitempty"`
}

// Report is the result of a detection run.
type Report struct {
	Findings []Finding `json:"findings"`
	// Errors are namespaces that could not be inspected (value-free messages).
	Errors []string `json:"errors,omitempty"`
}

// Actionable counts findings that --apply would change.
func (r Report) Actionable() int {
	n := 0
	for _, f := range r.Findings {
		if f.Action == ActionAdopt || f.Action == ActionDelete {
			n++
		}
	}
	return n
}

// NamespaceTemplate prints name, project and environment of each labelled namespace.
const NamespaceTemplate = `{{range .items}}{{.metadata.name}}{{"\t"}}{{index .metadata.labels "platform.io/project"}}{{"\t"}}{{index .metadata.labels "platform.io/env"}}{{"\n"}}{{end}}`

// SecretTemplate prints name, type, managed-by label, alias label, key names and which deploy
// tool's markers the Secret carries (helm, argocd, flux): no values.
const SecretTemplate = `{{range .items}}{{.metadata.name}}{{"\t"}}{{.type}}{{"\t"}}{{with .metadata.labels}}{{index . "app.kubernetes.io/managed-by"}}{{end}}{{"\t"}}{{with .metadata.labels}}{{index . "platform.io/registry-alias"}}{{end}}{{"\t"}}{{range $k, $v := .data}}{{$k}},{{end}}{{"\t"}}` +
	`{{with .metadata.annotations}}{{if index . "meta.helm.sh/release-name"}}helm,{{end}}{{if index . "argocd.argoproj.io/tracking-id"}}argocd,{{end}}{{end}}` +
	`{{with .metadata.labels}}{{if index . "argocd.argoproj.io/instance"}}argocd,{{end}}{{if index . "kustomize.toolkit.fluxcd.io/name"}}flux,{{end}}{{if index . "helm.toolkit.fluxcd.io/name"}}flux,{{end}}{{end}}{{"\n"}}{{end}}`

// toolOf names the deploy tool that owns a Secret from its managed-by label and the markers
// SecretTemplate printed; "" when none does (or Cairn itself does).
func toolOf(managedBy, markers string) string {
	has := func(m string) bool { return strings.Contains(","+markers, ","+m+",") }
	switch {
	case has("argocd"):
		return "Argo CD"
	case has("flux"):
		return "Flux"
	case strings.EqualFold(managedBy, "helm") || has("helm"):
		return "Helm"
	case managedBy != "" && managedBy != "platform":
		return managedBy
	}
	return ""
}

// WorkloadKinds are listed to learn which Secret names are referenced.
const WorkloadKinds = "deployments,statefulsets,daemonsets,cronjobs,jobs,pods"

func kubectl(run Runner, args ...string) (string, error) { return run("", "kubectl", args...) }

func clean(s string) string {
	s = strings.TrimSpace(s)
	if s == "<no value>" {
		return ""
	}
	return s
}

// ParseNamespaces reads NamespaceTemplate output.
func ParseNamespaces(out string) []Namespace {
	var list []Namespace
	for _, line := range strings.Split(out, "\n") {
		parts := strings.Split(strings.TrimRight(line, "\r"), "\t")
		if len(parts) < 3 || clean(parts[0]) == "" {
			continue
		}
		list = append(list, Namespace{Name: clean(parts[0]), ProjectID: clean(parts[1]), Env: clean(parts[2])})
	}
	sort.Slice(list, func(i, j int) bool { return list[i].Name < list[j].Name })
	return list
}

// ParseSecrets reads SecretTemplate output.
func ParseSecrets(out string) []SecretMeta {
	var list []SecretMeta
	for _, line := range strings.Split(out, "\n") {
		parts := strings.Split(strings.TrimRight(line, "\r"), "\t")
		if len(parts) < 5 || clean(parts[0]) == "" {
			continue
		}
		var keys []string
		for _, k := range strings.Split(parts[4], ",") {
			if k = strings.TrimSpace(k); k != "" {
				keys = append(keys, k)
			}
		}
		sort.Strings(keys)
		markers := ""
		if len(parts) > 5 {
			markers = clean(parts[5])
		}
		list = append(list, SecretMeta{
			Name: clean(parts[0]), Type: clean(parts[1]),
			Managed: clean(parts[2]) == "platform", Alias: clean(parts[3]) == "true", Keys: keys,
			Tool: toolOf(clean(parts[2]), markers),
		})
	}
	return list
}

type secretRef struct {
	Name string `json:"name"`
}

type podSpec struct {
	ImagePullSecrets []secretRef `json:"imagePullSecrets"`
	InitContainers   []container `json:"initContainers"`
	Containers       []container `json:"containers"`
	Volumes          []struct {
		Secret *struct {
			SecretName string `json:"secretName"`
		} `json:"secret"`
		Projected *struct {
			Sources []struct {
				Secret *secretRef `json:"secret"`
			} `json:"sources"`
		} `json:"projected"`
	} `json:"volumes"`
}

type container struct {
	Name    string `json:"name"`
	EnvFrom []struct {
		SecretRef *secretRef `json:"secretRef"`
	} `json:"envFrom"`
	Env []struct {
		Name      string `json:"name"`
		ValueFrom *struct {
			SecretKeyRef *struct {
				Name string `json:"name"`
				Key  string `json:"key"`
			} `json:"secretKeyRef"`
		} `json:"valueFrom"`
	} `json:"env"`
}

type workloadItem struct {
	Kind     string `json:"kind"`
	Metadata struct {
		Name            string            `json:"name"`
		OwnerReferences []json.RawMessage `json:"ownerReferences"`
	} `json:"metadata"`
	Spec json.RawMessage `json:"spec"`
}

func templateOf(it workloadItem) (*podSpec, error) {
	var spec podSpec
	switch it.Kind {
	case "Pod":
		if err := json.Unmarshal(it.Spec, &spec); err != nil {
			return nil, err
		}
	case "CronJob":
		var s struct {
			JobTemplate struct {
				Spec struct {
					Template struct {
						Spec podSpec `json:"spec"`
					} `json:"template"`
				} `json:"spec"`
			} `json:"jobTemplate"`
		}
		if err := json.Unmarshal(it.Spec, &s); err != nil {
			return nil, err
		}
		spec = s.JobTemplate.Spec.Template.Spec
	default:
		var s struct {
			Template struct {
				Spec podSpec `json:"spec"`
			} `json:"template"`
		}
		if err := json.Unmarshal(it.Spec, &s); err != nil {
			return nil, err
		}
		spec = s.Template.Spec
	}
	return &spec, nil
}

// ParseUses reads `kubectl get <WorkloadKinds> -o json` and returns every Secret reference by
// Secret name. Pods and Jobs with an owner are skipped: their owner's template is listed.
func ParseUses(raw string) (map[string][]Use, error) {
	var list struct {
		Items []workloadItem `json:"items"`
	}
	if err := json.Unmarshal([]byte(raw), &list); err != nil {
		return nil, fmt.Errorf("workload list is not JSON: %w", err)
	}
	uses := map[string][]Use{}
	add := func(name string, u Use) {
		if name != "" {
			uses[name] = append(uses[name], u)
		}
	}
	for _, it := range list.Items {
		if (it.Kind == "Pod" || it.Kind == "Job") && len(it.Metadata.OwnerReferences) > 0 {
			continue
		}
		spec, err := templateOf(it)
		if err != nil {
			return nil, fmt.Errorf("%s/%s: %w", it.Kind, it.Metadata.Name, err)
		}
		w := it.Kind + "/" + it.Metadata.Name
		for _, p := range spec.ImagePullSecrets {
			add(p.Name, Use{Workload: w, Via: "imagePullSecrets"})
		}
		for _, v := range spec.Volumes {
			if v.Secret != nil {
				add(v.Secret.SecretName, Use{Workload: w, Via: "volume"})
			}
			if v.Projected != nil {
				for _, s := range v.Projected.Sources {
					if s.Secret != nil {
						add(s.Secret.Name, Use{Workload: w, Via: "volume"})
					}
				}
			}
		}
		for _, c := range append(append([]container{}, spec.InitContainers...), spec.Containers...) {
			for _, f := range c.EnvFrom {
				if f.SecretRef != nil {
					add(f.SecretRef.Name, Use{Workload: w, Container: c.Name, Via: "envFrom"})
				}
			}
			for _, e := range c.Env {
				if e.ValueFrom != nil && e.ValueFrom.SecretKeyRef != nil {
					add(e.ValueFrom.SecretKeyRef.Name, Use{Workload: w, Container: c.Name, Via: "env", Key: e.ValueFrom.SecretKeyRef.Key})
				}
			}
		}
	}
	return uses, nil
}

// NormalizeHost reduces a docker config auths key (https://ghcr.io/v1/, GHCR.IO) to a host.
func NormalizeHost(h string) string {
	h = strings.ToLower(strings.TrimSpace(h))
	h = strings.TrimPrefix(strings.TrimPrefix(h, "https://"), "http://")
	if i := strings.Index(h, "/"); i >= 0 {
		h = h[:i]
	}
	switch h {
	case "index.docker.io", "registry-1.docker.io":
		return "docker.io"
	}
	return h
}

// ConfigHosts returns only the registry hosts of a base64 .dockerconfigjson (or legacy
// .dockercfg) value; the credentials are discarded here.
func ConfigHosts(b64 string, legacy bool) ([]string, error) {
	raw, err := base64.StdEncoding.DecodeString(strings.TrimSpace(b64))
	if err != nil {
		return nil, fmt.Errorf("pull secret data is not base64")
	}
	defer clear(raw)
	var auths map[string]json.RawMessage
	if legacy {
		err = json.Unmarshal(raw, &auths)
	} else {
		var cfg struct {
			Auths map[string]json.RawMessage `json:"auths"`
		}
		err = json.Unmarshal(raw, &cfg)
		auths = cfg.Auths
	}
	if err != nil {
		return nil, fmt.Errorf("pull secret data is not a docker config")
	}
	seen := map[string]bool{}
	var hosts []string
	for k := range auths {
		if h := NormalizeHost(k); h != "" && !seen[h] {
			seen[h] = true
			hosts = append(hosts, h)
		}
	}
	sort.Strings(hosts)
	return hosts, nil
}

func dataPath(secretType string) (string, bool) {
	if secretType == typeDockerCfg {
		return `{.data.\.dockercfg}`, true
	}
	return `{.data.\.dockerconfigjson}`, false
}

func readHosts(run Runner, ns, name, secretType string) ([]string, error) {
	path, legacy := dataPath(secretType)
	out, err := kubectl(run, "-n", ns, "get", "secret", name, "-o", "jsonpath="+path)
	if err != nil {
		return nil, fmt.Errorf("read pull secret %s: %w", name, err)
	}
	return ConfigHosts(out, legacy)
}

func hasKey(keys []string, k string) bool {
	for _, x := range keys {
		if x == k {
			return true
		}
	}
	return false
}

func isSDKKey(k string) bool { return hasKey(SDKKeys, k) }

// Detect inspects every project namespace (or only `only`) and returns the findings.
func Detect(run Runner, only string) (Report, error) {
	out, err := kubectl(run, "get", "namespaces", "-l", ProjectLabel+","+EnvLabel, "-o", "go-template="+NamespaceTemplate)
	if err != nil {
		return Report{}, fmt.Errorf("list project namespaces: %w", err)
	}
	var rep Report
	found := false
	for _, ns := range ParseNamespaces(out) {
		if only != "" && ns.Name != only {
			continue
		}
		found = true
		fs, err := DetectNamespace(run, ns)
		if err != nil {
			rep.Errors = append(rep.Errors, fmt.Sprintf("%s: %v", ns.Name, err))
			continue
		}
		rep.Findings = append(rep.Findings, fs...)
	}
	if only != "" && !found {
		return rep, fmt.Errorf("namespace %s is not a Cairn project environment namespace", only)
	}
	return rep, nil
}

// DetectNamespace classifies the hand-made Secrets of one namespace.
func DetectNamespace(run Runner, ns Namespace) ([]Finding, error) {
	out, err := kubectl(run, "-n", ns.Name, "get", "secrets", "-o", "go-template="+SecretTemplate)
	if err != nil {
		return nil, fmt.Errorf("list secrets: %w", err)
	}
	secrets := ParseSecrets(out)
	raw, err := kubectl(run, "-n", ns.Name, "get", WorkloadKinds, "-o", "json")
	if err != nil {
		return nil, fmt.Errorf("list workloads: %w", err)
	}
	uses, err := ParseUses(raw)
	if err != nil {
		return nil, err
	}
	byName := map[string]SecretMeta{}
	for _, s := range secrets {
		byName[s.Name] = s
	}
	var cairnHosts []string
	if reg, ok := byName[RegistrySecret]; ok && reg.Type == typeDockerConfigJSON {
		if cairnHosts, err = readHosts(run, ns.Name, RegistrySecret, reg.Type); err != nil {
			return nil, err
		}
	}
	_, haveSDK := byName[SDKSecret]

	var findings []Finding
	for _, s := range secrets {
		if reserved[s.Name] || s.Managed || s.Alias {
			continue
		}
		base := Finding{Namespace: ns.Name, ProjectID: ns.ProjectID, Env: ns.Env, Secret: s.Name, Type: s.Type, Uses: uses[s.Name]}
		switch {
		case s.Type == typeDockerConfigJSON || s.Type == typeDockerCfg:
			hosts, err := readHosts(run, ns.Name, s.Name, s.Type)
			if err != nil {
				return nil, err
			}
			if f, ok := classifyRegistry(base, hosts, cairnHosts); ok {
				findings = append(findings, f)
			}
		case s.Type == typeOpaque || s.Type == "":
			if hasKey(s.Keys, "PLATFORM_SDK_TOKEN") || hasKey(s.Keys, "PLATFORM_URL") {
				findings = append(findings, classifySDK(base, s.Keys, haveSDK))
			}
		}
	}
	if len(findings) > 0 {
		tools := map[string]string{}
		for _, s := range secrets {
			tools[s.Name] = s.Tool
		}
		for i := range findings {
			leaveToTool(&findings[i], tools[findings[i].Secret])
		}
	}
	return findings, nil
}

// leaveToTool turns an adopt or delete into "keep" when a deploy tool owns the Secret.
func leaveToTool(f *Finding, tool string) {
	if tool == "" || (f.Action != ActionAdopt && f.Action != ActionDelete) {
		return
	}
	f.Action = ActionKeep
	f.Reason = "managed by " + tool + ", left alone; change it where " + tool + " gets it from"
}

func overlap(a, b []string) bool {
	for _, x := range a {
		if hasKey(b, x) {
			return true
		}
	}
	return false
}

// classifyRegistry: a pull secret is a duplicate when it holds the host of cairn-registry.
func classifyRegistry(f Finding, hosts, cairnHosts []string) (Finding, bool) {
	f.Kind = KindRegistry
	f.Hosts = hosts
	f.Replacement = fmt.Sprintf("%s under the name %s (\"Also create as\")", RegistrySecret, f.Secret)
	if len(cairnHosts) == 0 {
		return f, false // no stored credential in this environment: nothing replaces it
	}
	if !overlap(hosts, cairnHosts) {
		return f, false // a different registry: not a duplicate
	}
	var other []string
	for _, h := range hosts {
		if !hasKey(cairnHosts, h) {
			other = append(other, h)
		}
	}
	if len(other) > 0 {
		f.Action = ActionKeep
		f.Reason = "it also holds credentials for " + strings.Join(other, ", ") + "; Cairn leaves it as it is"
		return f, true
	}
	f.Action = ActionAdopt
	f.Reason = "manifests keep the name; Cairn writes and rotates it from the stored credential"
	return f, true
}

// classifySDK: deletion only when no workload references it, it holds nothing but cairn-sdk keys,
// and cairn-sdk exists to replace it.
func classifySDK(f Finding, keys []string, haveSDK bool) Finding {
	f.Kind = KindSDK
	f.Replacement = SDKSecret
	for _, k := range keys {
		if isSDKKey(k) {
			f.Keys = append(f.Keys, k)
		} else {
			f.ExtraKeys = append(f.ExtraKeys, k)
		}
	}
	f.Manifest = manifestLines(f)
	switch {
	case len(f.Uses) > 0:
		f.Action = ActionChangeManifests
		f.Reason = "still referenced; change the manifest lines below, deploy, then run this again"
	case len(f.ExtraKeys) > 0:
		f.Action = ActionKeep
		f.Reason = "it also holds " + strings.Join(f.ExtraKeys, ", ") + "; remove the PLATFORM_* keys from it yourself"
	case !haveSDK:
		f.Action = ActionKeep
		f.Reason = SDKSecret + " does not exist in this namespace yet; deploy the environment once first"
	default:
		f.Action = ActionDelete
		f.Reason = "no workload references it"
	}
	return f
}

func manifestLines(f Finding) []string {
	var lines []string
	seen := map[string]bool{}
	for _, u := range f.Uses {
		var l string
		switch u.Via {
		case "envFrom":
			if len(f.ExtraKeys) > 0 {
				l = fmt.Sprintf("%s, container %s: add `envFrom: [{ secretRef: { name: %s } }]` and remove the PLATFORM_* keys from %s", u.Workload, u.Container, SDKSecret, f.Secret)
			} else {
				l = fmt.Sprintf("%s, container %s: `envFrom: [{ secretRef: { name: %s } }]` -> `envFrom: [{ secretRef: { name: %s } }]`", u.Workload, u.Container, f.Secret, SDKSecret)
			}
		case "env":
			if isSDKKey(u.Key) {
				l = fmt.Sprintf("%s, container %s: `secretKeyRef: { name: %s, key: %s }` -> `secretKeyRef: { name: %s, key: %s }` (or load all of %s with envFrom)", u.Workload, u.Container, f.Secret, u.Key, SDKSecret, u.Key, SDKSecret)
			} else {
				l = fmt.Sprintf("%s, container %s: still reads %s from %s", u.Workload, u.Container, u.Key, f.Secret)
			}
		default:
			l = fmt.Sprintf("%s: still mounts %s (%s)", u.Workload, f.Secret, u.Via)
		}
		if !seen[l] {
			seen[l] = true
			lines = append(lines, l)
		}
	}
	return lines
}
