package rdp

import (
	"regexp"
	"sort"
	"strconv"
	"strings"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// A VM's RDP settings are annotations on its VirtualMachine, which the
// VM's Configure tab edits. The plugin reads them with the same rules
// (plugin/src/model/rdp.ts); testdata/settings.json holds the cases both
// check.
const (
	// AnnotationMode is "auto", "on" or "off". Absent, empty or anything
	// else is "auto": on for a Windows guest, off for others.
	AnnotationMode = "hangar.magesgate.com/rdp"
	// AnnotationPort is the guest's RDP port, 1 to 65535 in decimal.
	// Absent or anything else is DefaultPort.
	AnnotationPort = "hangar.magesgate.com/rdp-port"
)

// The modes of AnnotationMode.
const (
	ModeAuto = "auto"
	ModeOn   = "on"
	ModeOff  = "off"
)

// Settings are a VM's RDP settings, as the gateway and the probe honour
// them.
type Settings struct {
	// Mode is ModeAuto, ModeOn or ModeOff.
	Mode string
	// Windows tells whether Hangar takes the guest for Windows, which
	// decides ModeAuto.
	Windows bool
	// Enabled is whether the bridge connects to the VM's RDP server at
	// all: ModeOn, or ModeAuto for a Windows guest.
	Enabled bool
	// Port is the guest's RDP port.
	Port int
}

// SettingsOf returns the RDP settings of a VM, from its VirtualMachine (nil
// for a VMI of its own) and its running instance (nil when it does not
// run).
func SettingsOf(vm, vmi *unstructured.Unstructured) Settings {
	return settingsOf(vm, vmi, DefaultPort)
}

// settingsOf is SettingsOf with another port for a VM that names none.
func settingsOf(vm, vmi *unstructured.Unstructured, defaultPort int) Settings {
	var annotations map[string]string
	if vm != nil {
		annotations = vm.GetAnnotations()
	}
	s := Settings{
		Mode:    ParseMode(annotations[AnnotationMode]),
		Windows: guestOSID(vm, vmi) == "windows",
		Port:    parsePort(annotations[AnnotationPort], defaultPort),
	}
	s.Enabled = s.Mode == ModeOn || s.Mode == ModeAuto && s.Windows
	return s
}

// ParseMode reads AnnotationMode, in any case and with spaces around it.
func ParseMode(v string) string {
	switch m := strings.ToLower(strings.TrimSpace(v)); m {
	case ModeOn, ModeOff:
		return m
	}
	return ModeAuto
}

var portDigits = regexp.MustCompile(`^[0-9]{1,5}$`)

// ParsePort reads AnnotationPort: one to five digits, with spaces around
// them, from 1 to 65535.
func ParsePort(v string) int {
	return parsePort(v, DefaultPort)
}

func parsePort(v string, defaultPort int) int {
	v = strings.TrimSpace(v)
	if !portDigits.MatchString(v) {
		return defaultPort
	}
	n, err := strconv.Atoi(v)
	if err != nil || n < 1 || n > 65535 {
		return defaultPort
	}
	return n
}

// guestOSID is Hangar's guest OS detection (the plugin's guestOs, without
// the library image's hint, which the bridge cannot read): what the guest
// agent reports when it names the OS; else the VM's Hangar annotation,
// KubeVirt's annotation, its preference, then the first of the common
// templates' OS labels by name.
func guestOSID(vm, vmi *unstructured.Unstructured) string {
	if vmi != nil {
		info, _, _ := unstructured.NestedStringMap(vmi.Object, "status", "guestOSInfo")
		if info["prettyName"] != "" || info["name"] != "" {
			id := info["id"]
			if id == "" {
				id = info["name"]
			}
			return osID(id)
		}
	}
	if vm == nil {
		return ""
	}
	a := vm.GetAnnotations()
	preference, _, _ := unstructured.NestedString(vm.Object, "spec", "preference", "name")
	var label string
	var keys []string
	for k := range vm.GetLabels() {
		if strings.HasPrefix(k, osLabelPrefix) {
			keys = append(keys, k)
		}
	}
	if len(keys) > 0 {
		sort.Strings(keys)
		label = strings.SplitN(strings.TrimPrefix(keys[0], osLabelPrefix), "/", 2)[0]
	}
	for _, v := range []string{a["hangar.magesgate.com/os"], a["vm.kubevirt.io/os"], preference, label} {
		if v != "" {
			return osID(v)
		}
	}
	return ""
}

const osLabelPrefix = "os.template.kubevirt.io/"

// osIDs are the OS ids Hangar knows, in the order the plugin's osIdFrom
// tries them.
var osIDs = []string{"fedora", "rhel", "centos", "ubuntu", "debian", "alpine", "cirros", "windows", "sles", "opensuse", "oraclelinux", "linux", "legacy"}

// osID is the plugin's osIdFrom: the first known id the text contains.
func osID(s string) string {
	v := strings.ToLower(s)
	for _, id := range osIDs {
		if strings.Contains(v, id) {
			return id
		}
	}
	switch {
	case strings.Contains(v, "red hat"):
		return "rhel"
	case strings.Contains(v, "win"):
		return "windows"
	}
	return ""
}
