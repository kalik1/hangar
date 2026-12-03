package guestsetup

import (
	"strconv"

	"github.com/kalik1/hangar/bridge/internal/agent"
	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
)

// What a script prints for a registry value that is not there, and for a
// "before" of something Hangar did not change (or has put back).
const (
	absent     = -1
	notChanged = -2
)

// The values that mean on.
const (
	// frameInterval is DWMFRAMEINTERVAL for 60 frames per second.
	frameInterval = 15
	// startDisabled is the Start value of a disabled service.
	startDisabled = 4
)

// facts are what the scripts print of the guest. Every value is a number:
// Windows PowerShell 5.1 prints an empty one as {}.
type facts struct {
	// Server is 1 in an edition of Windows with a Remote Desktop server.
	Server int `json:"server"`

	// fDenyTSConnections and UserAuthentication, and the policies that win
	// over them.
	Deny       int `json:"deny"`
	DenyPolicy int `json:"denyPolicy"`
	NLA        int `json:"nla"`
	NLAPolicy  int `json:"nlaPolicy"`
	// Start is how the service TermService starts, Running 1 while it runs.
	Start   int `json:"start"`
	Running int `json:"running"`
	// Rules are Windows' firewall rules for Remote Desktop, RulesOn those
	// that are on.
	Rules   int `json:"rules"`
	RulesOn int `json:"rulesOn"`
	// Interval is DWMFRAMEINTERVAL, IntervalAtStart what it was when Windows
	// last started, if Hangar changed it since.
	Interval        int `json:"interval"`
	IntervalAtStart int `json:"intervalAtStart"`

	// What each was before Hangar changed it; RulesBefore are the rules
	// Hangar turned on that still are.
	DenyBefore     int `json:"denyBefore"`
	NLABefore      int `json:"nlaBefore"`
	StartBefore    int `json:"startBefore"`
	RulesBefore    int `json:"rulesBefore"`
	IntervalBefore int `json:"intervalBefore"`
}

// setup is the API's answer.
func (f *facts) setup() *v1alpha1.GuestSetup {
	out := &v1alpha1.GuestSetup{}
	for _, a := range actions {
		out.Actions = append(out.Actions, f.action(a.name))
	}
	return out
}

// action is one action's state in this guest.
func (f *facts) action(name string) v1alpha1.GuestSetupAction {
	a := f.remoteDesktop()
	if name == v1alpha1.GuestSetupFrameRate {
		a = f.frameRate()
	}
	a.Name = name
	if f.Server != 1 {
		a.State, a.Reason = v1alpha1.SetupUnavailable, v1alpha1.SetupReasonEdition
	}
	return a
}

func (f *facts) remoteDesktop() v1alpha1.GuestSetupAction {
	a := v1alpha1.GuestSetupAction{Settings: []v1alpha1.GuestSetupSetting{f.connections(), f.nla(), f.service(), f.firewall()}}
	switch {
	case f.DenyPolicy > 0:
		a.State, a.Reason = v1alpha1.SetupUnavailable, v1alpha1.SetupReasonPolicy
	case a.Settings[0].Value == v1alpha1.SettingRefused:
		a.State = v1alpha1.SetupOff
	default:
		a.State = v1alpha1.SetupOn
		for _, s := range a.Settings {
			if s.Apply != "" {
				a.State = v1alpha1.SetupPartly
			}
		}
	}
	return a
}

// setting is a registry value with two states, "on" when it is want. A
// policy decides it alone.
func setting(name, on, off string, value, want, policy, before int) v1alpha1.GuestSetupSetting {
	text := func(v int) string {
		if v == want {
			return on
		}
		return off
	}
	if policy != absent {
		return v1alpha1.GuestSetupSetting{Name: name, Value: text(policy)}
	}
	s := v1alpha1.GuestSetupSetting{Name: name, Value: text(value)}
	switch {
	case value != want:
		s.Apply = on
	case before != notChanged:
		s.Undo = text(before)
	}
	return s
}

func (f *facts) connections() v1alpha1.GuestSetupSetting {
	return setting(v1alpha1.SettingConnections, v1alpha1.SettingAllowed, v1alpha1.SettingRefused, f.Deny, 0, f.DenyPolicy, f.DenyBefore)
}

func (f *facts) nla() v1alpha1.GuestSetupSetting {
	return setting(v1alpha1.SettingNLA, v1alpha1.SettingOn, v1alpha1.SettingOff, f.NLA, 1, f.NLAPolicy, f.NLABefore)
}

// service is TermService. Undoing disables it again if it was; it never
// stops it: without connections a running service does nothing.
func (f *facts) service() v1alpha1.GuestSetupSetting {
	s := v1alpha1.GuestSetupSetting{Name: v1alpha1.SettingService, Value: v1alpha1.SettingRunning}
	switch {
	case f.Start == startDisabled:
		s.Value = v1alpha1.SettingDisabled
	case f.Running != 1:
		s.Value = v1alpha1.SettingStopped
	}
	if s.Value != v1alpha1.SettingRunning {
		s.Apply = v1alpha1.SettingRunning
	}
	if f.Start != startDisabled && f.StartBefore == startDisabled {
		s.Undo = v1alpha1.SettingDisabled
	}
	return s
}

func (f *facts) firewall() v1alpha1.GuestSetupSetting {
	text := func(on int) string {
		switch on {
		case 0:
			return v1alpha1.SettingOff
		case f.Rules:
			return v1alpha1.SettingOn
		}
		return v1alpha1.SettingPartly
	}
	if f.Rules == 0 {
		return v1alpha1.GuestSetupSetting{Name: v1alpha1.SettingFirewall, Value: v1alpha1.SettingNone}
	}
	s := v1alpha1.GuestSetupSetting{Name: v1alpha1.SettingFirewall, Value: text(f.RulesOn)}
	if f.RulesOn < f.Rules {
		s.Apply = v1alpha1.SettingOn
	}
	if f.RulesBefore > 0 {
		s.Undo = text(f.RulesOn - f.RulesBefore)
	}
	return s
}

// frameRate: an interval of 15 that Hangar did not set can be undone too,
// to Windows' default.
func (f *facts) frameRate() v1alpha1.GuestSetupAction {
	text := func(v int) string {
		if v < 0 {
			return v1alpha1.SettingDefault
		}
		return strconv.Itoa(v)
	}
	s := v1alpha1.GuestSetupSetting{Name: v1alpha1.SettingFrameInterval, Value: text(f.Interval)}
	a := v1alpha1.GuestSetupAction{State: v1alpha1.SetupOff, RestartNeeded: f.IntervalAtStart != notChanged && f.IntervalAtStart != f.Interval}
	if f.Interval == frameInterval {
		a.State = v1alpha1.SetupOn
		s.Undo = text(f.IntervalBefore)
	} else {
		s.Apply = text(frameInterval)
	}
	a.Settings = []v1alpha1.GuestSetupSetting{s}
	return a
}

// action is one thing Hangar sets up.
type action struct {
	name string
	// what names it in the Events, after "turned on".
	what string
	// apply and undo are its scripts.
	apply, undo func() (agent.Command, error)
}

// read is the script that only reads.
func read() (agent.Command, error) { return agent.PowerShellScript(readScript, struct{}{}) }

var actions = []action{
	{
		name:  v1alpha1.GuestSetupRemoteDesktop,
		what:  "Remote Desktop",
		apply: func() (agent.Command, error) { return agent.PowerShellScript(applyRemoteDesktopScript, struct{}{}) },
		undo:  func() (agent.Command, error) { return agent.PowerShellScript(undoRemoteDesktopScript, struct{}{}) },
	},
	{
		name:  v1alpha1.GuestSetupFrameRate,
		what:  "60 frames per second for remote sessions",
		apply: func() (agent.Command, error) { return agent.PowerShellScript(applyFrameRateScript, struct{}{}) },
		undo:  func() (agent.Command, error) { return agent.PowerShellScript(undoFrameRateScript, struct{}{}) },
	},
}

// settingNames are the settings' names in the Events.
var settingNames = map[string]string{
	v1alpha1.SettingConnections:   "connections",
	v1alpha1.SettingNLA:           "Network Level Authentication",
	v1alpha1.SettingService:       "service",
	v1alpha1.SettingFirewall:      "firewall rules",
	v1alpha1.SettingFrameInterval: "DWMFRAMEINTERVAL",
}
