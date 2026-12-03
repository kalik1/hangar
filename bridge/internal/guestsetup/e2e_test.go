package guestsetup

import (
	"context"
	"encoding/json"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"strings"
	"sync"
	"testing"

	"k8s.io/apimachinery/pkg/types"
	"k8s.io/apiserver/pkg/authentication/user"

	"github.com/kalik1/hangar/bridge/internal/agent"
	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/fakeagent"
	"github.com/kalik1/hangar/bridge/internal/fakelibvirt"
	"github.com/kalik1/hangar/bridge/internal/guest"
	"github.com/kalik1/hangar/bridge/internal/launcher"
)

const e2ePod = types.UID("6a1f0c3e-2b4d-4e8f-9a1b-0c2d3e4f5a6b")

// windows stands for a Windows guest: it checks that each program is one of
// the bridge's PowerShell scripts, without parameters, and does what that
// script does to a few registry values, a service and firewall rules.
// scripts_test.go runs the scripts themselves.
type windows struct {
	mu      sync.Mutex
	f       facts
	scripts []string
	// during, when set, runs during the next change.
	during func()
	// failing is what the next change fails with, after it set the first
	// thing.
	failing string
}

// professional is Windows as it is installed: Remote Desktop off.
func professional() *windows {
	return &windows{f: facts{Server: 1, Deny: 1, DenyPolicy: absent, NLA: 0, NLAPolicy: absent, Start: 3, Running: 0, Rules: 3,
		Interval: absent, IntervalAtStart: notChanged, DenyBefore: notChanged, NLABefore: notChanged, StartBefore: notChanged, IntervalBefore: notChanged}}
}

func (g *windows) exec(path string, args []string) ([]byte, []byte, int) {
	if path != "powershell.exe" || len(args) != 4 || args[2] != "-EncodedCommand" {
		return nil, []byte(fmt.Sprintf("not the bridge's PowerShell: %s %q", path, args)), 1
	}
	text, err := agent.DecodePowerShell(args[3])
	if err != nil {
		return nil, []byte(err.Error()), 1
	}
	params, body, _ := strings.Cut(text, "\n")
	if !strings.Contains(params, "'e30='") { // {}
		return nil, []byte("a script with parameters: " + params), 1
	}
	g.mu.Lock()
	defer g.mu.Unlock()
	f := &g.f
	if body != readScript && g.during != nil {
		g.during()
	}
	switch body {
	case readScript:
		g.scripts = append(g.scripts, "read")
	case applyRemoteDesktopScript:
		g.scripts = append(g.scripts, "apply remote-desktop")
		if f.NLA != 1 {
			f.NLABefore, f.NLA = f.NLA, 1
		}
		if g.failing != "" {
			return nil, []byte(g.failing), 1
		}
		if f.Start == 4 {
			f.StartBefore, f.Start = 4, 3
		}
		f.Running = 1
		f.RulesBefore, f.RulesOn = f.Rules-f.RulesOn, f.Rules
		if f.Deny != 0 {
			f.DenyBefore, f.Deny = f.Deny, 0
		}
	case undoRemoteDesktopScript:
		g.scripts = append(g.scripts, "undo remote-desktop")
		restore(&f.Deny, &f.DenyBefore)
		f.RulesOn, f.RulesBefore = f.RulesOn-f.RulesBefore, 0
		restore(&f.Start, &f.StartBefore)
		restore(&f.NLA, &f.NLABefore)
	case applyFrameRateScript:
		g.scripts = append(g.scripts, "apply frame-rate")
		if f.IntervalAtStart == notChanged {
			f.IntervalAtStart = f.Interval
		}
		if f.Interval != 15 {
			f.IntervalBefore, f.Interval = f.Interval, 15
		}
	case undoFrameRateScript:
		g.scripts = append(g.scripts, "undo frame-rate")
		if f.IntervalAtStart == notChanged {
			f.IntervalAtStart = f.Interval
		}
		if f.IntervalBefore == notChanged {
			f.IntervalBefore = absent
		}
		restore(&f.Interval, &f.IntervalBefore)
	default:
		return nil, []byte("not one of the bridge's scripts"), 1
	}
	out, _ := json.Marshal(f)
	return append([]byte("\xef\xbb\xbf"), out...), nil, 0
}

func restore(v, before *int) {
	if *before != notChanged {
		*v, *before = *before, notChanged
	}
}

// restart starts Windows again.
func (g *windows) restart() { g.f.IntervalAtStart = notChanged }

func (g *windows) ran() []string {
	g.mu.Lock()
	defer g.mu.Unlock()
	out := g.scripts
	g.scripts = nil
	return out
}

type memRecorder struct {
	mu     sync.Mutex
	events []string
}

func (m *memRecorder) Record(t guest.Target, reason, message string) {
	m.mu.Lock()
	defer m.mu.Unlock()
	m.events = append(m.events, reason+" "+t.String()+": "+message)
}

func (m *memRecorder) take() []string {
	m.mu.Lock()
	defer m.mu.Unlock()
	out := m.events
	m.events = nil
	return out
}

type e2e struct {
	t     *testing.T
	h     *Handler
	rec   *memRecorder
	agent *fakeagent.Agent
}

// newE2E serves a fake agent from a fake virtqemud in a launcher's runtime
// directory, and a Handler that reaches it as the bridge does.
func newE2E(t *testing.T, a *fakeagent.Agent) *e2e {
	t.Helper()
	pods := t.TempDir()
	dir, err := fakelibvirt.MkRuntimeDir(pods, string(e2ePod), launcher.RuntimeDir)
	if err != nil {
		t.Fatal(err)
	}
	s := &fakelibvirt.Server{Domains: []string{"vms_vm"}, Agent: a.Func()}
	if err := s.Listen(dir, launcher.SocketName); err != nil {
		t.Fatal(err)
	}
	t.Cleanup(s.Close)
	pool := agent.NewPool(agent.PoolConfig{Dial: (&launcher.Dialer{PodsDir: pods}).Dial})
	t.Cleanup(pool.Close)
	rec := &memRecorder{}
	return &e2e{t: t, agent: a, rec: rec, h: &Handler{VMs: pool, Events: rec}}
}

func onWindows(t *testing.T, g *windows) *e2e {
	return newE2E(t, &fakeagent.Agent{Windows: true, Exec: g.exec})
}

var methodVerbs = map[string]string{http.MethodGet: "get", http.MethodPut: "update", http.MethodDelete: "delete"}

// do calls the subresource as the dispatcher does, with the verb of the
// method.
func (e *e2e) do(method, query string) *httptest.ResponseRecorder {
	e.t.Helper()
	return e.doCtx(e.t.Context(), method, query)
}

func (e *e2e) doCtx(ctx context.Context, method, query string) *httptest.ResponseRecorder {
	e.t.Helper()
	r := httptest.NewRequestWithContext(ctx, method, "/apis/subresources.hangar.magesgate.com/v1alpha1/namespaces/vms/virtualmachineinstances/vm/guestsetup"+query, nil)
	w := httptest.NewRecorder()
	e.h.ServeGuest(w, r, guest.Call{
		Target:      guest.Target{Namespace: "vms", Name: "vm", UID: "vmi-uid", Phase: "Running", Node: "node-a", Pods: []types.UID{e2ePod}},
		Subresource: "guestsetup",
		Verb:        methodVerbs[method],
		User:        &user.DefaultInfo{Name: "alice"},
	})
	return w
}

// setup is the GuestSetup a call answers.
func (e *e2e) setup(method, query string) v1alpha1.GuestSetup {
	e.t.Helper()
	w := e.do(method, query)
	if w.Code != http.StatusOK {
		e.t.Fatalf("%s %s: %d %s", method, query, w.Code, w.Body.String())
	}
	var s v1alpha1.GuestSetup
	if err := json.Unmarshal(w.Body.Bytes(), &s); err != nil {
		e.t.Fatalf("%v: %s", err, w.Body.String())
	}
	if s.Kind != "GuestSetup" || s.APIVersion != "subresources.hangar.magesgate.com/v1alpha1" {
		e.t.Errorf("TypeMeta %+v", s.TypeMeta)
	}
	return s
}

// failure checks an error answer's code and cause, and returns its message.
func (e *e2e) failure(w *httptest.ResponseRecorder, code int, cause string) string {
	e.t.Helper()
	var st struct {
		Message string `json:"message"`
		Details struct {
			Kind   string `json:"kind"`
			Causes []struct {
				Reason string `json:"reason"`
			} `json:"causes"`
		} `json:"details"`
	}
	if err := json.Unmarshal(w.Body.Bytes(), &st); err != nil {
		e.t.Fatalf("%v: %s", err, w.Body.String())
	}
	if w.Code != code || len(st.Details.Causes) == 0 || st.Details.Causes[0].Reason != cause ||
		st.Details.Kind != "virtualmachineinstances/guestsetup" {
		e.t.Fatalf("%d, want %d %s: %s", w.Code, code, cause, w.Body.String())
	}
	return st.Message
}

// actionIn is the answer's action of that name.
func actionIn(t *testing.T, s v1alpha1.GuestSetup, name string) v1alpha1.GuestSetupAction {
	t.Helper()
	for _, a := range s.Actions {
		if a.Name == name {
			return a
		}
	}
	t.Fatalf("no %s in %+v", name, s)
	return v1alpha1.GuestSetupAction{}
}

func same(t *testing.T, what string, got, want any) {
	t.Helper()
	if !reflect.DeepEqual(got, want) {
		t.Errorf("%s:\n got %+v\nwant %+v", what, got, want)
	}
}

func TestReadsWhatEachActionWouldChange(t *testing.T) {
	g := professional()
	e := onWindows(t, g)
	s := e.setup(http.MethodGet, "")
	same(t, "the actions", s.Actions, []v1alpha1.GuestSetupAction{
		{Name: "remote-desktop", State: "off", Settings: []v1alpha1.GuestSetupSetting{
			{Name: "connections", Value: "refused", Apply: "allowed"},
			{Name: "nla", Value: "off", Apply: "on"},
			{Name: "service", Value: "stopped", Apply: "running"},
			{Name: "firewall", Value: "off", Apply: "on"},
		}},
		{Name: "frame-rate", State: "off", Settings: []v1alpha1.GuestSetupSetting{
			{Name: "frame-interval", Value: "default", Apply: "15"},
		}},
	})
	same(t, "what ran in the guest", g.ran(), []string{"read"})
	if ev := e.rec.take(); len(ev) != 0 {
		t.Errorf("a read left Events: %v", ev)
	}
}

func TestTurnsOnRemoteDesktopAndUndoesIt(t *testing.T) {
	g := professional()
	e := onWindows(t, g)
	rd := actionIn(t, e.setup(http.MethodPut, "?action=remote-desktop"), "remote-desktop")
	same(t, "after applying", rd, v1alpha1.GuestSetupAction{Name: "remote-desktop", State: "on", Settings: []v1alpha1.GuestSetupSetting{
		{Name: "connections", Value: "allowed", Undo: "refused"},
		{Name: "nla", Value: "on", Undo: "off"},
		{Name: "service", Value: "running"},
		{Name: "firewall", Value: "on", Undo: "off"},
	}})
	same(t, "what ran in the guest", g.ran(), []string{"read", "apply remote-desktop"})
	same(t, "the Event", e.rec.take(), []string{`GuestSetupApplied vms/vm: user "alice" turned on Remote Desktop in the guest: ` +
		`connections refused -> allowed, Network Level Authentication off -> on, service stopped -> running, firewall rules off -> on`})

	// Again: nothing to change, no change and no Event.
	e.setup(http.MethodPut, "?action=remote-desktop")
	same(t, "what ran in the guest", g.ran(), []string{"read"})
	same(t, "the Events", len(e.rec.take()), 0)

	rd = actionIn(t, e.setup(http.MethodDelete, "?action=remote-desktop"), "remote-desktop")
	same(t, "after undoing", rd, v1alpha1.GuestSetupAction{Name: "remote-desktop", State: "off", Settings: []v1alpha1.GuestSetupSetting{
		{Name: "connections", Value: "refused", Apply: "allowed"},
		{Name: "nla", Value: "off", Apply: "on"},
		{Name: "service", Value: "running"},
		{Name: "firewall", Value: "off", Apply: "on"},
	}})
	same(t, "the Event", e.rec.take(), []string{`GuestSetupUndone vms/vm: user "alice" undid turning on Remote Desktop in the guest: ` +
		`connections allowed -> refused, Network Level Authentication on -> off, firewall rules on -> off`})

	// Nothing of Hangar's is left to undo.
	g.ran()
	e.setup(http.MethodDelete, "?action=remote-desktop")
	same(t, "what ran in the guest", g.ran(), []string{"read"})
	same(t, "the Events", len(e.rec.take()), 0)
}

func TestFrameRateWaitsForARestart(t *testing.T) {
	g := professional()
	e := onWindows(t, g)
	fr := actionIn(t, e.setup(http.MethodPut, "?action=frame-rate"), "frame-rate")
	same(t, "after applying", fr, v1alpha1.GuestSetupAction{Name: "frame-rate", State: "on", RestartNeeded: true, Settings: []v1alpha1.GuestSetupSetting{
		{Name: "frame-interval", Value: "15", Undo: "default"},
	}})
	same(t, "the Event", e.rec.take(), []string{`GuestSetupApplied vms/vm: user "alice" turned on 60 frames per second for remote sessions in the guest: ` +
		`DWMFRAMEINTERVAL default -> 15 (applies when Windows restarts)`})

	// Undone before any restart: Windows never had it, so nothing waits.
	fr = actionIn(t, e.setup(http.MethodDelete, "?action=frame-rate"), "frame-rate")
	same(t, "after undoing", fr, v1alpha1.GuestSetupAction{Name: "frame-rate", State: "off", Settings: []v1alpha1.GuestSetupSetting{
		{Name: "frame-interval", Value: "default", Apply: "15"},
	}})
	same(t, "the Event", e.rec.take(), []string{`GuestSetupUndone vms/vm: user "alice" undid turning on 60 frames per second for remote sessions in the guest: ` +
		`DWMFRAMEINTERVAL 15 -> default`})

	e.setup(http.MethodPut, "?action=frame-rate")
	g.restart()
	fr = actionIn(t, e.setup(http.MethodGet, ""), "frame-rate")
	if fr.State != "on" || fr.RestartNeeded {
		t.Errorf("after a restart: %+v", fr)
	}
	fr = actionIn(t, e.setup(http.MethodDelete, "?action=frame-rate"), "frame-rate")
	if fr.State != "off" || !fr.RestartNeeded {
		t.Errorf("undone after a restart: %+v", fr)
	}
}

func TestUndoPutsThePreviousValueBack(t *testing.T) {
	g := professional()
	g.f.Interval = 33
	e := onWindows(t, g)
	fr := actionIn(t, e.setup(http.MethodPut, "?action=frame-rate"), "frame-rate")
	same(t, "undo", fr.Settings[0].Undo, "33")
	fr = actionIn(t, e.setup(http.MethodDelete, "?action=frame-rate"), "frame-rate")
	same(t, "after undoing", fr.Settings[0], v1alpha1.GuestSetupSetting{Name: "frame-interval", Value: "33", Apply: "15"})
}

// What people set themselves: a frame interval of 15 may go (Windows'
// default comes back), Remote Desktop turned on in Windows is not Hangar's
// to turn off.
func TestWhatHangarDidNotSet(t *testing.T) {
	g := professional()
	g.f.Deny, g.f.NLA, g.f.Running, g.f.RulesOn, g.f.Interval = 0, 1, 1, 3, 15
	e := onWindows(t, g)
	s := e.setup(http.MethodGet, "")
	same(t, "remote-desktop", actionIn(t, s, "remote-desktop"), v1alpha1.GuestSetupAction{Name: "remote-desktop", State: "on", Settings: []v1alpha1.GuestSetupSetting{
		{Name: "connections", Value: "allowed"}, {Name: "nla", Value: "on"}, {Name: "service", Value: "running"}, {Name: "firewall", Value: "on"},
	}})
	same(t, "frame-rate", actionIn(t, s, "frame-rate").Settings[0], v1alpha1.GuestSetupSetting{Name: "frame-interval", Value: "15", Undo: "default"})
	fr := actionIn(t, e.setup(http.MethodDelete, "?action=frame-rate"), "frame-rate")
	same(t, "after undoing", fr.Settings[0].Value, "default")
}

func TestStatesOfRemoteDesktop(t *testing.T) {
	for _, tc := range []struct {
		name  string
		set   func(f *facts)
		state string
		// values are the settings' values; apply those applying changes.
		values, apply string
	}{
		{"on, but the firewall keeps it out", func(f *facts) { f.Deny, f.NLA, f.Running, f.RulesOn = 0, 1, 1, 1 },
			"partly", "allowed on running partly", "firewall"},
		{"on without Network Level Authentication", func(f *facts) { f.Deny, f.NLA, f.Running, f.RulesOn = 0, 0, 1, 3 },
			"partly", "allowed off running on", "nla"},
		{"a disabled service", func(f *facts) { f.Deny, f.NLA, f.Start, f.RulesOn = 0, 1, 4, 3 },
			"partly", "allowed on disabled on", "service"},
		{"values Windows never wrote", func(f *facts) { f.Deny, f.NLA = absent, absent },
			"off", "refused off stopped off", "connections nla service firewall"},
		{"no firewall rules to turn on", func(f *facts) { f.Deny, f.NLA, f.Running, f.Rules = 0, 1, 1, 0 },
			"on", "allowed on running none", ""},
		{"a policy turns it on, another sets NLA", func(f *facts) { f.DenyPolicy, f.NLAPolicy, f.Running, f.RulesOn = 0, 0, 1, 3 },
			"on", "allowed off running on", ""},
	} {
		t.Run(tc.name, func(t *testing.T) {
			g := professional()
			tc.set(&g.f)
			rd := actionIn(t, onWindows(t, g).setup(http.MethodGet, ""), "remote-desktop")
			var values, apply []string
			for _, s := range rd.Settings {
				values = append(values, s.Value)
				if s.Apply != "" {
					apply = append(apply, s.Name)
				}
			}
			same(t, "state", rd.State, tc.state)
			same(t, "values", strings.Join(values, " "), tc.values)
			same(t, "what applying changes", strings.Join(apply, " "), tc.apply)
		})
	}
}

func TestWhereItCannotWork(t *testing.T) {
	// Windows Home has no Remote Desktop server: both actions are for it.
	home := professional()
	home.f.Server = 0
	e := onWindows(t, home)
	for _, a := range e.setup(http.MethodGet, "").Actions {
		if a.State != "unavailable" || a.Reason != "edition" {
			t.Errorf("%+v", a)
		}
	}
	for _, name := range []string{"remote-desktop", "frame-rate"} {
		msg := e.failure(e.do(http.MethodPut, "?action="+name), http.StatusNotImplemented, v1alpha1.CauseNotSupported)
		if !strings.Contains(msg, "Windows Home has no Remote Desktop server") {
			t.Errorf("%s: %q", name, msg)
		}
	}

	// A policy wins over what Hangar would write.
	managed := professional()
	managed.f.DenyPolicy = 1
	e = onWindows(t, managed)
	rd := actionIn(t, e.setup(http.MethodGet, ""), "remote-desktop")
	if rd.State != "unavailable" || rd.Reason != "policy" {
		t.Errorf("%+v", rd)
	}
	msg := e.failure(e.do(http.MethodPut, "?action=remote-desktop"), http.StatusForbidden, v1alpha1.CauseDeniedByPolicy)
	if !strings.Contains(msg, "policy") {
		t.Errorf("%q", msg)
	}
	for _, g := range []*windows{home, managed} {
		if ran := g.ran(); slices.ContainsFunc(ran, func(s string) bool { return s != "read" }) {
			t.Errorf("something changed: %v", ran)
		}
	}

	// Not Windows.
	e = newE2E(t, &fakeagent.Agent{})
	e.failure(e.do(http.MethodGet, ""), http.StatusNotImplemented, v1alpha1.CauseNotSupported)

	// The guest's agent configuration disables guest-exec.
	e = newE2E(t, &fakeagent.Agent{Windows: true, Disabled: []string{"guest-exec"}})
	e.failure(e.do(http.MethodGet, ""), http.StatusForbidden, v1alpha1.CauseBlocked)
}

// A client names an action of the list, and nothing else.
func TestOnlyTheActionsNames(t *testing.T) {
	g := professional()
	e := onWindows(t, g)
	for _, tc := range []struct{ method, query string }{
		{http.MethodPut, ""},
		{http.MethodPut, "?action="},
		{http.MethodPut, "?action=disable-defender"},
		{http.MethodPut, "?action=remote-desktop&action=frame-rate"},
		{http.MethodPut, "?action=remote-desktop&value=5"},
		{http.MethodPut, "?action=remote-desktop%3B+calc.exe"},
		{http.MethodDelete, "?action=everything"},
		{http.MethodGet, "?action=remote-desktop"},
	} {
		e.failure(e.do(tc.method, tc.query), http.StatusBadRequest, v1alpha1.CauseInvalid)
	}
	same(t, "what ran in the guest", len(g.ran()), 0)
	same(t, "the Events", len(e.rec.take()), 0)
}

// A change that began goes on when the caller goes away, and its Event says
// how it ended.
func TestTheCallerGoesAway(t *testing.T) {
	g := professional()
	ctx, cancel := context.WithCancel(t.Context())
	g.during = cancel
	e := onWindows(t, g)
	e.doCtx(ctx, http.MethodPut, "?action=remote-desktop")
	if ev := e.rec.take(); len(ev) != 1 || !strings.HasPrefix(ev[0], "GuestSetupApplied ") {
		t.Errorf("Events %q", ev)
	}
}

// A change that fails part way is told, and leaves an Event: something may
// have changed in the guest.
func TestAChangeThatFails(t *testing.T) {
	g := professional()
	g.failing = "Service 'Remote Desktop Services (TermService)' cannot be started."
	e := onWindows(t, g)
	msg := e.failure(e.do(http.MethodPut, "?action=remote-desktop"), http.StatusInternalServerError, v1alpha1.CauseFailed)
	if !strings.Contains(msg, "cannot be started") {
		t.Errorf("%q", msg)
	}
	ev := e.rec.take()
	if len(ev) != 1 || !strings.HasPrefix(ev[0], `GuestSetupFailed vms/vm: user "alice" tried to turn on Remote Desktop in the guest; it did not end well and may have changed something: `) ||
		!strings.Contains(ev[0], "cannot be started") {
		t.Errorf("Events %q", ev)
	}
	// What it had changed can be undone.
	rd := actionIn(t, e.setup(http.MethodGet, ""), "remote-desktop")
	same(t, "nla", rd.Settings[1], v1alpha1.GuestSetupSetting{Name: "nla", Value: "on", Undo: "off"})
}
