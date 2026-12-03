package rdp

import (
	"bytes"
	"encoding/hex"
	"reflect"
	"testing"
)

// The DER vectors of IronRDP's own tests
// (crates/ironrdp-testsuite-core/tests/rdcleanpath.rs at the pinned commit):
// what the browser sends and what it decodes.
var (
	ironRequestDER = []byte{
		0x30, 0x32, 0xA0, 0x4, 0x2, 0x2, 0xD, 0x3E, 0xA2, 0xD, 0xC, 0xB, 0x64, 0x65, 0x73, 0x74, 0x69, 0x6E, 0x61, 0x74,
		0x69, 0x6F, 0x6E, 0xA3, 0xC, 0xC, 0xA, 0x70, 0x72, 0x6F, 0x78, 0x79, 0x20, 0x61, 0x75, 0x74, 0x68, 0xA5, 0x5, 0xC,
		0x3, 0x50, 0x43, 0x42, 0xA6, 0x6, 0x4, 0x4, 0xDE, 0xAD, 0xBE, 0xFF,
	}
	ironResponseDER = []byte{
		0x30, 0x34, 0xA0, 0x4, 0x2, 0x2, 0xD, 0x3E, 0xA6, 0x6, 0x4, 0x4, 0xDE, 0xAD, 0xBE, 0xFF, 0xA7, 0x14, 0x30, 0x12,
		0x4, 0x4, 0xDE, 0xAD, 0xBE, 0xFF, 0x4, 0x4, 0xDE, 0xAD, 0xBE, 0xFF, 0x4, 0x4, 0xDE, 0xAD, 0xBE, 0xFF, 0xA9, 0xE,
		0xC, 0xC, 0x31, 0x39, 0x32, 0x2E, 0x31, 0x36, 0x38, 0x2E, 0x37, 0x2E, 0x39, 0x35,
	}
	ironHTTPErrorDER = []byte{
		0x30, 0x15, 0xA0, 0x4, 0x2, 0x2, 0xD, 0x3E, 0xA1, 0xD, 0x30, 0xB, 0xA0, 0x3, 0x2, 0x1, 0x1, 0xA1, 0x4, 0x2, 0x2,
		0x1, 0xF4,
	}
	ironTLSErrorDER = []byte{
		0x30, 0x14, 0xA0, 0x04, 0x02, 0x02, 0x0D, 0x3E, 0xA1, 0x0C, 0x30, 0x0A, 0xA0, 0x03, 0x02, 0x01, 0x01, 0xA3, 0x03,
		0x02, 0x01, 0x30,
	}
)

func TestPDUDecodesIronRDPsRequest(t *testing.T) {
	p, err := ParsePDU(ironRequestDER)
	if err != nil {
		t.Fatal(err)
	}
	want := &PDU{Version: Version1, Destination: "destination", ProxyAuth: "proxy auth", PreconnectionBlob: "PCB",
		X224: []byte{0xDE, 0xAD, 0xBE, 0xFF}}
	if !reflect.DeepEqual(p, want) {
		t.Errorf("decoded %+v, want %+v", p, want)
	}
}

func TestPDUEncodesWhatIronRDPDecodes(t *testing.T) {
	dead := []byte{0xDE, 0xAD, 0xBE, 0xFF}
	cases := map[string]struct {
		pdu  PDU
		want []byte
	}{
		"a response":    {PDU{X224: dead, ServerCertChain: [][]byte{dead, dead, dead}, ServerAddr: "192.168.7.95"}, ironResponseDER},
		"an HTTP error": {PDU{Error: Error{Code: ErrorGeneral, HTTPStatus: 500}}, ironHTTPErrorDER},
		"a TLS error":   {PDU{Error: Error{Code: ErrorGeneral, TLSAlert: 48}}, ironTLSErrorDER},
	}
	for name, tc := range cases {
		t.Run(name, func(t *testing.T) {
			got, err := tc.pdu.Marshal()
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(got, tc.want) {
				t.Errorf("encoded\n%s\nwant\n%s", hex.EncodeToString(got), hex.EncodeToString(tc.want))
			}
		})
	}
}

func TestPDULength(t *testing.T) {
	for i := range len(ironRequestDER) {
		n, err := PDULength(ironRequestDER[:i])
		if err != nil {
			t.Fatalf("%d bytes: %v", i, err)
		}
		// The length is known as soon as the header is there.
		if (i < 2 && n != 0) || (i >= 2 && n != len(ironRequestDER)) {
			t.Fatalf("%d bytes: length %d", i, n)
		}
	}
	long := append([]byte{0x30, 0x82, 0x01, 0x00}, make([]byte, 256)...)
	if n, err := PDULength(long[:3]); n != 0 || err != nil {
		t.Errorf("a long header cut short: %d %v", n, err)
	}
	if n, err := PDULength(long); n != 260 || err != nil {
		t.Errorf("a long header: %d %v", n, err)
	}
	for _, bad := range [][]byte{[]byte("GET / HTTP/1.1"), {0x30, 0x80}, {0x30, 0x85, 1, 2, 3, 4, 5}} {
		if _, err := PDULength(bad); err == nil {
			t.Errorf("% x: no error", bad)
		}
	}
}

func TestParsePDURefusesOtherVersionsAndTrailingBytes(t *testing.T) {
	other := bytes.Clone(ironRequestDER)
	other[7] = 0x3F // version 3391
	if _, err := ParsePDU(other); err == nil {
		t.Error("version 3391 accepted")
	}
	if _, err := ParsePDU(append(bytes.Clone(ironRequestDER), 0)); err == nil {
		t.Error("a trailing byte accepted")
	}
}
