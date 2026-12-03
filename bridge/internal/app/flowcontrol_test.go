package app_test

// The bundle's FlowSchema and priority level (distribution/guest-bridge/
// flowcontrol.yaml) in a real kube-apiserver (envtest): a remote desktop
// session holds its seat there, not in global-default.

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"os"
	"path/filepath"
	"regexp"
	"strconv"
	"testing"
	"time"

	flowcontrolv1 "k8s.io/api/flowcontrol/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	utilyaml "k8s.io/apimachinery/pkg/util/yaml"

	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/app"
	"github.com/kalik1/hangar/bridge/internal/guest"
	"github.com/kalik1/hangar/bridge/internal/rdp"
)

const remoteDesktopLevel = "hangar-remote-desktop"

func TestRemoteDesktopSessionsInTheirPriorityLevel(t *testing.T) {
	if os.Getenv("KUBEBUILDER_ASSETS") == "" && os.Getenv(downloadEnv) == "" {
		t.Skipf("neither KUBEBUILDER_ASSETS nor %s is set", downloadEnv)
	}
	ctx, cancel := context.WithTimeout(context.Background(), 3*time.Minute)
	defer cancel()
	c := startCluster(t)
	c.install(ctx, t)
	c.applyFlowControl(ctx, t)

	bridgeCtx, stopBridges := context.WithCancel(ctx)
	stopped := c.runBridges(bridgeCtx, t, func(node string, o *app.Options) {
		// The rdp subresource's path, with an echo instead of the gateway:
		// kube-apiserver classifies the call by its path.
		o.Handlers = func(context.Context, app.Env) (map[string]guest.Handler, error) {
			return map[string]guest.Handler{v1alpha1.SubresourceRDP: socketEcho(node)}, nil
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
	dave := c.user(t, "dave")
	c.grant(ctx, t, "rdp-user", v1alpha1.SubresourceRDP, []string{"get"}, []string{"vm-a"}, "dave")

	// The level's seats on this kube-apiserver: one bridge pod's sessions.
	seats := c.waitMetric(ctx, t, "apiserver_flowcontrol_nominal_limit_seats", `priority_level="`+remoteDesktopLevel+`"`,
		func(v float64) bool { return v > 0 })
	if seats < rdp.DefaultMaxSessions {
		t.Errorf("%v seats for %d sessions", seats, rdp.DefaultMaxSessions)
	}
	t.Logf("%s: %v seats", remoteDesktopLevel, seats)

	ws, resp, err := dialVia(t, dave, fmt.Sprintf("/apis/%s/namespaces/%s/virtualmachineinstances/vm-a/%s",
		v1alpha1.SchemeGroupVersion, vmsNS, v1alpha1.SubresourceRDP))
	if err != nil {
		t.Fatalf("handshake: %v (%v)", err, resp)
	}
	defer func() { _ = ws.Close() }()
	if _, _, err := ws.ReadMessage(); err != nil { // the hello
		t.Fatal(err)
	}
	executing := `flow_schema="` + remoteDesktopLevel + `",priority_level="` + remoteDesktopLevel + `"`
	c.waitMetric(ctx, t, "apiserver_flowcontrol_current_executing_seats", executing, func(v float64) bool { return v == 1 })
	_ = ws.Close()
	c.waitMetric(ctx, t, "apiserver_flowcontrol_current_executing_seats", executing, func(v float64) bool { return v == 0 })
}

// applyFlowControl creates the bundle's priority level and FlowSchema.
func (c *cluster) applyFlowControl(ctx context.Context, t *testing.T) {
	t.Helper()
	raw, err := os.ReadFile(filepath.Join(bundleDir, "flowcontrol.yaml"))
	if err != nil {
		t.Fatal(err)
	}
	r := utilyaml.NewYAMLReader(bufio.NewReader(bytes.NewReader(raw)))
	for {
		doc, err := r.Read()
		if errors.Is(err, io.EOF) {
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		js, err := utilyaml.ToJSON(doc)
		if err != nil {
			t.Fatal(err)
		}
		strict := func(into any) {
			d := json.NewDecoder(bytes.NewReader(js))
			d.DisallowUnknownFields()
			if err := d.Decode(into); err != nil {
				t.Fatal(err)
			}
		}
		var meta metav1.TypeMeta
		if err := json.Unmarshal(js, &meta); err != nil {
			t.Fatal(err)
		}
		switch meta.Kind {
		case "PriorityLevelConfiguration":
			var pl flowcontrolv1.PriorityLevelConfiguration
			strict(&pl)
			_, err = c.kube.FlowcontrolV1().PriorityLevelConfigurations().Create(ctx, &pl, metav1.CreateOptions{})
		case "FlowSchema":
			var fs flowcontrolv1.FlowSchema
			strict(&fs)
			_, err = c.kube.FlowcontrolV1().FlowSchemas().Create(ctx, &fs, metav1.CreateOptions{})
		default:
			t.Fatalf("flowcontrol.yaml has a %s", meta.Kind)
		}
		if err != nil {
			t.Fatal(err)
		}
	}
}

// waitMetric reads kube-apiserver's /metrics until the sample of name
// whose labels contain labels passes ok, for up to 30 s, and returns its
// value.
func (c *cluster) waitMetric(ctx context.Context, t *testing.T, name, labels string, ok func(float64) bool) float64 {
	t.Helper()
	ctx, cancel := context.WithTimeout(ctx, 30*time.Second)
	defer cancel()
	sample := regexp.MustCompile(`(?m)^` + name + `\{[^}]*` + regexp.QuoteMeta(labels) + `[^}]*\} (\S+)$`)
	var last string
	for {
		code, out := do(t, c.admin, http.MethodGet, "/metrics", nil)
		if code == http.StatusOK {
			if m := sample.FindSubmatch(out); m != nil {
				last = string(m[1])
				if v, err := strconv.ParseFloat(last, 64); err == nil && ok(v) {
					return v
				}
			}
		}
		select {
		case <-ctx.Done():
			t.Fatalf("%s{%s}: %q", name, labels, last)
		case <-time.After(200 * time.Millisecond):
		}
	}
}
