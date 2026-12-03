// Package guestsetup serves the guestsetup subresource: the two things
// Hangar sets up in a Windows guest for the remote desktop, through its
// guest agent (see v1alpha1's guestsetup.go for the calls and their
// answers).
//
// Each action is a PowerShell script of the bridge's own, run with
// guest-exec, without parameters: a client names an action of the list and
// sends nothing else. What a value was before Hangar changed it stays in
// the guest's registry (scripts.go), so an undo needs no state of the
// bridge's, whatever host the VM has moved to.
//
// Each change records one Event on the VMI, with the user and what changed.
package guestsetup

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/url"
	"slices"
	"strings"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	"k8s.io/utils/clock"

	"github.com/kalik1/hangar/bridge/internal/agent"
	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/guest"
)

// DefaultBudget bounds one call, under the API server's 60 s request
// timeout: a change reads the guest first, for readWait at most, and has
// the rest for itself.
const (
	DefaultBudget = 55 * time.Second
	readWait      = 20 * time.Second
)

// The reasons of the Events the bridge records on a VMI. Reads leave none.
const (
	ReasonApplied = "GuestSetupApplied"
	ReasonUndone  = "GuestSetupUndone"
	ReasonFailed  = "GuestSetupFailed"
)

// VMSource gives the agent of a VMI on this node: agent.Pool.
type VMSource interface {
	VM(ctx context.Context, t guest.Target) (*agent.VM, error)
}

// Handler serves guestsetup.
type Handler struct {
	VMs VMSource
	// Events records the changes; nil records none.
	Events guest.Recorder

	guests agent.Guests
}

var _ guest.Handler = (*Handler)(nil)

// ServeGuest implements guest.Handler.
func (h *Handler) ServeGuest(w http.ResponseWriter, r *http.Request, call guest.Call) {
	setup, err := h.serve(r, call)
	switch {
	case err == nil:
		setup.TypeMeta = metav1.TypeMeta{Kind: "GuestSetup", APIVersion: v1alpha1.SchemeGroupVersion.String()}
		guest.WriteObject(w, http.StatusOK, setup)
	case errors.Is(err, context.Canceled) && r.Context().Err() != nil:
		// The caller went away.
	default:
		guest.WriteError(w, agent.CallStatus(v1alpha1.SubresourceGuestSetup, err))
	}
}

func (h *Handler) serve(r *http.Request, call guest.Call) (*v1alpha1.GuestSetup, error) {
	a, err := actionOf(r.URL.Query(), call.Verb)
	if err != nil {
		return nil, err
	}
	ctx, cancel := context.WithTimeout(r.Context(), DefaultBudget)
	defer cancel()
	vm, err := h.VMs.VM(ctx, call.Target)
	if err != nil {
		return nil, err
	}
	st, err := h.guests.Get(ctx, vm, clock.RealClock{})
	if err != nil {
		return nil, err
	}
	if st.OSKnown && !st.Windows {
		return nil, failed(v1alpha1.CauseNotSupported, "Hangar sets up the remote desktop of Windows guests only")
	}
	if err := st.Gate(agent.ExecCommands...); err != nil {
		h.guests.Forget(vm)
		return nil, err
	}
	now, err := run(ctx, vm, read, readWait)
	if err != nil {
		return nil, err
	}
	if a == nil {
		return now.setup(), nil
	}
	return h.change(ctx, vm, call, a, now)
}

// actionOf checks the parameters: a change names one action, a read none,
// and there is nothing else to send.
func actionOf(q url.Values, verb string) (*action, error) {
	for name, values := range q {
		switch {
		case name == "timeout" || name == "pretty":
		case name != "action" || verb == "get":
			return nil, failed(v1alpha1.CauseInvalid, fmt.Sprintf("this call takes no parameter %q", name))
		case len(values) > 1:
			return nil, failed(v1alpha1.CauseInvalid, "one action at a time")
		}
	}
	if verb == "get" {
		return nil, nil
	}
	for i := range actions {
		if actions[i].name == q.Get("action") {
			return &actions[i], nil
		}
	}
	return nil, failed(v1alpha1.CauseInvalid, fmt.Sprintf("action %q: the actions are %s and %s",
		q.Get("action"), v1alpha1.GuestSetupRemoteDesktop, v1alpha1.GuestSetupFrameRate))
}

// change applies the action, or undoes it, unless there is nothing to
// change. It goes on when the caller goes away: its Event says how it
// ended.
func (h *Handler) change(ctx context.Context, vm *agent.VM, call guest.Call, a *action, before *facts) (*v1alpha1.GuestSetup, error) {
	undo := call.Verb == "delete"
	script, target := a.apply, func(s v1alpha1.GuestSetupSetting) string { return s.Apply }
	reason, did, try := ReasonApplied, "turned on", "turn on"
	if undo {
		script, target = a.undo, func(s v1alpha1.GuestSetupSetting) string { return s.Undo }
		reason, did, try = ReasonUndone, "undid turning on", "undo turning on"
	}
	was := before.action(a.name)
	if !undo && was.State == v1alpha1.SetupUnavailable {
		if was.Reason == v1alpha1.SetupReasonPolicy {
			return nil, failed(v1alpha1.CauseDeniedByPolicy, "a policy in Windows keeps Remote Desktop off "+
				"(Allow users to connect remotely by using Remote Desktop Services): what Hangar would set has no effect")
		}
		return nil, failed(v1alpha1.CauseNotSupported, "Windows Home has no Remote Desktop server: Windows Pro, Enterprise, Education and Server have one")
	}
	if !slices.ContainsFunc(was.Settings, func(s v1alpha1.GuestSetupSetting) bool { return target(s) != "" }) {
		return before.setup(), nil
	}

	deadline, _ := ctx.Deadline()
	ctx, cancel := context.WithDeadline(context.WithoutCancel(ctx), deadline)
	defer cancel()
	after, err := run(ctx, vm, script, (time.Until(deadline) - time.Second).Round(time.Second))
	if err != nil {
		h.record(call, ReasonFailed, fmt.Sprintf("tried to %s %s in the guest; it did not end well and may have changed something: %v", try, a.what, err))
		return nil, err
	}
	is := after.action(a.name)
	var changed []string
	for i, s := range was.Settings {
		if v := is.Settings[i].Value; v != s.Value {
			changed = append(changed, fmt.Sprintf("%s %s -> %s", settingNames[s.Name], s.Value, v))
		}
	}
	msg := fmt.Sprintf("%s %s in the guest: %s", did, a.what, strings.Join(changed, ", "))
	if is.RestartNeeded {
		msg += " (applies when Windows restarts)"
	}
	h.record(call, reason, msg)
	return after.setup(), nil
}

func (h *Handler) record(call guest.Call, reason, message string) {
	if h.Events != nil {
		h.Events.Record(call.Target, reason, call.UserName()+" "+message)
	}
}

// run runs one of the bridge's scripts, each of which prints the facts as
// they are at its end.
func run(ctx context.Context, vm *agent.VM, script func() (agent.Command, error), wait time.Duration) (*facts, error) {
	cmd, err := script()
	if err != nil {
		return nil, err
	}
	res, err := vm.Exec(ctx, cmd, wait)
	if err != nil {
		return nil, err
	}
	if res.ExitCode != 0 {
		msg := strings.Join(strings.Fields(string(res.Stderr)), " ")
		if msg == "" {
			msg = fmt.Sprintf("exit status %d", res.ExitCode)
		}
		return nil, failed(v1alpha1.CauseFailed, "Windows answered: "+msg)
	}
	f := &facts{}
	return f, agent.DecodePowerShellOutput(res.Stdout, f)
}

// failed is an error of the call that is not the agent's.
func failed(cause, msg string) error {
	field := ""
	if cause == v1alpha1.CauseInvalid {
		field = "action"
	}
	return agent.CauseStatus(v1alpha1.SubresourceGuestSetup, cause, field, msg, 0)
}
