package server

import (
	"encoding/json"
	"net/http"
	"slices"
	"strconv"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
	"k8s.io/apimachinery/pkg/runtime"
	"k8s.io/apimachinery/pkg/runtime/schema"
	"k8s.io/apimachinery/pkg/types"
	dynamicfake "k8s.io/client-go/dynamic/fake"
	clocktesting "k8s.io/utils/clock/testing"

	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/fakerdp"
	"github.com/kalik1/hangar/bridge/internal/rdp"
)

// The rdpprobe subresource, through the bridge's server as the API
// server's front proxy reaches it: whether a VM answers RDP, and if not,
// why. The guest is a fake RDP server; the VMs are KubeVirt objects in a
// fake API server.

var vmGVR = schema.GroupVersionResource{Group: "kubevirt.io", Version: "v1", Resource: "virtualmachines"}

// virtualMachine is a KubeVirt VirtualMachine with annotations.
func virtualMachine(name string, annotations map[string]string) *unstructured.Unstructured {
	vm := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "kubevirt.io/v1", "kind": "VirtualMachine"}}
	vm.SetNamespace("vms")
	vm.SetName(name)
	vm.SetAnnotations(annotations)
	return vm
}

// instance is the VM's running instance, with what its guest agent
// reports of the OS.
func instance(name string, guestOSInfo map[string]any) *unstructured.Unstructured {
	vmi := &unstructured.Unstructured{Object: map[string]any{"apiVersion": "kubevirt.io/v1", "kind": "VirtualMachineInstance"}}
	vmi.SetNamespace("vms")
	vmi.SetName(name)
	_ = unstructured.SetNestedField(vmi.Object, guestOSInfo, "status", "guestOSInfo")
	return vmi
}

// rdpOn is the annotations of a VM with RDP on at port (0: none).
func rdpOn(port int) map[string]string {
	a := map[string]string{rdp.AnnotationMode: rdp.ModeOn}
	if port != 0 {
		a[rdp.AnnotationPort] = strconv.Itoa(port)
	}
	return a
}

// kubevirtObjects is a fake API server's dynamic client with the objects.
func kubevirtObjects(objs ...runtime.Object) *dynamicfake.FakeDynamicClient {
	return dynamicfake.NewSimpleDynamicClient(runtime.NewScheme(), objs...)
}

// probeBridge starts a bridge whose rdp and rdpprobe subresources are h's.
// The VMIs: vm-local (on this bridge's node), vm-remote (on node-b), both
// at 127.0.0.1; vm-noaddr reports no address. vm-off has no VMI.
func probeBridge(t *testing.T, h *rdp.Handler) *testServer {
	t.Helper()
	fp, fpCA := newFrontProxy(t)
	ts := startServer(t, fp, fpCA, func(c *Config) {
		c.Dispatcher.Locator = fakeLocator{
			"vm-local":  {Namespace: "vms", Name: "vm-local", UID: "uid-local", Node: "node-a", Pods: []types.UID{"p1"}, Address: "127.0.0.1"},
			"vm-remote": {Namespace: "vms", Name: "vm-remote", UID: "uid-remote", Node: "node-b", Pods: []types.UID{"p2"}, Address: "127.0.0.1"},
			"vm-noaddr": {Namespace: "vms", Name: "vm-noaddr", UID: "uid-noaddr", Node: "node-a", Pods: []types.UID{"p3"}},
		}
		c.Dispatcher.Handlers[v1alpha1.SubresourceRDP] = h
		c.Dispatcher.Handlers[v1alpha1.SubresourceRDPProbe] = h.Probe()
	})
	t.Cleanup(h.Close)
	return ts
}

// probe asks rdpprobe of vm as user, and returns the status code and the
// answer.
func probe(t *testing.T, ts *testServer, user, vm string) (int, v1alpha1.RDPProbe, []byte) {
	t.Helper()
	c := ts.client(ts.fpCA.clientCert(t, "front-proxy-client"))
	code, body, _ := ts.do(t, c, call{method: http.MethodGet, path: basePath + vm + "/rdpprobe", header: asUser(user)})
	var p v1alpha1.RDPProbe
	if code == http.StatusOK {
		if err := json.Unmarshal(body, &p); err != nil {
			t.Fatalf("the answer %s: %v", body, err)
		}
	}
	return code, p, body
}

// mustProbe asks rdpprobe of vm as root and expects an answer.
func mustProbe(t *testing.T, ts *testServer, vm string) v1alpha1.RDPProbe {
	t.Helper()
	code, p, body := probe(t, ts, "root", vm)
	if code != http.StatusOK {
		t.Fatalf("rdpprobe of %s: %d %s", vm, code, body)
	}
	return p
}

var probeEpoch = time.Date(2026, 12, 3, 10, 0, 0, 0, time.UTC)

func TestRDPProbeOK(t *testing.T) {
	g := startGuest(t, fakerdp.Config{})
	clock := clocktesting.NewFakePassiveClock(probeEpoch)
	ts := probeBridge(t, &rdp.Handler{
		VMs:   kubevirtObjects(virtualMachine("vm-local", rdpOn(g.Port()))),
		Clock: clock,
	})

	code, p, body := probe(t, ts, "root", "vm-local")
	if code != http.StatusOK {
		t.Fatalf("%d %s", code, body)
	}
	want := v1alpha1.RDPProbe{
		TypeMeta:  metav1.TypeMeta{Kind: "RDPProbe", APIVersion: "subresources.hangar.magesgate.com/v1alpha1"},
		Available: true, Reason: v1alpha1.RDPReasonOK,
		Address: "127.0.0.1", Port: g.Port(),
		// The fake server, like Windows with NLA, selects the best the
		// probe asks for.
		Protocols: []string{v1alpha1.RDPProtocolHybridEx}, NLA: true,
		CheckedAt: metav1.NewTime(probeEpoch),
	}
	if !probeEqual(p, want) {
		t.Errorf("got %+v, want %+v", p, want)
	}
	// One X.224 exchange, no TLS, no sign-in.
	conns := g.Conns()
	if len(conns) != 1 {
		t.Fatalf("the guest saw %d connections, want 1", len(conns))
	}
	requested, err := rdp.ParseConnectionRequest(conns[0].Request)
	if err != nil || requested != rdp.ProtocolSSL|rdp.ProtocolHybrid|rdp.ProtocolHybridEx {
		t.Errorf("the probe asked for protocols %#x (%v), want SSL, HYBRID and HYBRID_EX", requested, err)
	}
	if conns[0].TLSVersion != 0 {
		t.Error("the probe did TLS with the guest")
	}
}

func TestRDPProbeOKWithTLSOnly(t *testing.T) {
	// A server that selects SSL: TLS without NLA (xrdp with
	// security_layer=tls).
	g := startGuest(t, fakerdp.Config{Select: rdp.ProtocolSSL})
	ts := probeBridge(t, &rdp.Handler{VMs: kubevirtObjects(virtualMachine("vm-local", rdpOn(g.Port())))})
	p := mustProbe(t, ts, "vm-local")
	if !p.Available || p.Reason != v1alpha1.RDPReasonOK || p.NLA || !slices.Equal(p.Protocols, []string{v1alpha1.RDPProtocolSSL}) {
		t.Errorf("got %+v, want ok with ssl and no NLA", p)
	}
}

func TestRDPProbeReasons(t *testing.T) {
	closedPort, err := fakerdp.ClosedPort()
	if err != nil {
		t.Fatal(err)
	}
	windows := map[string]any{"id": "mswindows", "name": "Microsoft Windows", "prettyName": "Windows 11 Pro"}
	fedora := map[string]any{"id": "fedora", "name": "Fedora Linux", "prettyName": "Fedora Linux 43"}
	cases := []struct {
		name  string
		guest *fakerdp.Config // nil: nothing listens
		vm    string
		// annotations of the VirtualMachine; with port -1, the guest's port
		// goes in rdp-port.
		annotations map[string]string
		guestOS     map[string]any // the VMI's guestOSInfo; nil: no VMI object
		noVM        bool
		reason      string
		// dials: the probe connects to the guest.
		dials bool
	}{
		{name: "switched off", guest: &fakerdp.Config{}, annotations: map[string]string{rdp.AnnotationMode: rdp.ModeOff}, guestOS: windows,
			reason: v1alpha1.RDPReasonDisabled},
		{name: "automatic, a Linux guest", guest: &fakerdp.Config{}, annotations: map[string]string{}, guestOS: fedora,
			reason: v1alpha1.RDPReasonDisabled},
		{name: "automatic, a guest of unknown OS", guest: &fakerdp.Config{}, annotations: map[string]string{},
			reason: v1alpha1.RDPReasonDisabled},
		{name: "automatic, a Windows guest", guest: &fakerdp.Config{}, annotations: map[string]string{}, guestOS: windows,
			reason: v1alpha1.RDPReasonOK, dials: true},
		{name: "automatic, a VM made for Windows", guest: &fakerdp.Config{}, annotations: map[string]string{"hangar.magesgate.com/os": "windows"},
			reason: v1alpha1.RDPReasonOK, dials: true},
		{name: "a VMI of its own, Windows", guest: &fakerdp.Config{}, noVM: true, guestOS: windows,
			reason: v1alpha1.RDPReasonOK, dials: true},
		{name: "not running", guest: &fakerdp.Config{}, vm: "vm-off", annotations: rdpOn(0), reason: v1alpha1.RDPReasonNotRunning},
		{name: "not running, switched off", guest: &fakerdp.Config{}, vm: "vm-off", annotations: map[string]string{rdp.AnnotationMode: rdp.ModeOff},
			reason: v1alpha1.RDPReasonDisabled},
		{name: "no address", guest: &fakerdp.Config{}, vm: "vm-noaddr", annotations: rdpOn(0), reason: v1alpha1.RDPReasonNoAddress},
		{name: "nothing listening", annotations: rdpOn(0), reason: v1alpha1.RDPReasonRefused, dials: true},
		{name: "a server that never answers", guest: &fakerdp.Config{Behaviour: fakerdp.Silent}, annotations: rdpOn(0),
			reason: v1alpha1.RDPReasonTimeout, dials: true},
		{name: "not an RDP server", guest: &fakerdp.Config{Behaviour: fakerdp.NotRDP}, annotations: rdpOn(0),
			reason: v1alpha1.RDPReasonNotRDP, dials: true},
		{name: "a server that hangs up", guest: &fakerdp.Config{Behaviour: fakerdp.Hangup}, annotations: rdpOn(0),
			reason: v1alpha1.RDPReasonNotRDP, dials: true},
		// RDP, but not one Hangar can use: the session would fail.
		{name: "the server refuses the protocols", guest: &fakerdp.Config{Behaviour: fakerdp.Refuse, FailureCode: 2}, annotations: rdpOn(0),
			reason: v1alpha1.RDPReasonNotRDP, dials: true},
		{name: "standard RDP security only", guest: &fakerdp.Config{Behaviour: fakerdp.StandardSecurity}, annotations: rdpOn(0),
			reason: v1alpha1.RDPReasonNotRDP, dials: true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			port := closedPort
			var g *fakerdp.Server
			if tc.guest != nil {
				g = startGuest(t, *tc.guest)
				port = g.Port()
			}
			vm := tc.vm
			if vm == "" {
				vm = "vm-local"
			}
			var objs []runtime.Object
			if !tc.noVM {
				objs = append(objs, virtualMachine(vm, tc.annotations))
			}
			if tc.guestOS != nil {
				objs = append(objs, instance(vm, tc.guestOS))
			}
			ts := probeBridge(t, &rdp.Handler{Port: port, VMs: kubevirtObjects(objs...), ProbeTimeout: 300 * time.Millisecond})

			p := mustProbe(t, ts, vm)
			if p.Reason != tc.reason || p.Available != (tc.reason == v1alpha1.RDPReasonOK) {
				t.Errorf("available %v, reason %q; want %q", p.Available, p.Reason, tc.reason)
			}
			if p.Port != port {
				t.Errorf("port %d, want %d", p.Port, port)
			}
			if p.CheckedAt.IsZero() {
				t.Error("no checkedAt")
			}
			if p.Reason != v1alpha1.RDPReasonOK && (len(p.Protocols) != 0 || p.NLA) {
				t.Errorf("protocols %v and NLA %v without RDP", p.Protocols, p.NLA)
			}
			if g != nil {
				if n := len(g.Conns()); (n > 0) != tc.dials {
					t.Errorf("the probe connected to the guest %d times; want a connection: %v", n, tc.dials)
				}
				for _, c := range g.Conns() {
					if c.TLSVersion != 0 {
						t.Error("the probe did TLS with the guest")
					}
				}
			}
		})
	}
}

func TestRDPProbeHonoursThePort(t *testing.T) {
	g := startGuest(t, fakerdp.Config{})
	decoy := startGuest(t, fakerdp.Config{})
	// Without rdp-port the VM would be probed at decoy's port.
	ts := probeBridge(t, &rdp.Handler{Port: decoy.Port(), VMs: kubevirtObjects(virtualMachine("vm-local", rdpOn(g.Port())))})
	p := mustProbe(t, ts, "vm-local")
	if p.Reason != v1alpha1.RDPReasonOK || p.Port != g.Port() {
		t.Errorf("reason %q at port %d, want ok at %d", p.Reason, p.Port, g.Port())
	}
	if len(g.Conns()) != 1 || len(decoy.Conns()) != 0 {
		t.Errorf("the VM's port saw %d connections, the default port %d", len(g.Conns()), len(decoy.Conns()))
	}
}

func TestRDPProbeCache(t *testing.T) {
	g := startGuest(t, fakerdp.Config{})
	other := startGuest(t, fakerdp.Config{})
	clock := clocktesting.NewFakePassiveClock(probeEpoch)
	vms := kubevirtObjects(virtualMachine("vm-local", rdpOn(g.Port())))
	ts := probeBridge(t, &rdp.Handler{VMs: vms, Clock: clock})

	first := mustProbe(t, ts, "vm-local")
	clock.SetTime(probeEpoch.Add(20 * time.Second))
	again := mustProbe(t, ts, "vm-local")
	if n := len(g.Conns()); n != 1 {
		t.Fatalf("two probes within 30 s connected %d times, want once", n)
	}
	if !probeEqual(again, first) {
		t.Errorf("the cached answer %+v, want the first %+v", again, first)
	}

	// Another VM is probed on its own.
	if p := mustProbe(t, ts, "vm-noaddr"); p.Reason != v1alpha1.RDPReasonDisabled {
		t.Errorf("vm-noaddr: %q", p.Reason)
	}

	// After 30 s the probe connects again.
	clock.SetTime(probeEpoch.Add(31 * time.Second))
	later := mustProbe(t, ts, "vm-local")
	if n := len(g.Conns()); n != 2 {
		t.Fatalf("a probe after 30 s: %d connections in all, want 2", n)
	}
	if !later.CheckedAt.Time.Equal(probeEpoch.Add(31 * time.Second)) {
		t.Errorf("checkedAt %v, want the new check's time", later.CheckedAt)
	}

	// A new port is not the cached one.
	vm := virtualMachine("vm-local", rdpOn(other.Port()))
	if _, err := vms.Resource(vmGVR).Namespace("vms").Update(t.Context(), vm, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if p := mustProbe(t, ts, "vm-local"); p.Port != other.Port() || len(other.Conns()) != 1 {
		t.Errorf("after the port changed: port %d, %d connections to it", p.Port, len(other.Conns()))
	}

	// Switched off: disabled at once, whatever the cache holds.
	vm = virtualMachine("vm-local", map[string]string{rdp.AnnotationMode: rdp.ModeOff, rdp.AnnotationPort: strconv.Itoa(other.Port())})
	if _, err := vms.Resource(vmGVR).Namespace("vms").Update(t.Context(), vm, metav1.UpdateOptions{}); err != nil {
		t.Fatal(err)
	}
	if p := mustProbe(t, ts, "vm-local"); p.Reason != v1alpha1.RDPReasonDisabled {
		t.Errorf("after RDP was switched off: %q", p.Reason)
	}
}

func TestRDPProbeAuthorization(t *testing.T) {
	g := startGuest(t, fakerdp.Config{})
	ts := probeBridge(t, &rdp.Handler{VMs: kubevirtObjects(virtualMachine("vm-local", rdpOn(g.Port())))})
	for _, user := range []string{"alice", "olga", "root"} { // a viewer, an operator, an admin
		if code, p, body := probe(t, ts, user, "vm-local"); code != http.StatusOK || p.Reason != v1alpha1.RDPReasonOK {
			t.Errorf("%s: %d %s", user, code, body)
		}
	}
	// The bridge's own review refuses a user without the role, before
	// anything reaches the guest.
	if code, _, body := probe(t, ts, "bob", "vm-local"); code != http.StatusForbidden {
		t.Errorf("bob (guestfiles only): %d %s", code, body)
	}
	if ra := ts.sar.lastResource(); ra == nil || ra.Subresource != v1alpha1.SubresourceRDPProbe || ra.Verb != "get" || ra.Name != "vm-local" {
		t.Errorf("the last review was %+v", ra)
	}
	// Only get.
	c := ts.client(ts.fpCA.clientCert(t, "front-proxy-client"))
	if code, _, _ := ts.do(t, c, call{method: http.MethodPost, path: basePath + "vm-local/rdpprobe", header: asUser("root")}); code != http.StatusMethodNotAllowed {
		t.Errorf("POST: %d, want 405", code)
	}
}

func TestRDPProbeServedOnAnyNode(t *testing.T) {
	g := startGuest(t, fakerdp.Config{})
	ts := probeBridge(t, &rdp.Handler{VMs: kubevirtObjects(virtualMachine("vm-remote", rdpOn(g.Port())))})
	if p := mustProbe(t, ts, "vm-remote"); p.Reason != v1alpha1.RDPReasonOK {
		t.Errorf("vm-remote: %q", p.Reason)
	}
	if _, n := ts.forwarder.last(); n != 0 {
		t.Errorf("%d calls forwarded, want none", n)
	}
}

func TestRDPProbeOfAMissingVM(t *testing.T) {
	ts := probeBridge(t, &rdp.Handler{VMs: kubevirtObjects()})
	if code, _, body := probe(t, ts, "root", "vm-gone"); code != http.StatusNotFound {
		t.Errorf("%d %s, want 404", code, body)
	}
}

// probeEqual compares two answers, checkedAt to the second (RFC 3339).
func probeEqual(a, b v1alpha1.RDPProbe) bool {
	return a.TypeMeta == b.TypeMeta && a.Available == b.Available && a.Reason == b.Reason && a.Address == b.Address &&
		a.Port == b.Port && slices.Equal(a.Protocols, b.Protocols) && a.NLA == b.NLA &&
		a.CheckedAt.Time.Truncate(time.Second).Equal(b.CheckedAt.Time.Truncate(time.Second))
}

// The session honours the same settings as the probe.

func TestRDPSessionDialsTheVMsPort(t *testing.T) {
	g := startGuest(t, fakerdp.Config{})
	decoy := startGuest(t, fakerdp.Config{})
	ts, cert := rdpBridge(t, &rdp.Handler{Port: decoy.Port(), VMs: kubevirtObjects(virtualMachine("vm-local", rdpOn(g.Port())))}, time.Minute)
	ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	req, _ := clientRequest(t, decoy.Addr())
	if err := ws.WriteMessage(websocket.BinaryMessage, req); err != nil {
		t.Fatal(err)
	}
	answer := readPDU(t, ws)
	if answer.Error != (rdp.Error{}) {
		t.Fatalf("error %+v", answer.Error)
	}
	if answer.ServerAddr != g.Addr() {
		t.Errorf("server address %q, want the VM's port %q", answer.ServerAddr, g.Addr())
	}
	if len(g.Conns()) != 1 || len(decoy.Conns()) != 0 {
		t.Errorf("the VM's port saw %d connections, the default port and the client's destination %d", len(g.Conns()), len(decoy.Conns()))
	}
	echoes(t, ws, []byte("CredSSP TSRequest"))
}

func TestRDPSessionRefusedWhenRDPIsOff(t *testing.T) {
	g := startGuest(t, fakerdp.Config{})
	linux := map[string]any{"id": "fedora", "name": "Fedora Linux"}
	for name, objs := range map[string][]runtime.Object{
		"switched off":             {virtualMachine("vm-local", map[string]string{rdp.AnnotationMode: rdp.ModeOff})},
		"automatic, a Linux guest": {virtualMachine("vm-local", nil), instance("vm-local", linux)},
	} {
		t.Run(name, func(t *testing.T) {
			ts, cert := rdpBridge(t, &rdp.Handler{Port: g.Port(), VMs: kubevirtObjects(objs...)}, time.Minute)
			ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
			if err != nil {
				t.Fatalf("handshake: %v (%v)", err, resp)
			}
			defer func() { _ = ws.Close() }()
			req, _ := clientRequest(t, "")
			_ = ws.WriteMessage(websocket.BinaryMessage, req)
			if p := readPDU(t, ws); p.Error != (rdp.Error{Code: rdp.ErrorDisabled}) {
				t.Errorf("error %+v, want %d", p.Error, rdp.ErrorDisabled)
			}
			if code := closedWith(t, ws); code != websocket.CloseNormalClosure {
				t.Errorf("close code %d", code)
			}
			if n := len(g.Conns()); n != 0 {
				t.Errorf("the gateway connected to the guest %d times", n)
			}
		})
	}
}
