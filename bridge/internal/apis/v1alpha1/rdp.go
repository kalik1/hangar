package v1alpha1

import (
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// The rdpprobe subresource: whether the VM answers RDP, and if not, why.
//
//	GET .../virtualmachineinstances/{name}/rdpprobe    RDPProbe
//
// The bridge reads the VM's RDP settings (the VirtualMachine's annotations
// hangar.magesgate.com/rdp and rdp-port), then opens TCP to the VM's
// address and exchanges one X.224 Connection Request and Confirm: no TLS,
// no sign-in. A VM whose RDP is off, that does not run or that has no
// address is answered without a connection. Answers are kept about 30 s
// per VM, address and port.

// The reasons of an RDPProbe.
const (
	// RDPReasonOK: the VM answers RDP with TLS, as the console needs.
	RDPReasonOK = "ok"
	// RDPReasonDisabled: RDP is off for the VM, by its annotation, or
	// because it is automatic and the guest is not Windows.
	RDPReasonDisabled = "disabled"
	// RDPReasonNotRunning: the VM does not run.
	RDPReasonNotRunning = "not-running"
	// RDPReasonNoAddress: the VM reports no address on the cluster
	// network yet.
	RDPReasonNoAddress = "no-address"
	// RDPReasonRefused: the connection is refused (nothing listens on the
	// port) or rejected on the way (a firewall that answers).
	RDPReasonRefused = "refused"
	// RDPReasonTimeout: no answer in time (a firewall that drops, or a
	// server that does not answer the Connection Request).
	RDPReasonTimeout = "timeout"
	// RDPReasonNotRDP: something answers, but not an RDP server the console
	// can use: not RDP at all, or one that refuses TLS (standard RDP
	// security only).
	RDPReasonNotRDP = "not-rdp"
)

// The security protocols of an RDPProbe, as MS-RDPBCGR names them.
const (
	RDPProtocolSSL      = "ssl"
	RDPProtocolHybrid   = "hybrid"
	RDPProtocolHybridEx = "hybrid_ex"
)

// RDPProbe is the answer of rdpprobe.
type RDPProbe struct {
	metav1.TypeMeta `json:",inline"`
	// Available is true when Reason is RDPReasonOK.
	Available bool `json:"available"`
	// Reason is one of the RDPReason* values.
	Reason string `json:"reason"`
	// Address is the VM's address on the cluster network, the one the
	// bridge connects to; empty when it reports none or does not run.
	Address string `json:"address,omitempty"`
	// Port is the VM's RDP port: its annotation, or 3389.
	Port int `json:"port"`
	// Protocols are the security protocols the server selected, among the
	// RDPProtocol* values the probe asks for. A Connection Confirm names
	// one protocol: the best the server takes.
	Protocols []string `json:"protocols"`
	// NLA is true when the server selected Network Level Authentication
	// (CredSSP: hybrid or hybrid_ex).
	NLA bool `json:"nla"`
	// CheckedAt is when the bridge decided: the time of the connection, for
	// an answer kept from an earlier call.
	CheckedAt metav1.Time `json:"checkedAt"`
}
