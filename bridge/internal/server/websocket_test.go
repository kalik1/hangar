package server

import (
	"context"
	"crypto/tls"
	"crypto/x509"
	"encoding/json"
	"fmt"
	"io"
	"net/http"
	"slices"
	"strings"
	"sync/atomic"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	authorizationv1 "k8s.io/api/authorization/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/guest"
)

// echoSocket is a test-only websocket subresource, an echo: these tests
// serve v1alpha1.Subresources plus this one, to test the websocket path
// apart from the approved API's rdp (rdp_test.go).
var echoSocket = v1alpha1.Subresource{Name: "echosocket", Kind: "EchoSocket", Verbs: []string{"get"}, Websocket: true}

// socketEcho serves echoSocket: it upgrades, says hello, and echoes each
// message until the client closes or the call's context ends. When the
// context ends it closes the websocket with the reason, as a session tied
// to its call would.
type socketEcho struct {
	calls atomic.Int32
}

func (s *socketEcho) ServeGuest(w http.ResponseWriter, r *http.Request, c guest.Call) {
	s.calls.Add(1)
	ws, err := guest.UpgradeWebsocket(w, r, "echo.test.hangar")
	if err != nil {
		return
	}
	defer func() { _ = ws.Close() }()
	ctx := r.Context()
	done := make(chan struct{})
	defer close(done)
	go func() {
		select {
		case <-ctx.Done():
			msg := websocket.FormatCloseMessage(websocket.CloseGoingAway, "the call's context ended: "+context.Cause(ctx).Error())
			_ = ws.WriteControl(websocket.CloseMessage, msg, time.Now().Add(time.Second))
			_ = ws.Close()
		case <-done:
		}
	}()
	_, deadline := ctx.Deadline()
	hello := fmt.Sprintf("hello %s, %s on %s, deadline %v", c.User.GetName(), c.Target, c.Target.Node, deadline)
	if ws.WriteMessage(websocket.TextMessage, []byte(hello)) != nil {
		return
	}
	for {
		kind, msg, err := ws.ReadMessage()
		if err != nil {
			return
		}
		if ws.WriteMessage(kind, append([]byte("echo: "), msg...)) != nil {
			return
		}
	}
}

// blockUntilDone is a plain subresource's handler that never answers: the
// call ends when its context does.
func blockUntilDone(_ http.ResponseWriter, r *http.Request, _ guest.Call) {
	<-r.Context().Done()
}

// withEchoSocket serves echoSocket with h, and guestinfo with a handler
// that never answers, under a request timeout of timeout.
func withEchoSocket(h guest.Handler, timeout time.Duration) func(*Config) {
	return func(c *Config) {
		c.RequestTimeout = timeout
		c.Dispatcher.API = slices.Concat(v1alpha1.Subresources, v1alpha1.API{echoSocket})
		c.Dispatcher.Handlers = map[string]guest.Handler{
			echoSocket.Name: h,
			"guestinfo":     guest.HandlerFunc(blockUntilDone),
			"guestfiles":    guest.HandlerFunc(echoHandler),
		}
	}
}

// dialSocket opens a websocket to path as the API server's front proxy
// would, with the caller in header.
func (ts *testServer) dialSocket(t *testing.T, cert []tls.Certificate, path string, header http.Header, protocols ...string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	pool := x509.NewCertPool()
	pool.AppendCertsFromPEM(ts.servingCA)
	d := websocket.Dialer{
		TLSClientConfig:  &tls.Config{RootCAs: pool, ServerName: serviceName, Certificates: cert, MinVersion: tls.VersionTLS12},
		HandshakeTimeout: 10 * time.Second,
		Subprotocols:     protocols,
	}
	return d.Dial("wss"+strings.TrimPrefix(ts.url, "https")+path, header)
}

func header(h map[string][]string) http.Header { return http.Header(h) }

// roundTrip sends msg and reads the echo.
func roundTrip(t *testing.T, ws *websocket.Conn, msg string) {
	t.Helper()
	_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	if err := ws.WriteMessage(websocket.BinaryMessage, []byte(msg)); err != nil {
		t.Fatalf("sending %q: %v", msg, err)
	}
	kind, got, err := ws.ReadMessage()
	if err != nil {
		t.Fatalf("reading the echo of %q: %v", msg, err)
	}
	if kind != websocket.BinaryMessage || string(got) != "echo: "+msg {
		t.Fatalf("echo of %q: %d %q", msg, kind, got)
	}
}

func TestWebsocketOutlivesTheRequestTimeout(t *testing.T) {
	fp, fpCA := newFrontProxy(t)
	const timeout = time.Second
	ts := startServer(t, fp, fpCA, withEchoSocket(&socketEcho{}, timeout))
	proxyCert := []tls.Certificate{fpCA.clientCert(t, "front-proxy-client")}

	ws, resp, err := ts.dialSocket(t, proxyCert, basePath+"vm-local/echosocket", header(asUser("root")), "other", "echo.test.hangar")
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	if ws.Subprotocol() != "echo.test.hangar" {
		t.Errorf("subprotocol %q, want the one the subresource speaks", ws.Subprotocol())
	}
	_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	_, hello, err := ws.ReadMessage()
	if err != nil {
		t.Fatal(err)
	}
	if string(hello) != "hello root, vms/vm-local on node-a, deadline false" {
		t.Errorf("hello %q", hello)
	}

	// Data both ways, for four times the request timeout.
	start := time.Now()
	for i := 0; time.Since(start) < 4*timeout; i++ {
		roundTrip(t, ws, fmt.Sprintf("message %d at %v", i, time.Since(start).Round(time.Millisecond)))
		time.Sleep(timeout / 4)
	}
	roundTrip(t, ws, "the last one")
}

func TestPlainSubresourcesKeepTheRequestTimeout(t *testing.T) {
	fp, fpCA := newFrontProxy(t)
	const timeout = time.Second
	ts := startServer(t, fp, fpCA, withEchoSocket(&socketEcho{}, timeout))
	c := ts.client(fpCA.clientCert(t, "front-proxy-client"))

	// A websocket handshake does not make a plain subresource long-running.
	for name, h := range map[string]map[string][]string{
		"a plain call":           asUser("root"),
		"with websocket headers": withWebsocketHandshake(asUser("root")),
	} {
		t.Run(name, func(t *testing.T) {
			start := time.Now()
			code, out, _ := ts.do(t, c, call{method: http.MethodGet, path: basePath + "vm-local/guestinfo", header: h})
			took := time.Since(start)
			if code != http.StatusGatewayTimeout {
				t.Fatalf("code %d, want 504: %s", code, out)
			}
			if took < timeout || took > 3*timeout {
				t.Errorf("ended after %v, want the request timeout %v", took, timeout)
			}
		})
	}
}

func withWebsocketHandshake(h map[string][]string) map[string][]string {
	h["Connection"] = []string{"Upgrade"}
	h["Upgrade"] = []string{"websocket"}
	h["Sec-Websocket-Version"] = []string{"13"}
	h["Sec-Websocket-Key"] = []string{"dGhlIHNhbXBsZSBub25jZQ=="}
	return h
}

func TestWebsocketRefusals(t *testing.T) {
	fp, fpCA := newFrontProxy(t)
	h := &socketEcho{}
	ts := startServer(t, fp, fpCA, withEchoSocket(h, time.Minute))
	proxyCert := []tls.Certificate{fpCA.clientCert(t, "front-proxy-client")}

	cases := []struct {
		name   string
		cert   []tls.Certificate
		path   string
		header map[string][]string
		want   int
	}{
		// The bridge's own SubjectAccessReview refuses before the upgrade,
		// as for guestinfo and guestfiles: alice may read guestinfo only.
		{"a caller without the permission", proxyCert, "vm-local/echosocket", asUser("alice"), http.StatusForbidden},
		{"not through the API server", nil, "vm-local/echosocket", asUser("root"), http.StatusUnauthorized},
		{"a missing VMI", proxyCert, "vm-missing/echosocket", asUser("root"), http.StatusNotFound},
		{"a subresource the bridge does not serve", proxyCert, "vm-local/vnc", asUser("root"), http.StatusNotFound},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			ws, resp, err := ts.dialSocket(t, tc.cert, basePath+tc.path, header(tc.header))
			if err == nil {
				_ = ws.Close()
				t.Fatal("the handshake succeeded")
			}
			if resp == nil {
				t.Fatalf("no answer: %v", err)
			}
			defer func() { _ = resp.Body.Close() }()
			body, _ := io.ReadAll(resp.Body)
			if resp.StatusCode != tc.want {
				t.Fatalf("code %d, want %d: %s", resp.StatusCode, tc.want, body)
			}
			var s metav1.Status
			if err := json.Unmarshal(body, &s); err != nil || s.Kind != "Status" || int(s.Code) != tc.want {
				t.Errorf("not a Status: %s", body)
			}
			if tc.want == http.StatusForbidden {
				// The review the bridge asked for: get on the subresource.
				ra := ts.sar.lastResource()
				want := authorizationv1.ResourceAttributes{Namespace: "vms", Verb: "get", Group: v1alpha1.GroupName,
					Version: v1alpha1.Version, Resource: v1alpha1.Resource, Subresource: echoSocket.Name, Name: "vm-local"}
				if ra == nil || *ra != want {
					t.Errorf("SubjectAccessReview %+v, want %+v", ra, want)
				}
			}
		})
	}

	// A websocket subresource takes websocket handshakes only.
	c := ts.client(proxyCert...)
	badVersion := withWebsocketHandshake(asUser("root"))
	badVersion["Sec-Websocket-Version"] = []string{"8"}
	for name, hdr := range map[string]map[string][]string{
		"a plain call":             asUser("root"),
		"a handshake of version 8": badVersion,
	} {
		t.Run(name, func(t *testing.T) {
			code, out, _ := ts.do(t, c, call{method: http.MethodGet, path: basePath + "vm-local/echosocket", header: hdr})
			var s metav1.Status
			if code != http.StatusBadRequest || json.Unmarshal(out, &s) != nil || s.Kind != "Status" || s.Code != http.StatusBadRequest {
				t.Fatalf("code %d, want a 400 Status: %s", code, out)
			}
		})
	}
	if n := h.calls.Load(); n != 1 {
		// Only the handshake of version 8 reaches the handler, which refuses
		// it in the upgrade.
		t.Errorf("the handler ran %d times, want once", n)
	}
}

func TestShutdownDoesNotWaitForWebsockets(t *testing.T) {
	fp, fpCA := newFrontProxy(t)
	ts := startServer(t, fp, fpCA, withEchoSocket(&socketEcho{}, time.Minute))
	ws, resp, err := ts.dialSocket(t, []tls.Certificate{fpCA.clientCert(t, "front-proxy-client")},
		basePath+"vm-local/echosocket", header(asUser("root")))
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	_ = ws.SetReadDeadline(time.Now().Add(5 * time.Second))
	if _, _, err := ws.ReadMessage(); err != nil {
		t.Fatal(err)
	}
	roundTrip(t, ws, "before the shutdown")

	ts.stop()
	select {
	case <-ts.stopped:
	case <-time.After(10 * time.Second):
		t.Fatal("the server waits for the open websocket to stop")
	}
}
