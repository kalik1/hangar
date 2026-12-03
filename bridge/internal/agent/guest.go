package agent

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"sync"
	"time"

	"k8s.io/utils/clock"
)

// guestTTL is how long the bridge keeps what guest-info and
// guest-get-osinfo said of a VM's agent. A guest whose administrator enables
// the file commands (Rocky's drop-in) is served within it.
const guestTTL = 10 * time.Second

// Guest is what the bridge knows of a VM's guest and agent before it runs a
// program there.
type Guest struct {
	// Windows is the guest's OS, from guest-get-osinfo; OSKnown is false
	// when the agent did not say.
	Windows bool
	OSKnown bool

	at time.Time
	// commands are guest-info's commands and whether each is enabled; nil
	// when guest-info did not answer (the commands then run ungated).
	commands map[string]bool
	version  string
}

// Guests keeps each VM's Guest for a few seconds. Its zero value is ready.
type Guests struct {
	mu sync.Mutex
	m  map[*VM]*Guest
}

// Get returns the VM's Guest, reading it again after guestTTL on c. Its
// error is the agent's when it cannot be reached at all.
func (g *Guests) Get(ctx context.Context, vm *VM, c clock.PassiveClock) (*Guest, error) {
	now := c.Now()
	g.mu.Lock()
	st := g.m[vm]
	g.mu.Unlock()
	if st != nil && now.Sub(st.at) < guestTTL {
		return st, nil
	}

	st = &Guest{at: now}
	ret, err := vm.Run(ctx, Info())
	switch {
	case err == nil:
		var gi struct {
			Version  string `json:"version"`
			Commands []struct {
				Name    string `json:"name"`
				Enabled bool   `json:"enabled"`
			} `json:"supported_commands"`
		}
		if json.Unmarshal(ret, &gi) == nil {
			st.version = gi.Version
			st.commands = make(map[string]bool, len(gi.Commands))
			for _, c := range gi.Commands {
				st.commands[c.Name] = c.Enabled
			}
		}
	case unreachable(err):
		return nil, err
	}
	if st.commands == nil || st.commands[CmdGetOSInfo] {
		ret, err := vm.Run(ctx, GetOSInfo())
		switch {
		case err == nil:
			var os struct {
				ID string `json:"id"`
			}
			if json.Unmarshal(ret, &os) == nil && os.ID != "" {
				st.Windows, st.OSKnown = os.ID == "mswindows", true
			}
		case unreachable(err):
			return nil, err
		}
	}

	g.mu.Lock()
	defer g.mu.Unlock()
	if g.m == nil {
		g.m = map[*VM]*Guest{}
	}
	for k, v := range g.m {
		if now.Sub(v.at) > 30*guestTTL {
			delete(g.m, k)
		}
	}
	g.m[vm] = st
	return st, nil
}

// Forget drops what the bridge knows of the VM's agent: a command it took
// for enabled answered Blocked, say.
func (g *Guests) Forget(vm *VM) {
	g.mu.Lock()
	defer g.mu.Unlock()
	delete(g.m, vm)
}

// unreachable is an error after which no other command is worth sending.
func unreachable(err error) bool {
	var e *Error
	if !errors.As(err, &e) {
		return true // the connection, the domain or the caller
	}
	switch e.Reason {
	case NotConnected, NotResponding, Timeout:
		return true
	}
	return false
}

// Gate returns the error of the first of cmds that guest-info says the
// bridge must not call: Blocked, naming every disabled one, or
// NotSupported.
func (st *Guest) Gate(cmds ...string) error {
	if st.commands == nil {
		return nil
	}
	var blocked []string
	for _, c := range cmds {
		enabled, listed := st.commands[c]
		switch {
		case !listed:
			return &Error{Command: c, Reason: NotSupported,
				Message: fmt.Sprintf("this guest agent (qemu-ga %s) does not have %s", st.version, c)}
		case !enabled:
			blocked = append(blocked, c)
		}
	}
	if len(blocked) == 0 {
		return nil
	}
	e := BlockedError(blocked[0])
	if len(blocked) > 1 {
		e.Message = strings.Replace(e.Message, blocked[0], strings.Join(blocked, ", "), 1)
	}
	return e
}

// Can reports whether guest-info lets the bridge call every one of cmds.
func (st *Guest) Can(cmds ...string) bool { return st.Gate(cmds...) == nil }

// ExecCommands are the commands a program in the guest needs.
var ExecCommands = []string{CmdExec, CmdExecStatus}
