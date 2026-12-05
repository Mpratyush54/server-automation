package components

import (
	"errors"
	"strings"
	"testing"

	"github.com/Mpratyush54/SERVER-automation/platformctl/internal/config"
)

func stubHostOps(t *testing.T) (*[]string, *[]string) {
	t.Helper()
	oldApply, oldKubectl := hostOpsApply, hostOpsKubectl
	t.Cleanup(func() { hostOpsApply, hostOpsKubectl = oldApply, oldKubectl })
	var applied, ran []string
	hostOpsApply = func(cmd string, args []string, input string) (string, error) {
		applied = append(applied, cmd+" "+strings.Join(args, " ")+"\n"+input)
		return "", nil
	}
	hostOpsKubectl = func(args ...string) (string, error) {
		ran = append(ran, strings.Join(args, " "))
		return "", nil
	}
	return &applied, &ran
}

func TestReconcileHostOperationsFollowsTheSavedChoice(t *testing.T) {
	applied, ran := stubHostOps(t)
	if err := ReconcileHostOperations(&config.Config{}); err != nil || len(*applied)+len(*ran) != 0 {
		t.Fatalf("unset must change nothing: %v %v %v", err, *applied, *ran)
	}
	if err := ReconcileHostOperations(&config.Config{PortalHostOperations: "true"}); err != nil {
		t.Fatal(err)
	}
	if len(*applied) != 1 || !strings.HasPrefix((*applied)[0], "kubectl apply -f -\n") ||
		!strings.Contains((*applied)[0], "name: platform-api-host-operations") {
		t.Fatalf("enable applied %v", *applied)
	}
	if err := ReconcileHostOperations(&config.Config{PortalHostOperations: "false"}); err != nil {
		t.Fatal(err)
	}
	want := []string{
		"-n platform delete rolebinding platform-api-host-operations --ignore-not-found",
		"-n platform delete role platform-api-host-operations --ignore-not-found",
		"delete validatingadmissionpolicybinding platform-host-operations --ignore-not-found",
		"-n platform delete secret platform-host-op-input --ignore-not-found",
	}
	if strings.Join(*ran, "|") != strings.Join(want, "|") {
		t.Fatalf("disable ran %v, want rights removed before the binding: %v", *ran, want)
	}
}

func TestDisableHostOperationsStopsAtTheFirstFailure(t *testing.T) {
	_, ran := stubHostOps(t)
	hostOpsKubectl = func(args ...string) (string, error) {
		*ran = append(*ran, strings.Join(args, " "))
		return "forbidden", errors.New("exit 1")
	}
	err := DisableHostOperations()
	if err == nil || !strings.Contains(err.Error(), "forbidden") || len(*ran) != 1 {
		t.Fatalf("err %v after %v", err, *ran)
	}
}

func TestHostOperationsStatus(t *testing.T) {
	stubHostOps(t)
	cases := []struct {
		canI    string
		canIErr error
		binding string
		want    HostOperationsState
	}{
		{"yes", nil, "validatingadmissionpolicybinding.admissionregistration.k8s.io/platform-host-operations", HostOperationsState{true, true}},
		{"no", errors.New("exit status 1"), "", HostOperationsState{false, false}},
		{"Warning: something\nno", errors.New("exit status 1"), "x", HostOperationsState{false, true}},
	}
	for _, c := range cases {
		hostOpsKubectl = func(args ...string) (string, error) {
			if args[0] == "auth" {
				return c.canI, c.canIErr
			}
			return c.binding, nil
		}
		got, err := HostOperationsStatus()
		if err != nil || got != c.want {
			t.Errorf("%q: got %+v %v, want %+v", c.canI, got, err, c.want)
		}
	}
	if !(HostOperationsState{true, true}).Enabled() || (HostOperationsState{true, false}).Enabled() {
		t.Fatal("Enabled needs both the rights and the binding")
	}
	hostOpsKubectl = func(args ...string) (string, error) { return "connection refused", errors.New("exit 1") }
	if _, err := HostOperationsStatus(); err == nil {
		t.Fatal("a cluster error must not read as off")
	}
}
