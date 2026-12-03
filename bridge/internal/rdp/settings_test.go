package rdp

import (
	"encoding/json"
	"os"
	"testing"

	"k8s.io/apimachinery/pkg/apis/meta/v1/unstructured"
)

// settingsCase is a case of testdata/settings.json, which the plugin's
// tests read too (src/model/rdp.test.ts): the bridge and the console must
// decide alike whether a VM has RDP, and on which port.
type settingsCase struct {
	Name string `json:"name"`
	VM   struct {
		Annotations map[string]string `json:"annotations"`
		Labels      map[string]string `json:"labels"`
		Preference  string            `json:"preference"`
	} `json:"vm"`
	NoVM        bool           `json:"noVM"`
	GuestOSInfo map[string]any `json:"guestOSInfo"`
	Want        struct {
		Mode    string `json:"mode"`
		Windows bool   `json:"windows"`
		Enabled bool   `json:"enabled"`
		Port    int    `json:"port"`
	} `json:"want"`
}

func (c settingsCase) objects() (vm, vmi *unstructured.Unstructured) {
	if !c.NoVM {
		vm = &unstructured.Unstructured{Object: map[string]any{"apiVersion": "kubevirt.io/v1", "kind": "VirtualMachine"}}
		vm.SetName("vm")
		vm.SetAnnotations(c.VM.Annotations)
		vm.SetLabels(c.VM.Labels)
		if c.VM.Preference != "" {
			_ = unstructured.SetNestedField(vm.Object, c.VM.Preference, "spec", "preference", "name")
		}
	}
	if c.GuestOSInfo != nil {
		vmi = &unstructured.Unstructured{Object: map[string]any{"apiVersion": "kubevirt.io/v1", "kind": "VirtualMachineInstance"}}
		vmi.SetName("vm")
		_ = unstructured.SetNestedField(vmi.Object, c.GuestOSInfo, "status", "guestOSInfo")
	}
	return vm, vmi
}

func TestSettingsOf(t *testing.T) {
	b, err := os.ReadFile("testdata/settings.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		Cases []settingsCase `json:"cases"`
	}
	if err := json.Unmarshal(b, &file); err != nil {
		t.Fatal(err)
	}
	if len(file.Cases) == 0 {
		t.Fatal("no cases")
	}
	for _, c := range file.Cases {
		t.Run(c.Name, func(t *testing.T) {
			got := SettingsOf(c.objects())
			want := Settings{Mode: c.Want.Mode, Windows: c.Want.Windows, Enabled: c.Want.Enabled, Port: c.Want.Port}
			if got != want {
				t.Errorf("got %+v, want %+v", got, want)
			}
		})
	}
}
