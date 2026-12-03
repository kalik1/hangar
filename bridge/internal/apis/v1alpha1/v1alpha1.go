// Package v1alpha1 is the guest bridge's API: the group version
// subresources.hangar.magesgate.com/v1alpha1.
//
// The group serves subresources of KubeVirt's virtualmachineinstances only,
// as subresources.kubevirt.io does: the parent kind stays KubeVirt's, and
// discovery lists no parent resource. Calls go to
//
//	/apis/subresources.hangar.magesgate.com/v1alpha1/namespaces/{ns}/virtualmachineinstances/{name}/{subresource}
//
// and the HTTP method decides the RBAC verb: GET get, POST create, PUT
// update, DELETE delete. A websocket subresource is a GET that upgrades,
// so its verb is get.
package v1alpha1

import (
	"slices"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/runtime/schema"
)

const (
	// GroupName is the API group of the guest bridge.
	GroupName = "subresources.hangar.magesgate.com"
	// Version is the only version of the group.
	Version = "v1alpha1"

	// Resource is the parent resource of every subresource: KubeVirt's VMIs.
	Resource = "virtualmachineinstances"

	// SubresourceGuestInfo is the read-only subresource with what the guest
	// agent reports. Its answer is a GuestInfo.
	SubresourceGuestInfo = "guestinfo"
	// SubresourceGuestFiles is the subresource of file operations in the
	// guest.
	SubresourceGuestFiles = "guestfiles"
	// SubresourceGuestSetup is the subresource of what Hangar sets up in a
	// Windows guest for the remote desktop. Its answer is a GuestSetup.
	SubresourceGuestSetup = "guestsetup"
	// SubresourceRDP is the guest's remote desktop: a websocket that
	// carries IronRDP's RDCleanPath protocol to the guest's RDP server.
	SubresourceRDP = "rdp"
	// SubresourceRDPProbe tells whether the guest answers RDP. Its answer
	// is an RDPProbe.
	SubresourceRDPProbe = "rdpprobe"
)

// SchemeGroupVersion is the group version of the guest bridge's API.
var SchemeGroupVersion = schema.GroupVersion{Group: GroupName, Version: Version}

// Subresource is one subresource of virtualmachineinstances in this group.
type Subresource struct {
	// Name is the subresource's name, such as "guestinfo".
	Name string
	// Kind is the kind of its answer, such as "GuestInfo".
	Kind string
	// Verbs are the RBAC verbs it accepts. A call with another verb is
	// refused with 405 before it reaches the subresource's handler.
	Verbs []string
	// Websocket marks a subresource whose calls are websocket handshakes
	// that last as long as their session: the bridge serves them as
	// long-running requests, without the API server's request timeout. It
	// refuses any other call to it with 400.
	Websocket bool
	// AnyNode marks a subresource that any bridge pod serves, whatever
	// the VMI's node: it reaches the guest over the cluster network, not
	// through the node's launchers. Its calls are never forwarded.
	AnyNode bool
	// ServesStopped marks an AnyNode subresource that also answers for a
	// VM whose instance does not run (there is none, it has stopped, or it
	// runs on no node): its handler then gets a Target with the namespace
	// and the name only.
	ServesStopped bool
}

// Allows reports whether the subresource accepts the RBAC verb.
func (s Subresource) Allows(verb string) bool {
	return slices.Contains(s.Verbs, verb)
}

// API is a list of subresources: what a bridge lists in discovery and
// serves. Its order is discovery's order.
type API []Subresource

// Subresources is the approved API.
var Subresources = API{
	{Name: SubresourceGuestInfo, Kind: "GuestInfo", Verbs: []string{"get"}},
	{Name: SubresourceGuestFiles, Kind: "GuestFiles", Verbs: []string{"get", "create", "update", "delete"}},
	{Name: SubresourceGuestSetup, Kind: "GuestSetup", Verbs: []string{"get", "update", "delete"}},
	{Name: SubresourceRDP, Kind: "RDPSession", Verbs: []string{"get"}, Websocket: true, AnyNode: true},
	{Name: SubresourceRDPProbe, Kind: "RDPProbe", Verbs: []string{"get"}, AnyNode: true, ServesStopped: true},
}

// Lookup returns the subresource with the given name.
func (a API) Lookup(name string) (Subresource, bool) {
	for _, s := range a {
		if s.Name == name {
			return s, true
		}
	}
	return Subresource{}, false
}

// APIResources returns the group version's resources as legacy discovery
// lists them: "virtualmachineinstances/<subresource>", namespaced, with the
// answer's kind and the verbs.
func (a API) APIResources() []metav1.APIResource {
	out := make([]metav1.APIResource, 0, len(a))
	for _, s := range a {
		out = append(out, metav1.APIResource{
			Name:       Resource + "/" + s.Name,
			Namespaced: true,
			Kind:       s.Kind,
			Verbs:      slices.Clone(s.Verbs),
		})
	}
	return out
}

// APIGroup returns the group as discovery lists it.
func APIGroup() metav1.APIGroup {
	gv := metav1.GroupVersionForDiscovery{GroupVersion: SchemeGroupVersion.String(), Version: Version}
	return metav1.APIGroup{
		Name:             GroupName,
		Versions:         []metav1.GroupVersionForDiscovery{gv},
		PreferredVersion: gv,
	}
}
