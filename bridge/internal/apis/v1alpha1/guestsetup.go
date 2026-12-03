package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The guestsetup subresource: what Hangar sets up in a Windows guest for
// the remote desktop, through the guest agent's guest-exec command.
//
//	GET    .../guestsetup                  GuestSetup: each action's state
//	PUT    .../guestsetup?action=NAME      applies the action; GuestSetup afterwards
//	DELETE .../guestsetup?action=NAME      undoes it; GuestSetup afterwards
//
// The actions are the GuestSetup* names below and nothing else: a call
// carries no value and no command. Applying what is set already, and
// undoing what Hangar did not do, change nothing.
//
// An error is a metav1.Status with a cause, as guestfiles'.

// The actions, the action parameter.
const (
	// GuestSetupRemoteDesktop turns on Remote Desktop: connections allowed,
	// Network Level Authentication required, its service running and
	// Windows' own firewall rules for it on.
	GuestSetupRemoteDesktop = "remote-desktop"
	// GuestSetupFrameRate lets remote sessions show 60 frames per second
	// (DWMFRAMEINTERVAL 15) instead of 30, once Windows has restarted.
	GuestSetupFrameRate = "frame-rate"
)

// The states of an action.
const (
	SetupOn = "on"
	// SetupPartly: Remote Desktop is on, but the action still has something
	// to set.
	SetupPartly = "partly"
	SetupOff    = "off"
	// SetupUnavailable: the action cannot work in this guest; Reason says
	// why.
	SetupUnavailable = "unavailable"
)

// The reasons of SetupUnavailable.
const (
	// SetupReasonEdition: this edition of Windows (Home) has no Remote
	// Desktop server.
	SetupReasonEdition = "edition"
	// SetupReasonPolicy: a policy in Windows keeps Remote Desktop off.
	SetupReasonPolicy = "policy"
)

// The settings of the actions, and their values.
const (
	// SettingConnections is fDenyTSConnections: SettingRefused or
	// SettingAllowed.
	SettingConnections = "connections"
	// SettingNLA is Network Level Authentication (UserAuthentication):
	// SettingOff or SettingOn.
	SettingNLA = "nla"
	// SettingService is the service TermService: SettingDisabled,
	// SettingStopped or SettingRunning.
	SettingService = "service"
	// SettingFirewall is Windows' firewall rules for Remote Desktop:
	// SettingOff, SettingPartly, SettingOn, or SettingNone without any.
	SettingFirewall = "firewall"
	// SettingFrameInterval is DWMFRAMEINTERVAL: its number, or
	// SettingDefault when Windows has none.
	SettingFrameInterval = "frame-interval"

	SettingRefused  = "refused"
	SettingAllowed  = "allowed"
	SettingOff      = "off"
	SettingPartly   = "partly"
	SettingOn       = "on"
	SettingNone     = "none"
	SettingDisabled = "disabled"
	SettingStopped  = "stopped"
	SettingRunning  = "running"
	SettingDefault  = "default"
)

// GuestSetup is the answer of guestsetup: every action, as the guest is
// now.
type GuestSetup struct {
	metav1.TypeMeta `json:",inline"`
	Actions         []GuestSetupAction `json:"actions"`
}

// GuestSetupAction is one action in this guest.
type GuestSetupAction struct {
	// Name is one of the GuestSetup* names.
	Name string `json:"name"`
	// State is one of the Setup* states.
	State string `json:"state"`
	// Reason is why the state is SetupUnavailable.
	Reason string `json:"reason,omitempty"`
	// RestartNeeded: Hangar changed it since Windows last started, and
	// Windows follows from its next start. Hangar never restarts it.
	RestartNeeded bool `json:"restartNeeded,omitempty"`
	// Settings are what the action sets in Windows.
	Settings []GuestSetupSetting `json:"settings"`
}

// GuestSetupSetting is one thing an action sets in Windows.
type GuestSetupSetting struct {
	// Name is one of the Setting* names.
	Name string `json:"name"`
	// Value is what it is now.
	Value string `json:"value"`
	// Apply is what applying the action makes it; absent when that changes
	// nothing.
	Apply string `json:"apply,omitempty"`
	// Undo is what undoing the action makes it, what it was before Hangar
	// changed it; absent when that changes nothing.
	Undo string `json:"undo,omitempty"`
}
