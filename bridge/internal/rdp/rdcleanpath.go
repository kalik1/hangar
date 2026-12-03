package rdp

import (
	"encoding/asn1"
	"errors"
	"fmt"
)

// Version1 is RDCleanPath's only version (ironrdp-rdcleanpath: 3389 + 1).
const Version1 = 3390

// Error codes of an RDCleanPath error. The standard ones are IronRDP's
// (ironrdp-rdcleanpath); 16384 to 32767 are each proxy's own, and the
// console explains Hangar's.
const (
	ErrorGeneral           = 1
	ErrorNegotiation       = 2
	ErrorTargetUnreachable = 103
	ErrorTLSHandshake      = 105

	// ErrorNoAddress: the VM reports no address on the cluster network.
	ErrorNoAddress = 16384
	// ErrorNotRDP: something answers on the RDP port, but not an RDP
	// server.
	ErrorNotRDP = 16385
	// ErrorNoTLS: the server offers only standard RDP security, without
	// TLS, which the gateway does not support.
	ErrorNoTLS = 16386
	// ErrorDisabled: RDP is off for the VM (its settings, see
	// AnnotationMode); the gateway does not connect. (16387 is left to
	// the session limits.)
	ErrorDisabled = 16388
)

// Windows socket errors an RDCleanPath error carries for an unreachable
// target, as IronRDP explains them.
const (
	WSATimedOut    = 10060
	WSARefused     = 10061
	WSAHostUnreach = 10065
)

// Error is RDCleanPathErr. Zero fields are absent.
type Error struct {
	Code       int64 `asn1:"explicit,tag:0"`
	HTTPStatus int64 `asn1:"optional,explicit,tag:1"`
	WSAError   int64 `asn1:"optional,explicit,tag:2"`
	TLSAlert   int64 `asn1:"optional,explicit,tag:3"`
}

// PDU is RDCleanPathPdu: a DER SEQUENCE with EXPLICIT context tags. Zero
// fields are absent, as IronRDP's None.
type PDU struct {
	Version int64 `asn1:"explicit,tag:0"`
	// Error is set in an error answer of the proxy.
	Error Error `asn1:"optional,explicit,tag:1"`
	// Destination is the server the client asks for. The gateway ignores
	// it: it dials only the VM's own address.
	Destination string `asn1:"optional,explicit,tag:2,utf8"`
	// ProxyAuth is the client's credential for the proxy; the bridge has
	// the API server's instead, and ignores it.
	ProxyAuth         string `asn1:"optional,explicit,tag:3,utf8"`
	ServerAuth        string `asn1:"optional,explicit,tag:4,utf8"`
	PreconnectionBlob string `asn1:"optional,explicit,tag:5,utf8"`
	// X224 is the client's X.224 Connection Request in a request, the
	// server's Connection Confirm in an answer.
	X224 []byte `asn1:"optional,explicit,tag:6"`
	// ServerCertChain is the server's TLS certificate chain, leaf first,
	// DER.
	ServerCertChain [][]byte `asn1:"optional,explicit,tag:7"`
	// ServerAddr is the address the proxy reached.
	ServerAddr string `asn1:"optional,explicit,tag:9,utf8"`
}

// Marshal encodes the PDU, as version 1.
func (p PDU) Marshal() ([]byte, error) {
	p.Version = Version1
	return asn1.Marshal(p)
}

// ParsePDU decodes one whole PDU of version 1.
func ParsePDU(b []byte) (*PDU, error) {
	var p PDU
	rest, err := asn1.Unmarshal(b, &p)
	if err != nil {
		return nil, fmt.Errorf("not an RDCleanPath PDU: %w", err)
	}
	if len(rest) != 0 {
		return nil, fmt.Errorf("%d bytes after the RDCleanPath PDU", len(rest))
	}
	if p.Version != Version1 {
		return nil, fmt.Errorf("RDCleanPath version %d, want %d", p.Version, Version1)
	}
	return &p, nil
}

// PDULength returns the length of the PDU at the start of b, header
// included, or 0 while b does not hold its header yet.
func PDULength(b []byte) (int, error) {
	if len(b) < 2 {
		return 0, nil
	}
	if b[0] != 0x30 { // SEQUENCE
		return 0, fmt.Errorf("not an RDCleanPath PDU (first byte 0x%02x)", b[0])
	}
	l := int(b[1])
	if l < 0x80 {
		return 2 + l, nil
	}
	n := l & 0x7f
	if n == 0 || n > 3 {
		return 0, errors.New("not an RDCleanPath PDU: bad DER length")
	}
	if len(b) < 2+n {
		return 0, nil
	}
	l = 0
	for _, c := range b[2 : 2+n] {
		l = l<<8 | int(c)
	}
	return 2 + n + l, nil
}
