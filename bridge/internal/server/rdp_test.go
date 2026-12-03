package server

import (
	"bytes"
	"crypto/sha256"
	"crypto/tls"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"slices"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"
	clocktesting "k8s.io/utils/clock/testing"

	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/fakerdp"
	"github.com/kalik1/hangar/bridge/internal/guest"
	"github.com/kalik1/hangar/bridge/internal/rdp"
)

// The rdp subresource, through the bridge's server as the API server's
// front proxy reaches it, with a fake RDP server as the guest: the
// websocket bytes an RDCleanPath client (IronRDP in the browser) sees.

// rdpBridge starts a bridge whose rdp subresource dials the guest at
// h.Port. The VMIs: vm-local (on this bridge's node) and vm-remote (on
// node-b) are at 127.0.0.1; vm-noaddr reports no address. Unless h has
// its own VMs, the three have RDP on, without a port of their own.
func rdpBridge(t *testing.T, h *rdp.Handler, timeout time.Duration) (*testServer, []tls.Certificate) {
	t.Helper()
	if h.VMs == nil {
		h.VMs = kubevirtObjects(virtualMachine("vm-local", rdpOn(0)), virtualMachine("vm-remote", rdpOn(0)), virtualMachine("vm-noaddr", rdpOn(0)))
	}
	fp, fpCA := newFrontProxy(t)
	ts := startServer(t, fp, fpCA, func(c *Config) {
		c.RequestTimeout = timeout
		c.Dispatcher.Locator = fakeLocator{
			"vm-local":  {Namespace: "vms", Name: "vm-local", Node: "node-a", Pods: []types.UID{"p1"}, Address: "127.0.0.1"},
			"vm-remote": {Namespace: "vms", Name: "vm-remote", Node: "node-b", Pods: []types.UID{"p2"}, Address: "127.0.0.1"},
			"vm-noaddr": {Namespace: "vms", Name: "vm-noaddr", Node: "node-a", Pods: []types.UID{"p3"}},
		}
		c.Dispatcher.Handlers[v1alpha1.SubresourceRDP] = h
	})
	t.Cleanup(h.Close)
	return ts, []tls.Certificate{fpCA.clientCert(t, "front-proxy-client")}
}

func startGuest(t *testing.T, cfg fakerdp.Config) *fakerdp.Server {
	t.Helper()
	g, err := fakerdp.Start(cfg)
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(g.Close)
	return g
}

// dialRDP opens the rdp websocket of vm as user, offering what Headlamp
// and the console offer.
func dialRDP(t *testing.T, ts *testServer, cert []tls.Certificate, user, vm string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	return ts.dialSocket(t, cert, basePath+vm+"/rdp", header(asUser(user)), "base64.binary.k8s.io", rdp.Subprotocol)
}

// clientRequest is what IronRDP sends first: the X.224 Connection Request
// it would send the server, in an RDCleanPath request.
func clientRequest(t *testing.T, destination string) (pdu []byte, x224 []byte) {
	t.Helper()
	x224 = rdp.ConnectionRequest(rdp.ProtocolSSL | rdp.ProtocolHybrid | rdp.ProtocolHybridEx)
	pdu, err := rdp.PDU{Destination: destination, ProxyAuth: "not-a-credential", X224: x224}.Marshal()
	if err != nil {
		t.Fatal(err)
	}
	return pdu, x224
}

// readPDU reads the gateway's RDCleanPath answer.
func readPDU(t *testing.T, ws *websocket.Conn) *rdp.PDU {
	t.Helper()
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	kind, msg, err := ws.ReadMessage()
	if err != nil {
		t.Fatalf("reading the RDCleanPath answer: %v", err)
	}
	if kind != websocket.BinaryMessage {
		t.Fatalf("a message of type %d", kind)
	}
	p, err := rdp.ParsePDU(msg)
	if err != nil {
		t.Fatalf("the answer: %v (% x)", err, msg)
	}
	return p
}

// readBytes reads n bytes of binary messages.
func readBytes(t *testing.T, ws *websocket.Conn, n int) []byte {
	t.Helper()
	var got []byte
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	for len(got) < n {
		kind, msg, err := ws.ReadMessage()
		if err != nil {
			t.Fatalf("after %d of %d bytes: %v", len(got), n, err)
		}
		if kind != websocket.BinaryMessage {
			t.Fatalf("a message of type %d", kind)
		}
		got = append(got, msg...)
	}
	return got
}

// echoes sends data as plaintext RDP and reads it back through the guest's
// echo.
func echoes(t *testing.T, ws *websocket.Conn, data []byte) {
	t.Helper()
	if err := ws.WriteMessage(websocket.BinaryMessage, data); err != nil {
		t.Fatal(err)
	}
	if got := readBytes(t, ws, len(data)); !bytes.Equal(got, data) {
		t.Fatalf("echo %q, want %q", got, data)
	}
}

// closedWith reads until the gateway closes the websocket, and returns
// the close code.
func closedWith(t *testing.T, ws *websocket.Conn) int {
	t.Helper()
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	for {
		_, _, err := ws.ReadMessage()
		if err == nil {
			continue
		}
		var ce *websocket.CloseError
		if errors.As(err, &ce) {
			return ce.Code
		}
		t.Fatalf("the websocket ended without a close frame: %v", err)
	}
}

func TestRDPSession(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{}) // takes TLS 1.3, as Windows 11
	decoy := startGuest(t, fakerdp.Config{})
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port()}, time.Minute)

	ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	if ws.Subprotocol() != rdp.Subprotocol {
		t.Errorf("subprotocol %q, want %q", ws.Subprotocol(), rdp.Subprotocol)
	}

	// The client asks for another server: the gateway dials the VM's.
	req, x224 := clientRequest(t, decoy.Addr())
	if err := ws.WriteMessage(websocket.BinaryMessage, req); err != nil {
		t.Fatal(err)
	}
	answer := readPDU(t, ws)
	if answer.Error != (rdp.Error{}) {
		t.Fatalf("error %+v", answer.Error)
	}
	conns := guestRDP.Conns()
	if len(conns) != 1 || len(decoy.Conns()) != 0 {
		t.Fatalf("the VM's server saw %d connections, the client's destination %d", len(conns), len(decoy.Conns()))
	}
	if !bytes.Equal(conns[0].Request, x224) {
		t.Errorf("the guest got the Connection Request % x, want the client's % x", conns[0].Request, x224)
	}
	if !bytes.Equal(answer.X224, conns[0].Confirm) {
		t.Errorf("the answer's Connection Confirm % x, want the guest's % x", answer.X224, conns[0].Confirm)
	}
	if !slices.EqualFunc(answer.ServerCertChain, guestRDP.Chain, bytes.Equal) || len(answer.ServerCertChain) != 2 {
		t.Errorf("certificate chain of %d certificates, want the guest's %d", len(answer.ServerCertChain), len(guestRDP.Chain))
	}
	if answer.ServerAddr != guestRDP.Addr() {
		t.Errorf("server address %q, want %q", answer.ServerAddr, guestRDP.Addr())
	}

	// Plaintext RDP both ways, in messages of any size.
	echoes(t, ws, []byte("CredSSP TSRequest"))
	echoes(t, ws, bytes.Repeat([]byte("frame "), 50000))

	// Recorded before the guest's first echo.
	if v := guestRDP.Conns()[0].TLSVersion; v != tls.VersionTLS12 {
		t.Errorf("TLS with the guest: %s, want TLS 1.2", tls.VersionName(v))
	}
}

// IronRDP sends a whole answer of a virtual channel in one websocket
// message: a shared folder's answer to a read of a few megabytes is one
// message of that size. The session carries it to the guest.
func TestRDPCarriesLargeMessagesFromTheBrowser(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{})
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port()}, time.Minute)
	ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	req, _ := clientRequest(t, guestRDP.Addr())
	if err := ws.WriteMessage(websocket.BinaryMessage, req); err != nil {
		t.Fatal(err)
	}
	if answer := readPDU(t, ws); answer.Error != (rdp.Error{}) {
		t.Fatalf("error %+v", answer.Error)
	}

	data := bytes.Repeat([]byte("a drive read answer "), 8<<20/20) // 8 MiB
	sent := make(chan error, 1)
	go func() { sent <- ws.WriteMessage(websocket.BinaryMessage, data) }()
	if got := readBytes(t, ws, len(data)); !bytes.Equal(got, data) {
		t.Fatalf("the guest echoed %d bytes that differ from the %d sent", len(got), len(data))
	}
	if err := <-sent; err != nil {
		t.Fatal(err)
	}
	echoes(t, ws, []byte("the session goes on"))
}

func TestRDPGuestEndsTheSession(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{Session: func(c net.Conn) {
		_, _ = c.Write([]byte("bye"))
	}})
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port()}, time.Minute)
	ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	req, _ := clientRequest(t, "")
	_ = ws.WriteMessage(websocket.BinaryMessage, req)
	if p := readPDU(t, ws); p.Error != (rdp.Error{}) {
		t.Fatalf("error %+v", p.Error)
	}
	if got := readBytes(t, ws, 3); string(got) != "bye" {
		t.Fatalf("got %q", got)
	}
	if code := closedWith(t, ws); code != websocket.CloseNormalClosure {
		t.Errorf("close code %d, want %d", code, websocket.CloseNormalClosure)
	}
}

func TestRDPRefusals(t *testing.T) {
	closedPort, err := fakerdp.ClosedPort()
	if err != nil {
		t.Fatal(err)
	}
	cases := []struct {
		name  string
		guest *fakerdp.Config // nil: nothing listens
		vm    string
		want  rdp.Error
		// The guest's Connection Confirm comes back with the error.
		confirm bool
	}{
		{name: "not an RDP server", guest: &fakerdp.Config{Behaviour: fakerdp.NotRDP}, want: rdp.Error{Code: rdp.ErrorNotRDP}},
		{name: "a server that hangs up", guest: &fakerdp.Config{Behaviour: fakerdp.Hangup}, want: rdp.Error{Code: rdp.ErrorNotRDP}},
		{name: "a server that never answers", guest: &fakerdp.Config{Behaviour: fakerdp.Silent},
			want: rdp.Error{Code: rdp.ErrorTargetUnreachable, WSAError: rdp.WSATimedOut}},
		{name: "nothing listening", want: rdp.Error{Code: rdp.ErrorTargetUnreachable, WSAError: rdp.WSARefused}},
		{name: "the server refuses the protocols", guest: &fakerdp.Config{Behaviour: fakerdp.Refuse},
			want: rdp.Error{Code: rdp.ErrorNegotiation}, confirm: true},
		{name: "standard RDP security only", guest: &fakerdp.Config{Behaviour: fakerdp.StandardSecurity}, want: rdp.Error{Code: rdp.ErrorNoTLS}},
		{name: "a TLS 1.3-only server", guest: &fakerdp.Config{MinTLSVersion: tls.VersionTLS13},
			want: rdp.Error{Code: rdp.ErrorTLSHandshake, TLSAlert: 70}},
		{name: "a VM without an address", guest: &fakerdp.Config{}, vm: "vm-noaddr", want: rdp.Error{Code: rdp.ErrorNoAddress}},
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
			ts, cert := rdpBridge(t, &rdp.Handler{Port: port, HandshakeTimeout: time.Second}, time.Minute)
			ws, resp, err := dialRDP(t, ts, cert, "root", vm)
			if err != nil {
				t.Fatalf("handshake: %v (%v)", err, resp)
			}
			defer func() { _ = ws.Close() }()
			req, _ := clientRequest(t, "")
			_ = ws.WriteMessage(websocket.BinaryMessage, req)
			p := readPDU(t, ws)
			if p.Error != tc.want {
				t.Errorf("error %+v, want %+v", p.Error, tc.want)
			}
			if g != nil && tc.confirm {
				if conns := g.Conns(); len(conns) != 1 || !bytes.Equal(p.X224, conns[0].Confirm) {
					t.Errorf("the answer carries % x, want the guest's Connection Confirm", p.X224)
				}
			} else if len(p.X224) != 0 || len(p.ServerCertChain) != 0 {
				t.Errorf("an error with a Connection Confirm or a certificate chain: %+v", p)
			}
			if g != nil {
				for _, c := range g.Conns() {
					if c.TLSVersion != 0 {
						t.Errorf("the gateway did TLS with the guest")
					}
				}
			}
			if code := closedWith(t, ws); code != websocket.CloseNormalClosure {
				t.Errorf("close code %d, want %d", code, websocket.CloseNormalClosure)
			}
		})
	}
}

func TestRDPBadRequests(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{})
	x224 := rdp.ConnectionRequest(rdp.ProtocolHybrid)
	pdu := func(p rdp.PDU) []byte {
		b, err := p.Marshal()
		if err != nil {
			t.Fatal(err)
		}
		return b
	}
	cases := []struct {
		name string
		send []byte
		want rdp.Error
	}{
		{"not RDCleanPath", []byte("GET / HTTP/1.1\r\n\r\n"), rdp.Error{Code: rdp.ErrorGeneral, HTTPStatus: http.StatusBadRequest}},
		{"no Connection Request (VMConnect)", pdu(rdp.PDU{Destination: "vm", PreconnectionBlob: "vm-id;EnhancedMode=1"}),
			rdp.Error{Code: rdp.ErrorGeneral, HTTPStatus: http.StatusNotImplemented}},
		{"a preconnection blob", pdu(rdp.PDU{X224: x224, PreconnectionBlob: "blob"}), rdp.Error{Code: rdp.ErrorGeneral, HTTPStatus: http.StatusNotImplemented}},
		{"a Connection Confirm for a request", pdu(rdp.PDU{X224: []byte{3, 0, 0, 11, 6, 0xd0, 0, 0, 0, 0, 0}}),
			rdp.Error{Code: rdp.ErrorGeneral, HTTPStatus: http.StatusBadRequest}},
		{"bytes after the request", append(pdu(rdp.PDU{X224: x224}), 1, 2, 3), rdp.Error{Code: rdp.ErrorGeneral, HTTPStatus: http.StatusBadRequest}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port()}, time.Minute)
			ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
			if err != nil {
				t.Fatalf("handshake: %v (%v)", err, resp)
			}
			defer func() { _ = ws.Close() }()
			_ = ws.WriteMessage(websocket.BinaryMessage, tc.send)
			if p := readPDU(t, ws); p.Error != tc.want {
				t.Errorf("error %+v, want %+v", p.Error, tc.want)
			}
		})
	}
	if n := len(guestRDP.Conns()); n != 0 {
		t.Errorf("the gateway dialled the guest %d times for bad requests", n)
	}
}

func TestRDPRequestInPieces(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{})
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port()}, time.Minute)
	ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	req, _ := clientRequest(t, "vm")
	for _, part := range [][]byte{req[:1], req[1:5], req[5:]} {
		_ = ws.WriteMessage(websocket.BinaryMessage, part)
	}
	if p := readPDU(t, ws); p.Error != (rdp.Error{}) || len(p.ServerCertChain) == 0 {
		t.Fatalf("answer %+v", p)
	}
	echoes(t, ws, []byte("after a request in three messages"))
}

func TestRDPAuthorization(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{})
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port()}, time.Minute)

	// A VM operator: the session opens.
	ws, resp, err := dialRDP(t, ts, cert, "olga", "vm-local")
	if err != nil {
		t.Fatalf("operator: %v (%v)", err, resp)
	}
	req, _ := clientRequest(t, "")
	_ = ws.WriteMessage(websocket.BinaryMessage, req)
	if p := readPDU(t, ws); p.Error != (rdp.Error{}) {
		t.Fatalf("operator: error %+v", p.Error)
	}
	_ = ws.Close()

	// A viewer: refused before the upgrade, after asking for get on rdp.
	ws, resp, err = dialRDP(t, ts, cert, "alice", "vm-local")
	if err == nil {
		_ = ws.Close()
		t.Fatal("the viewer's handshake succeeded")
	}
	if resp == nil || resp.StatusCode != http.StatusForbidden {
		t.Fatalf("viewer: %v (%v)", err, resp)
	}
	body, _ := io.ReadAll(resp.Body)
	_ = resp.Body.Close()
	var s metav1.Status
	if json.Unmarshal(body, &s) != nil || s.Code != http.StatusForbidden {
		t.Errorf("viewer: not a Status: %s", body)
	}
	want := authorizationv1.ResourceAttributes{Namespace: "vms", Verb: "get", Group: v1alpha1.GroupName,
		Version: v1alpha1.Version, Resource: v1alpha1.Resource, Subresource: "rdp", Name: "vm-local"}
	if ra := ts.sar.lastResource(); ra == nil || *ra != want {
		t.Errorf("SubjectAccessReview %+v, want %+v", ra, want)
	}
	if n := len(guestRDP.Conns()); n != 1 {
		t.Errorf("the guest saw %d connections, want the operator's only", n)
	}
}

func TestRDPServedOnAnyNode(t *testing.T) {
	// vm-remote runs on node-b: this bridge dials it itself.
	guestRDP := startGuest(t, fakerdp.Config{})
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port()}, time.Minute)
	ws, resp, err := dialRDP(t, ts, cert, "root", "vm-remote")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	req, _ := clientRequest(t, "")
	_ = ws.WriteMessage(websocket.BinaryMessage, req)
	if p := readPDU(t, ws); p.Error != (rdp.Error{}) {
		t.Fatalf("error %+v", p.Error)
	}
	echoes(t, ws, []byte("served here"))
	if _, n := ts.forwarder.last(); n != 0 {
		t.Errorf("the call was forwarded %d times", n)
	}
}

func TestRDPOutlivesTheRequestTimeout(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{})
	const timeout = time.Second
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port()}, timeout)
	ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	req, _ := clientRequest(t, "")
	_ = ws.WriteMessage(websocket.BinaryMessage, req)
	if p := readPDU(t, ws); p.Error != (rdp.Error{}) {
		t.Fatalf("error %+v", p.Error)
	}
	for start := time.Now(); time.Since(start) < 3*timeout; time.Sleep(timeout / 4) {
		echoes(t, ws, []byte("still here"))
	}
}

func TestRDPKeepsAnIdleSessionAlive(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{})
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port(), PingInterval: 100 * time.Millisecond}, time.Minute)
	ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	pings := make(chan struct{}, 10)
	ws.SetPingHandler(func(string) error {
		pings <- struct{}{}
		return nil
	})
	req, _ := clientRequest(t, "")
	_ = ws.WriteMessage(websocket.BinaryMessage, req)
	if p := readPDU(t, ws); p.Error != (rdp.Error{}) {
		t.Fatalf("error %+v", p.Error)
	}
	go func() {
		for {
			if _, _, err := ws.ReadMessage(); err != nil {
				return
			}
		}
	}()
	select {
	case <-pings:
	case <-time.After(5 * time.Second):
		t.Fatal("no ping from the gateway")
	}
}

func TestRDPSessionsEndWhenTheBridgeStops(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{})
	h := &rdp.Handler{Port: guestRDP.Port()}
	ts, cert := rdpBridge(t, h, time.Minute)
	ws, resp, err := dialRDP(t, ts, cert, "root", "vm-local")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	req, _ := clientRequest(t, "")
	_ = ws.WriteMessage(websocket.BinaryMessage, req)
	if p := readPDU(t, ws); p.Error != (rdp.Error{}) {
		t.Fatalf("error %+v", p.Error)
	}
	echoes(t, ws, []byte("before"))
	h.Close()
	if code := closedWith(t, ws); code != websocket.CloseGoingAway {
		t.Errorf("close code %d, want %d", code, websocket.CloseGoingAway)
	}
}

// The handler a test bridge gets when it serves no rdp: the approved API
// lists it, and a bridge without a handler answers 501 before the upgrade.
func TestRDPWithoutAHandler(t *testing.T) {
	fp, fpCA := newFrontProxy(t)
	ts := startServer(t, fp, fpCA)
	_, resp, err := dialRDP(t, ts, []tls.Certificate{fpCA.clientCert(t, "front-proxy-client")}, "root", "vm-local")
	if err == nil || resp == nil || resp.StatusCode != http.StatusNotImplemented {
		t.Fatalf("%v (%v)", err, resp)
	}
	_ = resp.Body.Close()
}

var _ guest.Handler = (*rdp.Handler)(nil)

// openSession opens an RDP session of vm as user and checks that the
// gateway answers without an error.
func openSession(t *testing.T, ts *testServer, cert []tls.Certificate, user, vm string) *websocket.Conn {
	t.Helper()
	ws, p := trySession(t, ts, cert, user, vm)
	if p.Error != (rdp.Error{}) {
		_ = ws.Close()
		t.Fatalf("error %+v", p.Error)
	}
	return ws
}

// trySession sends a Connection Request and returns the gateway's answer.
func trySession(t *testing.T, ts *testServer, cert []tls.Certificate, user, vm string) (*websocket.Conn, *rdp.PDU) {
	t.Helper()
	ws, resp, err := dialRDP(t, ts, cert, user, vm)
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	req, _ := clientRequest(t, "")
	if err := ws.WriteMessage(websocket.BinaryMessage, req); err != nil {
		t.Fatal(err)
	}
	return ws, readPDU(t, ws)
}

func TestRDPSessionCap(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{})
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port()}, time.Minute)

	var open []*websocket.Conn
	defer func() {
		for _, ws := range open {
			_ = ws.Close()
		}
	}()
	for range 64 {
		open = append(open, openSession(t, ts, cert, "olga", "vm-local"))
	}

	// The 65th: refused inside the session, where the console reads why.
	ws, p := trySession(t, ts, cert, "olga", "vm-local")
	if want := (rdp.Error{Code: rdp.ErrorGeneral, HTTPStatus: http.StatusTooManyRequests}); p.Error != want {
		t.Errorf("the 65th session: error %+v, want %+v", p.Error, want)
	}
	if code := closedWith(t, ws); code != websocket.CloseNormalClosure {
		t.Errorf("close code %d, want %d", code, websocket.CloseNormalClosure)
	}
	_ = ws.Close()
	if n := len(guestRDP.Conns()); n != 64 {
		t.Errorf("the guest saw %d connections, want 64", n)
	}

	// The 64 still work; once one ends, a new one opens.
	echoes(t, open[0], []byte("still open"))
	_ = open[63].Close()
	open = open[:63]
	deadline := time.Now().Add(5 * time.Second)
	for {
		ws, p := trySession(t, ts, cert, "olga", "vm-local")
		if p.Error == (rdp.Error{}) {
			open = append(open, ws)
			break
		}
		_ = ws.Close()
		if time.Now().After(deadline) {
			t.Fatalf("no session opens after one ended: %+v", p.Error)
		}
		time.Sleep(20 * time.Millisecond)
	}
	echoes(t, open[63], []byte("the new one"))
}

// memEvents keeps the Events the gateway records.
type memEvents struct {
	mu     sync.Mutex
	events []recordedEvent
}

type recordedEvent struct {
	vmi             string
	reason, message string
}

func (m *memEvents) Record(t guest.Target, reason, message string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.events = append(m.events, recordedEvent{t.String(), reason, message})
}

// wait returns the Events once there are n.
func (m *memEvents) wait(t *testing.T, n int) []recordedEvent {
	t.Helper()
	deadline := time.Now().Add(5 * time.Second)
	for {
		m.mu.Lock()
		got := append([]recordedEvent(nil), m.events...)
		m.mu.Unlock()
		if len(got) >= n || time.Now().After(deadline) {
			if len(got) != n {
				t.Fatalf("%d Events, want %d: %+v", len(got), n, got)
			}
			return got
		}
		time.Sleep(10 * time.Millisecond)
	}
}

func TestRDPSessionEvents(t *testing.T) {
	// The guest reads 10 bytes, answers with 25, and waits for the end.
	guestRDP := startGuest(t, fakerdp.Config{Session: func(c net.Conn) {
		if _, err := io.ReadFull(c, make([]byte, 10)); err != nil {
			return
		}
		_, _ = c.Write(bytes.Repeat([]byte("v"), 25))
		_, _ = io.Copy(io.Discard, c)
	}})
	events := &memEvents{}
	clk := clocktesting.NewFakeClock(time.Date(2026, 12, 3, 9, 0, 0, 0, time.UTC))
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port(), Events: events, Clock: clk}, time.Minute)

	ws := openSession(t, ts, cert, "olga", "vm-local")
	started := recordedEvent{"vms/vm-local", "RDPSessionStarted", `user "olga" opened a remote desktop session`}
	if got := events.wait(t, 1); got[0] != started {
		t.Errorf("at the start: %+v, want %+v", got[0], started)
	}
	if err := ws.WriteMessage(websocket.BinaryMessage, []byte("0123456789")); err != nil {
		t.Fatal(err)
	}
	readBytes(t, ws, 25)
	clk.Step(90*time.Second + 400*time.Millisecond)
	_ = ws.Close()

	ended := recordedEvent{"vms/vm-local", "RDPSessionEnded",
		`the remote desktop session of user "olga" ended after 1m30s (the browser disconnected): 10 bytes to the VM, 25 bytes from the VM`}
	if got := events.wait(t, 2); got[1] != ended {
		t.Errorf("at the end: %+v, want %+v", got[1], ended)
	}
}

// resetConnection ends a fake guest's session with a TCP reset, without a
// TLS goodbye.
func resetConnection(c net.Conn) {
	tcp := c.(*tls.Conn).NetConn().(*net.TCPConn)
	_ = tcp.SetLinger(0)
	_ = tcp.Close()
}

func TestRDPSessionEndEvents(t *testing.T) {
	cases := []struct {
		name string
		// end ends the session from the browser's side, or the bridge's.
		end   func(ws *websocket.Conn, h *rdp.Handler)
		guest func(c net.Conn)
		why   string
		// code closes the websocket: the console says why from it.
		code int
	}{
		{name: "the VM closes the connection", guest: func(c net.Conn) {}, why: "the VM closed the connection", code: 1000},
		// Windows, when the user disconnects.
		{name: "the VM resets the connection", guest: resetConnection, why: "the VM closed the connection", code: 1000},
		{name: "the VM sends something that is not TLS", guest: func(c net.Conn) {
			_, _ = c.(*tls.Conn).NetConn().Write([]byte("not a TLS record"))
			_, _ = io.Copy(io.Discard, c)
		}, why: "the connection to the VM failed", code: 1011},
		{name: "the guest bridge stops", end: func(_ *websocket.Conn, h *rdp.Handler) { h.Close() }, why: "the guest bridge stopped", code: 1001},
		{name: "the browser sends text", end: func(ws *websocket.Conn, _ *rdp.Handler) {
			_ = ws.WriteMessage(websocket.TextMessage, []byte("text"))
		}, why: "the browser sent something that is not RDP", code: 1003},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			guestRDP := startGuest(t, fakerdp.Config{Session: tc.guest})
			events := &memEvents{}
			h := &rdp.Handler{Port: guestRDP.Port(), Events: events}
			ts, cert := rdpBridge(t, h, time.Minute)
			ws := openSession(t, ts, cert, "olga", "vm-local")
			defer func() { _ = ws.Close() }()
			if tc.end != nil {
				tc.end(ws, h)
			}
			if code := closedWith(t, ws); code != tc.code {
				t.Errorf("close code %d, want %d", code, tc.code)
			}
			got := events.wait(t, 2)[1]
			want := `the remote desktop session of user "olga" ended after 0s (` + tc.why + `): 0 bytes to the VM, 0 bytes from the VM`
			if got.reason != "RDPSessionEnded" || got.message != want {
				t.Errorf("%s: %q, want %q", got.reason, got.message, want)
			}
		})
	}
}

// The reset may reach the gateway while it writes to the guest.
func TestRDPGuestResetsWhileTheBrowserSends(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{Session: func(c net.Conn) {
		_, _ = io.ReadFull(c, make([]byte, 64<<10))
		resetConnection(c)
	}})
	events := &memEvents{}
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port(), Events: events}, time.Minute)
	for i := range 20 {
		ws := openSession(t, ts, cert, "olga", "vm-local")
		sent := make(chan struct{})
		go func() {
			defer close(sent)
			for ws.WriteMessage(websocket.BinaryMessage, make([]byte, 32<<10)) == nil {
			}
		}()
		got := events.wait(t, 2*i+2)[2*i+1]
		if !strings.Contains(got.message, "(the VM closed the connection)") {
			t.Errorf("session %d: %q", i, got.message)
		}
		_ = ws.Close()
		<-sent
	}
}

func TestRDPRefusalsRecordNoEvents(t *testing.T) {
	guestRDP := startGuest(t, fakerdp.Config{Behaviour: fakerdp.Refuse})
	events := &memEvents{}
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port(), Events: events, MaxSessions: 1}, time.Minute)
	for _, vm := range []string{"vm-local", "vm-noaddr"} {
		ws, p := trySession(t, ts, cert, "olga", vm)
		_ = ws.Close()
		if p.Error == (rdp.Error{}) {
			t.Fatalf("%s: a session opened", vm)
		}
	}
	time.Sleep(100 * time.Millisecond)
	if got := events.wait(t, 0); len(got) != 0 {
		t.Errorf("Events for connections that never opened: %+v", got)
	}
}

func TestRDPLogsNoSessionContent(t *testing.T) {
	logs := captureLogs(t)
	typed := []byte("keystrokes: hunter2")
	shown := []byte("pixels of a secret document")
	guestRDP := startGuest(t, fakerdp.Config{Session: func(c net.Conn) {
		if _, err := io.ReadFull(c, make([]byte, len(typed))); err != nil {
			return
		}
		_, _ = c.Write(shown)
		_, _ = io.Copy(io.Discard, c)
	}})
	events := &memEvents{}
	ts, cert := rdpBridge(t, &rdp.Handler{Port: guestRDP.Port(), Events: events}, time.Minute)

	ws := openSession(t, ts, cert, "olga", "vm-local") // with a ProxyAuth of "not-a-credential"
	if err := ws.WriteMessage(websocket.BinaryMessage, typed); err != nil {
		t.Fatal(err)
	}
	if got := readBytes(t, ws, len(shown)); !bytes.Equal(got, shown) {
		t.Fatalf("got %q", got)
	}
	_ = ws.Close()
	recorded := events.wait(t, 2)

	out := logs()
	sum := sha256.Sum256(guestRDP.Chain[0])
	for _, want := range []string{`"An RDP session started"`, `certificateSHA256="` + hex.EncodeToString(sum[:]) + `"`, `"An RDP session ended"`} {
		if !strings.Contains(out, want) {
			t.Errorf("the log has no %s", want)
		}
	}
	trail := out
	for _, e := range recorded {
		trail += e.message + "\n"
	}
	for _, secret := range [][]byte{typed, shown, []byte("not-a-credential")} {
		for _, form := range []string{string(secret), hex.EncodeToString(secret), base64.StdEncoding.EncodeToString(secret)} {
			if strings.Contains(trail, form) {
				t.Errorf("the log or an Event has %q", form)
			}
		}
	}
}
