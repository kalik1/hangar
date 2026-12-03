package guestsetup

import "github.com/kalik1/hangar/bridge/internal/agent"

// The programs the bridge runs in the guest with guest-exec. Each is an
// untyped constant and takes no parameters (agent.PowerShellScript). Each
// ends by printing the facts (facts.go), as they are then.
//
// Before a script changes something it writes what it was under
// HKEY_LOCAL_MACHINE\SOFTWARE\Hangar\Before (a number, -1 for a value that
// was not there; for the firewall, the names of the rules it turns on). An
// undo puts back only what still is as Hangar set it, and removes the note.

// registryFunctions are the scripts' hands on the registry, all under
// HKEY_LOCAL_MACHINE; scripts_test.go puts others in their place.
//
//   - ReadValue KEY NAME is a value, or $null;
//   - WriteValue KEY NAME VALUE KIND writes one, and makes its key;
//   - RemoveValue KEY NAME removes one, if it is there;
//   - VolatileKey PARENT NAME makes a key that Windows forgets when it
//     restarts. Its parent is made first: made with it, it would be
//     forgotten too.
const registryFunctions = `function ReadValue([string]$key, [string]$name) {
	return [Microsoft.Win32.Registry]::GetValue('HKEY_LOCAL_MACHINE\' + $key, $name, $null)
}
function WriteValue([string]$key, [string]$name, $value, [string]$kind) {
	[Microsoft.Win32.Registry]::SetValue('HKEY_LOCAL_MACHINE\' + $key, $name, $value, [Microsoft.Win32.RegistryValueKind]$kind)
}
function RemoveValue([string]$key, [string]$name) {
	$k = [Microsoft.Win32.Registry]::LocalMachine.OpenSubKey($key, $true)
	if ($null -ne $k) {
		$k.DeleteValue($name, $false)
		$k.Close()
	}
}
function VolatileKey([string]$parent, [string]$name) {
	$p = [Microsoft.Win32.Registry]::LocalMachine.CreateSubKey($parent)
	$k = $p.CreateSubKey($name, [Microsoft.Win32.RegistryKeyPermissionCheck]::ReadWriteSubTree, [Microsoft.Win32.RegistryOptions]::Volatile)
	$k.Close()
	$p.Close()
}
`

// setupFunctions are what the scripts share:
//
//   - Number VALUE is a DWORD, -1 for anything else;
//   - Before NAME is what a value was before Hangar changed it, -2 when it
//     did not;
//   - Change KEY NAME WANT sets a DWORD, after noting what it was;
//   - Restore KEY NAME WANT puts it back, if it still is WANT;
//   - Free NAME is whether no policy decides a value;
//   - Rules is Windows' firewall rules for Remote Desktop, by the group's
//     id, which is the same in every language;
//   - IsOn RULE is whether one is on;
//   - Facts is what the guest is now.
const setupFunctions = `trap { Fail 1 $_.Exception.Message }
$server = 'SYSTEM\CurrentControlSet\Control\Terminal Server'
$stations = $server + '\WinStations'
$listener = $stations + '\RDP-Tcp'
$policy = 'SOFTWARE\Policies\Microsoft\Windows NT\Terminal Services'
$before = 'SOFTWARE\Hangar\Before'
$sinceStart = 'SOFTWARE\Hangar\SinceStart'
function Number($v) {
	if ($v -is [int]) { return $v }
	return -1
}
function Before([string]$name) {
	$v = ReadValue $before $name
	if ($null -eq $v) { return -2 }
	return [int]$v
}
function Change([string]$key, [string]$name, [int]$want) {
	$is = Number (ReadValue $key $name)
	if ($is -eq $want) { return }
	WriteValue $before $name ([string]$is) 'String'
	WriteValue $key $name $want 'DWord'
}
function Restore([string]$key, [string]$name, [int]$want) {
	$was = Before $name
	if (($was -ne -2) -and ((Number (ReadValue $key $name)) -eq $want)) {
		if ($was -eq -1) { RemoveValue $key $name } else { WriteValue $key $name $was 'DWord' }
	}
	RemoveValue $before $name
}
function Free([string]$name) {
	return (Number (ReadValue $policy $name)) -eq -1
}
function Rules {
	Get-NetFirewallRule -Group '@FirewallAPI.dll,-28752' -ErrorAction SilentlyContinue
}
function IsOn($rule) {
	return [string]$rule.Enabled -eq 'True'
}
function Facts {
	$rules = @(Rules)
	$on = @($rules | Where-Object { IsOn $_ } | ForEach-Object { [string]$_.Name })
	$mine = @(ReadValue $before 'FirewallRules')
	$edition = [string](ReadValue 'SOFTWARE\Microsoft\Windows NT\CurrentVersion' 'EditionID')
	$status = [string](Get-Service -Name TermService -ErrorAction SilentlyContinue).Status
	$sinceValue = ReadValue $sinceStart 'DWMFRAMEINTERVAL'
	if ($null -eq $sinceValue) { $sinceValue = -2 }
	return [ordered]@{
		server = [int]($edition -notmatch '^(Core|Home|Starter)')
		deny = Number (ReadValue $server 'fDenyTSConnections')
		denyPolicy = Number (ReadValue $policy 'fDenyTSConnections')
		nla = Number (ReadValue $listener 'UserAuthentication')
		nlaPolicy = Number (ReadValue $policy 'UserAuthentication')
		start = Number (ReadValue 'SYSTEM\CurrentControlSet\Services\TermService' 'Start')
		running = [int]($status -eq 'Running')
		rules = $rules.Count
		rulesOn = $on.Count
		interval = Number (ReadValue $stations 'DWMFRAMEINTERVAL')
		intervalAtStart = [int]$sinceValue
		denyBefore = Before 'fDenyTSConnections'
		nlaBefore = Before 'UserAuthentication'
		startBefore = Before 'TermServiceStart'
		rulesBefore = @($on | Where-Object { $mine -contains $_ }).Count
		intervalBefore = Before 'DWMFRAMEINTERVAL'
	}
}
`

const scriptStart = agent.PowerShellPrelude + registryFunctions + setupFunctions

const scriptEnd = `Emit (Json (Facts))
`

// readScript changes nothing.
const readScript = scriptStart + scriptEnd

// applyRemoteDesktopScript allows connections last, when Network Level
// Authentication is already required.
const applyRemoteDesktopScript = scriptStart + `if (Free 'UserAuthentication') { Change $listener 'UserAuthentication' 1 }
if ((Number (ReadValue 'SYSTEM\CurrentControlSet\Services\TermService' 'Start')) -eq 4) {
	WriteValue $before 'TermServiceStart' '4' 'String'
	Set-Service -Name TermService -StartupType Manual
}
if ([string](Get-Service -Name TermService).Status -ne 'Running') { Start-Service -Name TermService }
$off = @(Rules | Where-Object { -not (IsOn $_) } | ForEach-Object { [string]$_.Name })
if ($off.Count -gt 0) {
	$names = @(@(ReadValue $before 'FirewallRules') + $off | Where-Object { $_ } | Select-Object -Unique)
	WriteValue $before 'FirewallRules' ([string[]]$names) 'MultiString'
	Enable-NetFirewallRule -Group '@FirewallAPI.dll,-28752'
}
if (Free 'fDenyTSConnections') { Change $server 'fDenyTSConnections' 0 }
` + scriptEnd

// undoRemoteDesktopScript refuses connections first. A running service
// goes on: without connections it does nothing.
const undoRemoteDesktopScript = scriptStart + `Restore $server 'fDenyTSConnections' 0
$mine = @(ReadValue $before 'FirewallRules')
foreach ($rule in @(Rules)) {
	if ((IsOn $rule) -and ($mine -contains [string]$rule.Name)) { Disable-NetFirewallRule -Name $rule.Name }
}
RemoveValue $before 'FirewallRules'
if ((Before 'TermServiceStart') -eq 4) { Set-Service -Name TermService -StartupType Disabled }
RemoveValue $before 'TermServiceStart'
Restore $listener 'UserAuthentication' 1
` + scriptEnd

// noteFrameInterval notes the frame interval Windows started with, once
// per start: whether a restart is needed follows from it.
const noteFrameInterval = `VolatileKey 'SOFTWARE\Hangar' 'SinceStart'
if ($null -eq (ReadValue $sinceStart 'DWMFRAMEINTERVAL')) {
	WriteValue $sinceStart 'DWMFRAMEINTERVAL' ([string](Number (ReadValue $stations 'DWMFRAMEINTERVAL'))) 'String'
}
`

// applyFrameRateScript sets 60 frames per second: 15 is Microsoft's value
// for it (https://learn.microsoft.com/troubleshoot/windows-server/remote/frame-rate-limited-to-30-fps).
const applyFrameRateScript = scriptStart + noteFrameInterval + `Change $stations 'DWMFRAMEINTERVAL' 15
` + scriptEnd

// undoFrameRateScript removes a value that was there before Hangar too:
// Windows' default comes back.
const undoFrameRateScript = scriptStart + noteFrameInterval + `if ((Before 'DWMFRAMEINTERVAL') -eq -2) { WriteValue $before 'DWMFRAMEINTERVAL' '-1' 'String' }
Restore $stations 'DWMFRAMEINTERVAL' 15
` + scriptEnd
