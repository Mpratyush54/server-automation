package manifests

import (
	"regexp"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/backup"
)

// The API may create Jobs in the platform namespace only through the
// platform-host-operations admission policy (portal backups, #6). The policy
// must pin the same host boundary as the nightly backup CronJob.
func TestHostOperationsPolicyPinsTheCronJobBoundary(t *testing.T) {
	embedded, err := Read("platform-api-rbac.yaml")
	if err != nil {
		t.Fatal(err)
	}
	rbac := strings.ReplaceAll(string(embedded), "\r\n", "\n")
	for _, want := range []string{
		"name: platform-host-operations",
		"policyName: platform-host-operations",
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
	// The policy must not let the API change or reuse other platform Jobs.
	if strings.Contains(rbac, `resources: ["cronjobs"]`) {
		t.Fatal("the API must not manage CronJobs; platformctl installs the schedule")
	}
}
