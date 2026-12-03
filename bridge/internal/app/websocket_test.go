package app_test

// Websocket subresources through a real kube-apiserver's aggregation layer
// (envtest, as TestBridgeBehindTheAPIServer). These bridges serve a
// test-only one, an echo, so the tests see the websocket path itself
// rather than the approved API's rdp (its RDP behaviour is tested in
// internal/server/rdp_test.go).

import (
	"context"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/gorilla/websocket"
	"k8s.io/client-go/rest"

	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/app"
	"github.com/kalik1/hangar/bridge/internal/guest"
	"github.com/kalik1/hangar/bridge/internal/peer"
)

// echoSocket is the test-only websocket subresource.
var echoSocket = v1alpha1.Subresource{Name: "echosocket", Kind: "EchoSocket", Verbs: []string{"get"}, Websocket: true}

// The API server's request timeout (its --request-timeout default), and how
// long the sessions are held: well past it.
const (
	requestTimeout = 60 * time.Second
	holdFor        = 75 * time.Second
)

func TestWebsocketBehindTheAPIServer(t *testing.T) {
	if os.Getenv("KUBEBUILDER_ASSETS") == "" && os.Getenv(downloadEnv) == "" {
		t.Skipf("neither KUBEBUILDER_ASSETS nor %s is set", downloadEnv)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 4*time.Minute)
	defer cancel()
	c := startCluster(t)
	c.install(ctx, t)

	bridgeCtx, stopBridges := context.WithCancel(ctx)
	stopped := c.runBridges(bridgeCtx, t, func(node string, o *app.Options) {
		o.API = slices.Concat(v1alpha1.Subresources, v1alpha1.API{echoSocket})
		o.Handlers = func(context.Context, app.Env) (map[string]guest.Handler, error) {
			return map[string]guest.Handler{
				echoSocket.Name:                socketEcho(node),
				v1alpha1.SubresourceGuestInfo:  guest.HandlerFunc(blockUntilDone),
				v1alpha1.SubresourceGuestFiles: guest.HandlerFunc(echoHandler(node)),
			}, nil
		}
	})
	defer func() {
		stopBridges()
		for range bridges {
			if err := <-stopped; err != nil && !errors.Is(err, context.Canceled) {
				t.Errorf("a bridge stopped with %v", err)
			}
		}
	}()
	c.waitAvailable(ctx, t)

	alice := c.user(t, "alice") // guestinfo get on vm-a and vm-b
	carol := c.user(t, "carol") // nothing
	dave := c.user(t, "dave")   // echosocket get on vm-a and vm-b
	c.grant(ctx, t, "socket-user", echoSocket.Name, []string{"get"}, []string{"vm-a", "vm-b"}, "dave")

	t.Run("callers without the permission are refused before the upgrade", func(t *testing.T) {
		for who, cfg := range map[string]*rest.Config{"no role": carol, "another subresource's role": alice} {
			ws, resp, err := dialVia(t, cfg, socketPath("vm-a"))
			if err == nil {
				_ = ws.Close()
				t.Fatalf("%s: the handshake succeeded", who)
			}
			if resp == nil || resp.StatusCode != http.StatusForbidden {
				t.Fatalf("%s: %v (%v), want 403", who, err, resp)
			}
		}
	})

	// Through the API server to node-a's bridge, which serves vm-a and
	// forwards vm-b to node-b's.
	for _, k := range []struct{ vm, hello string }{
		{"vm-a", "hello dave, vms/vm-a on node-a, forwarded false, deadline false"},
		{"vm-b", "hello dave, vms/vm-b on node-b, forwarded true, deadline false"},
	} {
		t.Run("a session for "+k.vm, func(t *testing.T) {
			ws := openSession(t, dave, k.vm, k.hello)
			defer func() { _ = ws.Close() }()
			roundTrip(t, ws, "one message")
		})
	}

	t.Run("past the API server's request timeout", func(t *testing.T) {
		if testing.Short() {
			t.Skipf("holds websockets for %v", holdFor)
		}
		for _, k := range []struct{ vm, hello string }{
			{"vm-a", "hello dave, vms/vm-a on node-a, forwarded false, deadline false"},
			{"vm-b", "hello dave, vms/vm-b on node-b, forwarded true, deadline false"},
		} {
			t.Run("a session for "+k.vm+" stays open with data both ways", func(t *testing.T) {
				t.Parallel()
				ws := openSession(t, dave, k.vm, k.hello)
				defer func() { _ = ws.Close() }()
				start := time.Now()
				for i := 0; time.Since(start) < holdFor; i++ {
					roundTrip(t, ws, fmt.Sprintf("message %d at %v", i, time.Since(start).Round(time.Second)))
					time.Sleep(5 * time.Second)
				}
				roundTrip(t, ws, "the last one")
			})
		}
		t.Run("a plain call still ends at the request timeout", func(t *testing.T) {
			t.Parallel()
			start := time.Now()
			code, out := do(t, c.admin, http.MethodGet, "/apis/"+v1alpha1.SchemeGroupVersion.String()+"/namespaces/vms/virtualmachineinstances/vm-a/guestinfo", nil)
			took := time.Since(start)
			if code != http.StatusGatewayTimeout {
				t.Fatalf("code %d, want 504: %s", code, out)
			}
			if took < requestTimeout-time.Second || took > requestTimeout+10*time.Second {
				t.Errorf("ended after %v, want the request timeout %v", took, requestTimeout)
			}
		})
	})
}

func socketPath(vm string) string {
	return fmt.Sprintf("/apis/%s/namespaces/%s/virtualmachineinstances/%s/%s", v1alpha1.SchemeGroupVersion, vmsNS, vm, echoSocket.Name)
}

// dialVia opens a websocket to path through the API server, as cfg's user.
func dialVia(t *testing.T, cfg *rest.Config, path string) (*websocket.Conn, *http.Response, error) {
	t.Helper()
	tlsCfg, err := rest.TLSConfigFor(cfg)
	if err != nil {
		t.Fatal(err)
	}
	d := websocket.Dialer{TLSClientConfig: tlsCfg, HandshakeTimeout: 10 * time.Second}
	ws, resp, err := d.Dial("wss"+strings.TrimPrefix(strings.TrimSuffix(cfg.Host, "/"), "https")+path, nil)
	if resp != nil && resp.Body != nil {
		_, _ = io.Copy(io.Discard, resp.Body)
		_ = resp.Body.Close()
	}
	return ws, resp, err
}

// openSession opens a session to vm's echosocket and checks its hello.
func openSession(t *testing.T, cfg *rest.Config, vm, hello string) *websocket.Conn {
	t.Helper()
	ws, resp, err := dialVia(t, cfg, socketPath(vm))
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
	_, got, err := ws.ReadMessage()
	if err != nil {
		_ = ws.Close()
		t.Fatal(err)
	}
	if string(got) != hello {
		t.Errorf("hello %q, want %q", got, hello)
	}
	return ws
}

// roundTrip sends msg and reads the echo.
func roundTrip(t *testing.T, ws *websocket.Conn, msg string) {
	t.Helper()
	_ = ws.SetReadDeadline(time.Now().Add(10 * time.Second))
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

// socketEcho serves echoSocket on node: it upgrades, says hello, and
// echoes each message until the client closes or the call's context ends.
// When the context ends it closes the websocket with the reason, as a
// session tied to its call would.
func socketEcho(node string) guest.HandlerFunc {
	return func(w http.ResponseWriter, r *http.Request, c guest.Call) {
		ws, err := guest.UpgradeWebsocket(w, r)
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
		hello := fmt.Sprintf("hello %s, %s on %s, forwarded %v, deadline %v",
			c.User.GetName(), c.Target, node, peer.IsForwarded(c.User), deadline)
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
}

// blockUntilDone is a plain subresource's handler that never answers: the
// call ends when its context does.
func blockUntilDone(_ http.ResponseWriter, r *http.Request, _ guest.Call) {
	<-r.Context().Done()
}
