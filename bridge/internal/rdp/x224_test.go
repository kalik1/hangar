package rdp

import (
	"bytes"
	"errors"
	"io"
	"strings"
	"testing"
)

// MS-RDPBCGR 4.1.1, Client X.224 Connection Request PDU (with the cookie
// "mstshash=eltons", requesting standard RDP security).
var specRequest = []byte{
	0x03, 0x00, 0x00, 0x2c, 0x27, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00,
	0x43, 0x6f, 0x6f, 0x6b, 0x69, 0x65, 0x3a, 0x20, 0x6d, 0x73, 0x74, 0x73, 0x68, 0x61, 0x73, 0x68, 0x3d,
	0x65, 0x6c, 0x74, 0x6f, 0x6e, 0x73, 0x0d, 0x0a,
	0x01, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00,
}

// MS-RDPBCGR 4.1.2, Server X.224 Connection Confirm PDU, selecting
// standard RDP security.
var specConfirm = []byte{0x03, 0x00, 0x00, 0x13, 0x0e, 0xd0, 0x00, 0x00, 0x12, 0x34, 0x00, 0x02, 0x00, 0x08, 0x00, 0x00, 0x00, 0x00, 0x00}

// withSelected is specConfirm selecting other protocols, or answering
// RDP_NEG_FAILURE (type 3) with a failure code.
func withNegotiation(typ byte, value byte) []byte {
	b := bytes.Clone(specConfirm)
	b[11], b[15] = typ, value
	return b
}

func TestParseConnectionRequest(t *testing.T) {
	if p, err := ParseConnectionRequest(specRequest); err != nil || p != ProtocolRDP {
		t.Errorf("the spec's request: %v %v", p, err)
	}
	built := ConnectionRequest(ProtocolSSL | ProtocolHybrid | ProtocolHybridEx)
	if p, err := ParseConnectionRequest(built); err != nil || p != ProtocolSSL|ProtocolHybrid|ProtocolHybridEx {
		t.Errorf("a built request: %v %v (% x)", p, err, built)
	}
	// Without RDP_NEG_REQ: an old client, standard security.
	old := []byte{0x03, 0x00, 0x00, 0x0b, 0x06, 0xe0, 0x00, 0x00, 0x00, 0x00, 0x00}
	if p, err := ParseConnectionRequest(old); err != nil || p != ProtocolRDP {
		t.Errorf("a request without negotiation: %v %v", p, err)
	}
	for name, bad := range map[string][]byte{
		"a confirm":          specConfirm,
		"cut short":          specRequest[:20],
		"with a byte more":   append(bytes.Clone(specRequest), 0),
		"not TPKT":           []byte("GET / HTTP/1.1\r\n\r\n"),
		"a wrong X.224 size": func() []byte { b := bytes.Clone(specRequest); b[4]++; return b }(),
	} {
		if _, err := ParseConnectionRequest(bad); err == nil {
			t.Errorf("%s: accepted", name)
		}
	}
}

func TestReadConnectionConfirm(t *testing.T) {
	cases := []struct {
		name string
		in   []byte
		want ConnectionConfirm
	}{
		{"the spec's, standard security", specConfirm, ConnectionConfirm{Negotiated: true, Selected: ProtocolRDP}},
		{"TLS", withNegotiation(2, 1), ConnectionConfirm{Negotiated: true, Selected: ProtocolSSL}},
		{"NLA", withNegotiation(2, 2), ConnectionConfirm{Negotiated: true, Selected: ProtocolHybrid}},
		{"a failure, HYBRID_REQUIRED_BY_SERVER", withNegotiation(3, 5), ConnectionConfirm{Negotiated: true, Failure: true, FailureCode: 5}},
		{"an old server, without negotiation", []byte{0x03, 0x00, 0x00, 0x0b, 0x06, 0xd0, 0x00, 0x00, 0x12, 0x34, 0x00}, ConnectionConfirm{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			// Followed by what the server sends next: only the confirm is read.
			r := bytes.NewReader(append(bytes.Clone(tc.in), 0x16, 0x03, 0x03))
			got, err := ReadConnectionConfirm(r)
			if err != nil {
				t.Fatal(err)
			}
			tc.want.Raw = tc.in
			if !bytes.Equal(got.Raw, tc.want.Raw) || got.Negotiated != tc.want.Negotiated || got.Selected != tc.want.Selected ||
				got.Failure != tc.want.Failure || got.FailureCode != tc.want.FailureCode {
				t.Errorf("got %+v, want %+v", got, tc.want)
			}
			if r.Len() != 3 {
				t.Errorf("%d bytes left, want 3", r.Len())
			}
		})
	}
}

func TestReadConnectionConfirmRefusesWhatIsNotRDP(t *testing.T) {
	cases := map[string][]byte{
		"an SSH server":     []byte("SSH-2.0-OpenSSH_9.6\r\n"),
		"an HTTP server":    []byte("HTTP/1.1 400 Bad Request\r\n\r\n"),
		"a TLS alert":       {0x15, 0x03, 0x01, 0x00, 0x02, 0x02, 0x46},
		"a request":         specRequest,
		"a huge TPKT":       {0x03, 0x00, 0xff, 0xff, 0x0e, 0xd0},
		"a tiny TPKT":       {0x03, 0x00, 0x00, 0x04},
		"a bad X.224 size":  func() []byte { b := bytes.Clone(specConfirm); b[4] = 0x0d; return b }(),
		"an unknown answer": withNegotiation(9, 1),
		"closed at once":    {},
		"closed midway":     specConfirm[:10],
	}
	for name, in := range cases {
		t.Run(name, func(t *testing.T) {
			_, err := ReadConnectionConfirm(bytes.NewReader(in))
			if !errors.Is(err, ErrNotRDP) {
				t.Fatalf("error %v, want ErrNotRDP", err)
			}
		})
	}
}

func TestReadConnectionConfirmKeepsNetworkErrors(t *testing.T) {
	boom := errors.New("connection reset by peer")
	_, err := ReadConnectionConfirm(io.MultiReader(strings.NewReader("\x03\x00"), errReader{boom}))
	if !errors.Is(err, boom) || errors.Is(err, ErrNotRDP) {
		t.Fatalf("error %v, want the network's", err)
	}
}

type errReader struct{ err error }

func (e errReader) Read([]byte) (int, error) { return 0, e.err }
