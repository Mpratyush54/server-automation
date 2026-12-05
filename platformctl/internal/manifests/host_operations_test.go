package manifests

import (
	"os"
	"regexp"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/backup"
	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/versions"
)

func readLF(t *testing.T, name string) string {
	t.Helper()
	b, err := Read(name)
	if err != nil {
		t.Fatal(err)
	}
	return strings.ReplaceAll(string(b), "\r\n", "\n")
}

// The API may create Jobs in the platform namespace only through the
// platform-host-operations admission policy (portal backups, #6). The policy
// must pin the same host boundary as the nightly backup CronJob.
func TestHostOperationsPolicyPinsTheCronJobBoundary(t *testing.T) {
	rbac := readLF(t, "platform-api-rbac.yaml")
	for _, want := range []string{
		"name: platform-host-operations",
		`resources: ["jobs"]`,
		"request.userInfo.username == 'system:serviceaccount:platform:platform-api'",
		"!has(variables.pod.volumes)",
		"variables.pod.automountServiceAccountToken == false",
		"e.valueFrom.secretKeyRef.name == 'platform-host-op-input'",
		"request.operation != 'UPDATE'",
		"variables.args == ['backup', '--all']",
	} {
		if !strings.Contains(rbac, want) {
			t.Errorf("host operations policy missing %q", want)
		}
	}
	// The image and nsenter prefix are exactly the CronJob's.
	image := regexp.MustCompile(`image: (\S+)`).FindStringSubmatch(backup.ScheduleYAML)
	if image == nil || !strings.Contains(rbac, "variables.c.image == '"+image[1]+"'") {
		t.Fatalf("policy image differs from the backup CronJob's %v", image)
	}
	cmd := regexp.MustCompile(`command: \[(.*)\]`).FindStringSubmatch(backup.ScheduleYAML)
	if cmd == nil {
		t.Fatal("CronJob command not found")
	}
	cronArgs := strings.Split(strings.ReplaceAll(cmd[1], `"`, ""), ", ")
	// The CronJob's argv up to and including the binary, with its own args removed.
	var prefix []string
	for _, a := range cronArgs {
		prefix = append(prefix, "'"+a+"'")
		if a == "/usr/local/bin/platformctl" {
			break
		}
	}
	if !strings.Contains(rbac, "variables.c.command == ["+strings.Join(prefix, ", ")+"]") {
		t.Fatalf("policy does not allow the CronJob's command prefix [%s]", strings.Join(prefix, ", "))
	}
	// Upgrades (#7) use the auto-upgrade CronJob's boundary and only `upgrade --to=vX.Y.Z --yes`.
	auto, err := Read("auto-upgrade-cronjob.yaml")
	if err != nil {
		t.Fatal(err)
	}
	ac := regexp.MustCompile(`command: \[(.*)\]`).FindStringSubmatch(string(auto))
	if ac == nil {
		t.Fatal("auto-upgrade command not found")
	}
	var autoPrefix []string
	for _, a := range strings.Split(strings.ReplaceAll(ac[1], `"`, ""), ", ") {
		autoPrefix = append(autoPrefix, "'"+a+"'")
		if a == "/usr/local/bin/platformctl" {
			break
		}
	}
	if !strings.Contains(rbac, "variables.c.command == ["+strings.Join(autoPrefix, ", ")+"]") {
		t.Fatalf("policy does not allow the auto-upgrade command prefix [%s]", strings.Join(autoPrefix, ", "))
	}
	if !strings.Contains(string(auto), "image: "+image[1]) {
		t.Fatal("auto-upgrade and backup CronJobs use different images; the policy pins one")
	}
	for _, want := range []string{"variables.op == 'upgrade' && size(variables.args) == 3", "'^--to=v[0-9]{1,4}[.][0-9]{1,4}[.][0-9]{1,4}$'", "variables.args[2] == '--yes'"} {
		if !strings.Contains(rbac, want) {
			t.Errorf("upgrade rule missing %q", want)
		}
	}
	if strings.Contains(rbac, "allow-unreleased") || strings.Contains(rbac, "restore-failed-migration") {
		t.Fatal("the portal must not pass testing or restore flags to upgrade")
	}
	// The policy must not let the API change or reuse other platform Jobs.
	if strings.Contains(rbac, `resources: ["cronjobs"]`) {
		t.Fatal("the API must not manage CronJobs; platformctl installs the schedule")
	}
}

// Off by default: the always-applied RBAC gives the API no way to start a
// host operation. The Job rights and the policy binding live only in the
// opt-in manifest, binding first so the policy is enforced before the rights
// exist.
func TestHostOperationsAreOptIn(t *testing.T) {
	rbac := readLF(t, "platform-api-rbac.yaml")
	if strings.Contains(rbac, "kind: ValidatingAdmissionPolicyBinding\nmetadata:\n  name: platform-host-operations") ||
		strings.Contains(rbac, "policyName: platform-host-operations") {
		t.Fatal("the platform-host-operations binding must only be applied by host-operations enable")
	}
	if strings.Contains(rbac, "name: platform-api-host-operations") {
		t.Fatal("the base RBAC must not bind the host operations Role")
	}
	optIn := readLF(t, "platform-host-operations.yaml")
	docs := strings.Split(optIn, "\n---\n")
	kinds := []string{}
	for _, d := range docs {
		if m := regexp.MustCompile(`(?m)^kind: (\S+)$`).FindStringSubmatch(d); m != nil {
			kinds = append(kinds, m[1])
		}
	}
	if strings.Join(kinds, ",") != "ValidatingAdmissionPolicyBinding,Role,RoleBinding" {
		t.Fatalf("opt-in manifest order = %v, want binding, Role, RoleBinding", kinds)
	}
	for _, want := range []string{
		"policyName: platform-host-operations",
		"validationActions: [Deny]",
		"name: platform-api-host-operations",
		"namespace: platform",
		"  name: platform-api\n  namespace: platform",
	} {
		if !strings.Contains(optIn, want) {
			t.Errorf("opt-in manifest missing %q", want)
		}
	}
	// Namespaced only: no cluster-wide grant.
	if strings.Contains(optIn, "ClusterRole") {
		t.Fatal("host operations must not grant cluster-wide rights")
	}
}

// One host tools image, pinned by digest, everywhere it is used: the nightly
// backup and auto-upgrade CronJobs, the admission policy and the API's Jobs.
func TestHostToolsImageCopies(t *testing.T) {
	img := versions.HostToolsImage
	if !regexp.MustCompile(`^ubuntu:24\.04@sha256:[0-9a-f]{64}$`).MatchString(img) {
		t.Fatalf("HostToolsImage %q is not a digest-pinned ubuntu:24.04", img)
	}
	if !strings.Contains(backup.ScheduleYAML, "image: "+img+"\n") {
		t.Error("backup CronJob does not use HostToolsImage")
	}
	if !strings.Contains(readLF(t, "auto-upgrade-cronjob.yaml"), "image: "+img+"\n") {
		t.Error("auto-upgrade CronJob does not use HostToolsImage")
	}
	if !strings.Contains(readLF(t, "platform-api-rbac.yaml"), "variables.c.image == '"+img+"'") {
		t.Error("admission policy does not pin HostToolsImage")
	}
	api, err := os.ReadFile("../../../platform/api/src/lib/host-ops.ts")
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(api), "export const HOST_OP_IMAGE = '"+img+"';") {
		t.Error("platform/api/src/lib/host-ops.ts HOST_OP_IMAGE differs from HostToolsImage")
	}
	listed := false
	for _, s := range versions.StaticImages() {
		listed = listed || s == img
	}
	if !listed {
		t.Error("HostToolsImage is not in StaticImages, so the offline bundle would miss it")
	}
	// No unpinned copy is left behind.
	for _, name := range []string{"platform-api-rbac.yaml", "auto-upgrade-cronjob.yaml"} {
		if regexp.MustCompile(`ubuntu:24\.04['"\s]`).MatchString(readLF(t, name)) {
			t.Errorf("%s still has an unpinned ubuntu:24.04", name)
		}
	}
}
