package server

import (
	"bytes"
	"crypto/tls"
	"encoding/json"
	"errors"
	"io"
	"net"
	"net/http"
	"slices"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/apimachinery/pkg/types"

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
