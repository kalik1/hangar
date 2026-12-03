package rdp

import (
	"encoding/binary"
	"errors"
	"fmt"
	"io"
)

// Security protocols of RDP_NEG_REQ and RDP_NEG_RSP (MS-RDPBCGR 2.2.1.1.1).
const (
	// ProtocolRDP is standard RDP security, without TLS.
	ProtocolRDP      uint32 = 0
	ProtocolSSL      uint32 = 1
	ProtocolHybrid   uint32 = 2
	ProtocolRDSTLS   uint32 = 4
	ProtocolHybridEx uint32 = 8
	ProtocolRDSAAD   uint32 = 16
)

// ErrNotRDP is the error of a peer that does not answer as an RDP server.
var ErrNotRDP = errors.New("not an RDP server")

const (
	tpktVersion = 3
	tpktHeader  = 4
	// x224Fixed is the fixed part of a CR or CC TPDU after its length
	// indicator: code, DST-REF, SRC-REF, class.
	x224Fixed = 6
	// negLength is the length of RDP_NEG_REQ, RDP_NEG_RSP and
	// RDP_NEG_FAILURE.
	negLength = 8
	// maxConfirm bounds a Connection Confirm: a real one has 19 bytes.
	maxConfirm = 256

	codeCR = 0xe0
	codeCC = 0xd0

	typeNegReq     = 0x01
	typeNegRsp     = 0x02
	typeNegFailure = 0x03
)

// ConnectionRequest returns an X.224 Connection Request asking for the
// protocols, as an RDP client sends it first.
func ConnectionRequest(protocols uint32) []byte {
	b := []byte{tpktVersion, 0, 0, 0, x224Fixed + negLength, codeCR, 0, 0, 0, 0, 0, typeNegReq, 0, negLength, 0, 0, 0, 0, 0}
	binary.BigEndian.PutUint16(b[2:], uint16(len(b)))
	binary.LittleEndian.PutUint32(b[15:], protocols)
	return b
}

// ParseConnectionRequest checks that b is one whole X.224 Connection
// Request and returns the protocols it asks for (ProtocolRDP without
// RDP_NEG_REQ).
func ParseConnectionRequest(b []byte) (uint32, error) {
	tpdu, err := tpkt(b)
	if err != nil {
		return 0, fmt.Errorf("not an X.224 Connection Request: %w", err)
	}
	if tpdu[1]&0xf0 != codeCR {
		return 0, fmt.Errorf("not an X.224 Connection Request: TPDU code 0x%02x", tpdu[1])
	}
	// The variable part: an optional cookie or routing token ending with
	// CR LF, then an optional RDP_NEG_REQ, which ends the TPDU.
	if v := tpdu[1+x224Fixed:]; len(v) >= negLength {
		neg := v[len(v)-negLength:]
		if neg[0] == typeNegReq && binary.LittleEndian.Uint16(neg[2:]) == negLength {
			return binary.LittleEndian.Uint32(neg[4:]), nil
		}
	}
	return ProtocolRDP, nil
}

// tpkt returns the X.224 TPDU of one whole TPKT packet b, from its length
// indicator on.
func tpkt(b []byte) ([]byte, error) {
	if len(b) < tpktHeader+1+x224Fixed || b[0] != tpktVersion || b[1] != 0 {
		return nil, errors.New("not a TPKT packet")
	}
	if n := int(binary.BigEndian.Uint16(b[2:])); n != len(b) {
		return nil, fmt.Errorf("TPKT length %d, packet %d bytes", n, len(b))
	}
	tpdu := b[tpktHeader:]
	if int(tpdu[0]) != len(tpdu)-1 {
		return nil, fmt.Errorf("X.224 length indicator %d, TPDU %d bytes", tpdu[0], len(tpdu))
	}
	return tpdu, nil
}

// ConnectionConfirm is a server's X.224 Connection Confirm.
type ConnectionConfirm struct {
	// Raw is the whole PDU, as the server sent it.
	Raw []byte
	// Negotiated: the server answered with RDP_NEG_RSP or
	// RDP_NEG_FAILURE. A server that does not knows standard RDP security
	// only.
	Negotiated bool
	// Selected is the protocol of RDP_NEG_RSP.
	Selected uint32
	// Failure and FailureCode are RDP_NEG_FAILURE's: the server refuses
	// every protocol the client asked for.
	Failure     bool
	FailureCode uint32
}

// ReadConnectionConfirm reads one X.224 Connection Confirm, and nothing
// after it. A peer that answers anything else, or closes, is not an RDP
// server: the error wraps ErrNotRDP. Other read errors are returned as
// they are.
func ReadConnectionConfirm(r io.Reader) (ConnectionConfirm, error) {
	notRDP := func(format string, args ...any) (ConnectionConfirm, error) {
		return ConnectionConfirm{}, fmt.Errorf("%w: %s", ErrNotRDP, fmt.Sprintf(format, args...))
	}
	readFull := func(b []byte) error {
		_, err := io.ReadFull(r, b)
		if errors.Is(err, io.EOF) || errors.Is(err, io.ErrUnexpectedEOF) {
			return fmt.Errorf("%w: the connection closed before an X.224 Connection Confirm", ErrNotRDP)
		}
		return err
	}
	head := make([]byte, tpktHeader)
	if err := readFull(head); err != nil {
		return ConnectionConfirm{}, err
	}
	if head[0] != tpktVersion || head[1] != 0 {
		return notRDP("the answer starts with % x, not a TPKT header", head)
	}
	n := int(binary.BigEndian.Uint16(head[2:]))
	if n < tpktHeader+1+x224Fixed || n > maxConfirm {
		return notRDP("TPKT length %d", n)
	}
	b := make([]byte, n)
	copy(b, head)
	if err := readFull(b[tpktHeader:]); err != nil {
		return ConnectionConfirm{}, err
	}
	tpdu, err := tpkt(b)
	if err != nil {
		return notRDP("%v", err)
	}
	if tpdu[1]&0xf0 != codeCC {
		return notRDP("TPDU code 0x%02x, not a Connection Confirm", tpdu[1])
	}
	cc := ConnectionConfirm{Raw: b}
	switch neg := tpdu[1+x224Fixed:]; len(neg) {
	case 0:
	case negLength:
		if binary.LittleEndian.Uint16(neg[2:]) != negLength {
			return notRDP("negotiation length %d", binary.LittleEndian.Uint16(neg[2:]))
		}
		value := binary.LittleEndian.Uint32(neg[4:])
		switch neg[0] {
		case typeNegRsp:
			cc.Negotiated, cc.Selected = true, value
		case typeNegFailure:
			cc.Negotiated, cc.Failure, cc.FailureCode = true, true, value
		default:
			return notRDP("negotiation type 0x%02x", neg[0])
		}
	default:
		return notRDP("%d bytes of negotiation", len(neg))
	}
	return cc, nil
}
