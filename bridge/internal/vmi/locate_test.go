package vmi

import (
	"context"
	"net/http"
	"slices"
	"testing"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
)

func vmiObject(name string, status map[string]any) *unstructured.Unstructured {
	u := &unstructured.Unstructured{Object: map[string]any{
		"apiVersion": "kubevirt.io/v1",
		"kind":       "VirtualMachineInstance",
		"metadata":   map[string]any{"name": name, "namespace": "vms", "uid": "uid-" + name},
	}}
	if status != nil {
		u.Object["status"] = status
	}
	return u
}

func TestTargetOf(t *testing.T) {
	cases := []struct {
		name     string
		status   map[string]any
		wantNode string
		wantPods []types.UID
		conflict bool
	}{
		{
			name:     "running",
			status:   map[string]any{"phase": "Running", "nodeName": "node-a", "activePods": map[string]any{"pod-1": "node-a"}},
			wantNode: "node-a", wantPods: []types.UID{"pod-1"},
		},
		{
			name:     "migrating: the source node until it completes",
			status:   map[string]any{"phase": "Running", "nodeName": "node-a", "activePods": map[string]any{"pod-1": "node-a", "pod-2": "node-b"}},
			wantNode: "node-a", wantPods: []types.UID{"pod-1"},
		},
		{
			name:     "migrated: the target node, the source pod still listed",
			status:   map[string]any{"phase": "Running", "nodeName": "node-b", "activePods": map[string]any{"pod-1": "node-a", "pod-2": "node-b"}},
			wantNode: "node-b", wantPods: []types.UID{"pod-2"},
		},
		{
			name:     "no nodeName yet, one node in activePods",
			status:   map[string]any{"phase": "Scheduled", "activePods": map[string]any{"pod-2": "node-c", "pod-1": "node-c"}},
			wantNode: "node-c", wantPods: []types.UID{"pod-1", "pod-2"},
		},
		{
			name:     "no nodeName, pods on two nodes",
			status:   map[string]any{"phase": "Scheduled", "activePods": map[string]any{"pod-1": "node-a", "pod-2": "node-b"}},
			conflict: true,
		},
		{name: "pending", status: map[string]any{"phase": "Pending"}, conflict: true},
		{name: "no status", conflict: true},
		{
			name:     "succeeded",
			status:   map[string]any{"phase": "Succeeded", "nodeName": "node-a", "activePods": map[string]any{"pod-1": "node-a"}},
			conflict: true,
		},
		{
			name:     "failed",
			status:   map[string]any{"phase": "Failed", "nodeName": "node-a", "activePods": map[string]any{"pod-1": "node-a"}},
			conflict: true,
		},
		{
			name:     "nodeName without an active pod there",
			status:   map[string]any{"phase": "Running", "nodeName": "node-a", "activePods": map[string]any{"pod-2": "node-b"}},
			conflict: true,
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := TargetOf(vmiObject("vm", tc.status))
			if tc.conflict {
				if !apierrors.IsConflict(err) {
					t.Fatalf("err = %v, want a Conflict", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			if got.Node != tc.wantNode || !slices.Equal(got.Pods, tc.wantPods) {
				t.Errorf("node %q pods %v, want %q %v", got.Node, got.Pods, tc.wantNode, tc.wantPods)
			}
			if got.Namespace != "vms" || got.Name != "vm" || got.UID != "uid-vm" {
				t.Errorf("identity %+v", got)
			}
		})
	}
}

func TestTargetOfBadActivePods(t *testing.T) {
	_, err := TargetOf(vmiObject("vm", map[string]any{"phase": "Running", "activePods": "nope"}))
	if apierrors.ReasonForError(err) != "InternalError" {
		t.Fatalf("err = %v", err)
	}
}

func TestLocate(t *testing.T) {
	scheme := runtime.NewScheme()
	client := dynamicfake.NewSimpleDynamicClientWithCustomListKinds(scheme,
		map[schema.GroupVersionResource]string{GVR: "VirtualMachineInstanceList"},
		vmiObject("up", map[string]any{"phase": "Running", "nodeName": "node-a", "activePods": map[string]any{"p": "node-a"}}))
	l := NewLocator(client)

	got, err := l.Locate(context.Background(), "vms", "up")
	if err != nil || got.Node != "node-a" {
		t.Fatalf("Locate = %+v, %v", got, err)
	}
	_, err = l.Locate(context.Background(), "vms", "missing")
	if !apierrors.IsNotFound(err) {
		t.Fatalf("missing VMI: %v", err)
	}
	if s := err.(apierrors.APIStatus).Status(); s.Code != http.StatusNotFound || s.Details.Group != "kubevirt.io" {
		t.Errorf("status %+v", s)
	}
}

// A VMI on the pod network, as KubeVirt reports it, with the given
// binding and the interfaces of its status.
func networkedVMI(binding string, ifaces ...any) *unstructured.Unstructured {
	u := vmiObject("vm", map[string]any{
		"phase": "Running", "nodeName": "node-a", "activePods": map[string]any{"pod-1": "node-a"},
		"interfaces": ifaces,
	})
	u.Object["spec"] = map[string]any{
		"networks": []any{map[string]any{"name": "default", "pod": map[string]any{}}},
		"domain": map[string]any{"devices": map[string]any{"interfaces": []any{
			map[string]any{"name": "default", binding: map[string]any{}},
		}}},
	}
	return u
}

func TestTargetAddress(t *testing.T) {
	cases := []struct {
		name string
		vmi  *unstructured.Unstructured
		want string
	}{
		{
			name: "masquerade: the pod IP, which KubeVirt reports for the pod network",
			vmi: networkedVMI("masquerade",
				map[string]any{"name": "default", "ipAddress": "10.244.1.23", "ipAddresses": []any{"10.244.1.23", "fd10:244::17"}, "infoSource": "domain, guest-agent"},
			),
			want: "10.244.1.23",
		},
		{
			name: "masquerade, IPv6 only",
			vmi:  networkedVMI("masquerade", map[string]any{"name": "default", "ipAddresses": []any{"fd10:244::17"}, "infoSource": "domain"}),
			want: "fd10:244::17",
		},
		{
			name: "masquerade, no IP yet: what the guest agent reports elsewhere",
			vmi: networkedVMI("masquerade",
				map[string]any{"name": "default", "infoSource": "domain"},
				map[string]any{"name": "lan", "ipAddress": "192.168.10.7", "infoSource": "domain, guest-agent, multus-status"},
			),
			want: "192.168.10.7",
		},
		{
			name: "bridge binding: the first IP the guest agent reports, past loopback and link-local ones",
			vmi: networkedVMI("bridge",
				map[string]any{"name": "lan", "ipAddress": "10.20.0.5", "infoSource": "multus-status"},
				map[string]any{"interfaceName": "lo", "ipAddresses": []any{"127.0.0.1", "::1"}, "infoSource": "guest-agent"},
				map[string]any{"name": "default", "ipAddress": "fe80::1", "ipAddresses": []any{"fe80::1", "10.244.1.40"}, "infoSource": "domain, guest-agent"},
			),
			want: "10.244.1.40",
		},
		{
			name: "no address at all",
			vmi:  networkedVMI("bridge", map[string]any{"name": "default", "infoSource": "domain"}),
			want: "",
		},
		{
			name: "garbage",
			vmi:  networkedVMI("masquerade", map[string]any{"name": "default", "ipAddress": "not-an-ip", "infoSource": "domain, guest-agent"}),
			want: "",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			got, err := TargetOf(tc.vmi)
			if err != nil {
				t.Fatal(err)
			}
			if got.Address != tc.want {
				t.Errorf("address %q, want %q", got.Address, tc.want)
			}
		})
	}
}
