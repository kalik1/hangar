package guest_test

import (
	"context"
	"strconv"
	"strings"
	"testing"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/client-go/kubernetes/fake"
	k8stesting "k8s.io/client-go/testing"
	clocktesting "k8s.io/utils/clock/testing"

	"github.com/kalik1/hangar/bridge/internal/guest"
)

func TestKubeRecorderWritesAnEventOnTheVMI(t *testing.T) {
	kube := fake.NewClientset()
	// The fake API server does not fill in generateName.
	n := 0
	kube.PrependReactor("create", "events", func(a k8stesting.Action) (bool, runtime.Object, error) {
		ev := a.(k8stesting.CreateAction).GetObject().(*corev1.Event)
		n++
		ev.Name = ev.GenerateName + strconv.Itoa(n)
		return false, nil, nil
	})
	at := time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC)
	r := &guest.KubeRecorder{Events: kube.CoreV1(), Node: "node-b", Clock: clocktesting.NewFakePassiveClock(at)}
	vmi := guest.Target{Namespace: "vms", Name: "win11", UID: "4f1c", Node: "node-a"}

	r.Record(vmi, "RDPSessionStarted", `user "olga" opened a remote desktop session`)
	r.Record(vmi, "RDPSessionEnded", strings.Repeat("x", 2000))

	list, err := kube.CoreV1().Events("vms").List(context.Background(), metav1.ListOptions{})
	if err != nil {
		t.Fatal(err)
	}
	if len(list.Items) != 2 {
		t.Fatalf("%d Events, want one per record", len(list.Items))
	}
	ev := list.Items[0]
	want := corev1.ObjectReference{APIVersion: "kubevirt.io/v1", Kind: "VirtualMachineInstance", Namespace: "vms", Name: "win11", UID: "4f1c"}
	if ev.InvolvedObject != want {
		t.Errorf("involvedObject %+v, want %+v", ev.InvolvedObject, want)
	}
	if ev.Type != corev1.EventTypeNormal || ev.Reason != "RDPSessionStarted" || ev.Message != `user "olga" opened a remote desktop session` {
		t.Errorf("%s %s %q", ev.Type, ev.Reason, ev.Message)
	}
	// The bridge that recorded it: the serving pod's node, not always the VMI's.
	if ev.Source != (corev1.EventSource{Component: "hangar-guest-bridge", Host: "node-b"}) || ev.ReportingInstance != "node-b" {
		t.Errorf("source %+v, reporting instance %q", ev.Source, ev.ReportingInstance)
	}
	if !ev.FirstTimestamp.Time.Equal(at) || !ev.LastTimestamp.Time.Equal(at) || ev.Count != 1 {
		t.Errorf("first %v, last %v, count %d", ev.FirstTimestamp, ev.LastTimestamp, ev.Count)
	}
	if long := list.Items[1].Message; len(long) != 1024 || !strings.HasSuffix(long, "...") {
		t.Errorf("a long message of %d bytes", len(long))
	}
}
