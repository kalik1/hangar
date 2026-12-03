package guestsetup

import (
	"bytes"
	"encoding/json"
	"os"
	"os/exec"
	"path/filepath"
	"strings"
	"testing"

	"github.com/kalik1/hangar/bridge/internal/agent"
)

// fakeWindows is what the scripts touch of Windows, for a PowerShell that
// runs elsewhere: a registry in a hashtable instead of registryFunctions,
// the service and the firewall's rules. PowerShell runs a function before a
// cmdlet of the same name.
const fakeWindows = `
$registry = @{
	'SOFTWARE\Microsoft\Windows NT\CurrentVersion|EditionID' = 'Professional'
	'SYSTEM\CurrentControlSet\Control\Terminal Server|fDenyTSConnections' = 1
	'SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations|DWMFRAMEINTERVAL' = 33
	'SYSTEM\CurrentControlSet\Services\TermService|Start' = 4
}
$state = @{ service = 'Stopped' }
$firewall = [ordered]@{ 'RemoteDesktop-Shadow-In-TCP' = 'False'; 'RemoteDesktop-UserMode-In-TCP' = 'False'; 'RemoteDesktop-UserMode-In-UDP' = 'True' }
function ReadValue([string]$key, [string]$name) { return $registry[$key + '|' + $name] }
function WriteValue([string]$key, [string]$name, $value, [string]$kind) { $registry[$key + '|' + $name] = $value }
function RemoveValue([string]$key, [string]$name) { $registry.Remove($key + '|' + $name) }
function VolatileKey([string]$parent, [string]$name) { }
function Get-Service([string]$Name, [string]$ErrorAction) { [pscustomobject]@{ Name = $Name; Status = $state.service } }
function Start-Service([string]$Name) { $state.service = 'Running' }
function Set-Service([string]$Name, [string]$StartupType) {
	$registry['SYSTEM\CurrentControlSet\Services\' + $Name + '|Start'] = @{ Manual = 3; Disabled = 4 }[$StartupType]
}
function Get-NetFirewallRule([string]$Group, [string]$ErrorAction) {
	if ($Group -ne '@FirewallAPI.dll,-28752') { throw 'another group' }
	foreach ($n in @($firewall.Keys)) { [pscustomobject]@{ Name = $n; Enabled = $firewall[$n] } }
}
function Enable-NetFirewallRule([string]$Group) { foreach ($n in @($firewall.Keys)) { $firewall[$n] = 'True' } }
function Disable-NetFirewallRule([string]$Name) { $firewall[$Name] = 'False' }
`

// TestScripts runs the scripts themselves, where there is a PowerShell (CI's
// runners have one), on fakeWindows.
func TestScripts(t *testing.T) {
	pwsh, err := exec.LookPath("pwsh")
	if err != nil {
		// CI has PowerShell: a skip there would hide that the scripts, which
		// run as SYSTEM in guests, were never run.
		if os.Getenv("CI") != "" {
			t.Fatal("no pwsh to run the scripts with")
		}
		t.Skip("no pwsh to run the scripts with")
	}
	off := facts{Server: 1, Deny: 1, DenyPolicy: absent, NLA: absent, NLAPolicy: absent, Start: 4, Running: 0, Rules: 3, RulesOn: 1,
		Interval: 33, IntervalAtStart: notChanged, DenyBefore: notChanged, NLABefore: notChanged, StartBefore: notChanged, IntervalBefore: notChanged}
	on := off
	on.Deny, on.NLA, on.Start, on.Running, on.RulesOn = 0, 1, 3, 1, 3
	on.DenyBefore, on.NLABefore, on.StartBefore, on.RulesBefore = 1, absent, 4, 2
	undone := off
	undone.Running = 1
	fast := undone
	fast.Interval, fast.IntervalAtStart, fast.IntervalBefore = 15, 33, 33
	slow := undone
	slow.IntervalAtStart = 33
	steps := []struct {
		name, script string
		want         facts
	}{
		{"read", readScript, off},
		{"turn on Remote Desktop", applyRemoteDesktopScript, on},
		{"turn it on again", applyRemoteDesktopScript, on},
		{"undo it", undoRemoteDesktopScript, undone},
		{"60 frames per second", applyFrameRateScript, fast},
		{"undo it", undoFrameRateScript, slow},
	}

	var text strings.Builder
	text.WriteString(fakeWindows)
	for _, s := range steps {
		if !strings.Contains(s.script, registryFunctions) {
			t.Fatalf("%s: no registryFunctions to replace", s.name)
		}
		text.WriteString(strings.Replace(s.script, registryFunctions, "", 1) + "Emit ([string][char]10)\n")
	}
	file := filepath.Join(t.TempDir(), "steps.ps1")
	if err := os.WriteFile(file, []byte(text.String()), 0o600); err != nil {
		t.Fatal(err)
	}
	var stderr bytes.Buffer
	cmd := exec.Command(pwsh, "-NoProfile", "-NonInteractive", "-File", file)
	cmd.Stderr = &stderr
	out, err := cmd.Output()
	if err != nil {
		t.Fatalf("%v: %s\n%s", err, stderr.String(), out)
	}
	lines := strings.Split(strings.TrimSpace(string(out)), "\n")
	if len(lines) != len(steps) {
		t.Fatalf("%d answers, want %d: %s", len(lines), len(steps), out)
	}
	for i, s := range steps {
		var got facts
		if err := json.Unmarshal([]byte(lines[i]), &got); err != nil {
			t.Fatalf("%s: %v: %s", s.name, err, lines[i])
		}
		same(t, s.name, got, s.want)
	}
}

// The scripts fit in the command line Windows takes, with room for a
// longer prelude.
func TestScriptsFit(t *testing.T) {
	for _, a := range actions {
		for _, build := range []func() (agent.Command, error){read, a.apply, a.undo} {
			cmd, err := build()
			if err != nil {
				t.Fatalf("%s: %v", a.name, err)
			}
			if b, _ := json.Marshal(cmd); len(b) > 30000 {
				t.Errorf("%s: a command of %d bytes", a.name, len(b))
			}
		}
	}
}
