package rdp

import (
	"context"
	"fmt"
	"net"
	"strconv"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime/schema"

	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/guest"
	"github.com/kalik1/hangar/bridge/internal/vmi"
)

// vmResource is KubeVirt's VirtualMachines, which carry the RDP settings.
var vmResource = schema.GroupResource{Group: "kubevirt.io", Resource: "virtualmachines"}

// endpoint is a VM's RDP server as the gateway and the probe see it: the
// VM's settings, and its address on the cluster network.
type endpoint struct {
	Settings
	// Address is the VMI's address; empty when it reports none, or does
	// not run.
	Address string
}

// hostPort is where the bridge connects: the VM's own address and its
// RDP port, never what a client names.
func (e endpoint) hostPort() string {
	return net.JoinHostPort(e.Address, strconv.Itoa(e.Port))
}

// closed is why the bridge does not connect to the endpoint, as rdpprobe
// names it (RDP off for the VM, the VM not running, no address yet); ""
// when it does. The gateway refuses a session for the same reasons.
func (e endpoint) closed(running bool) string {
	switch {
	case !e.Enabled:
		return v1alpha1.RDPReasonDisabled
	case !running:
		return v1alpha1.RDPReasonNotRunning
	case e.Address == "":
		return v1alpha1.RDPReasonNoAddress
	}
	return ""
}

// endpointOf is the one place that says where the gateway and the probe
// connect for a VMI, and whether they may: it reads the VM's settings from
// its VirtualMachine (and its instance, for the guest's OS). A VM with
// neither a VirtualMachine nor a running instance is NotFound.
func (h *Handler) endpointOf(ctx context.Context, t guest.Target) (endpoint, error) {
	vm, err := h.read(ctx, vmResource, t)
	if err != nil {
		return endpoint{}, err
	}
	var inst *unstructured.Unstructured
	if t.Running() {
		if inst, err = h.read(ctx, vmi.GroupResource, t); err != nil {
			return endpoint{}, err
		}
	} else if vm == nil {
		return endpoint{}, apierrors.NewNotFound(vmResource, t.Name)
	}
	defaultPort := h.Port
	if defaultPort == 0 {
		defaultPort = DefaultPort
	}
	return endpoint{Settings: settingsOf(vm, inst, defaultPort), Address: t.Address}, nil
}

// read gets a KubeVirt object of the target's name; nil when there is
// none.
func (h *Handler) read(ctx context.Context, gr schema.GroupResource, t guest.Target) (*unstructured.Unstructured, error) {
	if h.VMs == nil {
		return nil, apierrors.NewInternalError(fmt.Errorf("the RDP gateway has no client to read %s", gr))
	}
	obj, err := h.VMs.Resource(gr.WithVersion("v1")).Namespace(t.Namespace).Get(ctx, t.Name, metav1.GetOptions{})
	switch {
	case apierrors.IsNotFound(err):
		return nil, nil
	case err != nil:
		return nil, apierrors.NewInternalError(fmt.Errorf("reading %s %s: %w", gr, t, err))
	}
	return obj, nil
}
