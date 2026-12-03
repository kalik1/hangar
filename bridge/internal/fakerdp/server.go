// Package fakerdp is a stand-in for a guest's RDP server, for tests: a TCP
// listener that answers the X.224 Connection Request like Windows, does
// TLS (up to 1.3 unless told otherwise) with a certificate chain of its
// own, then echoes what the client sends, or plays a test's script. It can
// also stall, answer something that is not RDP, refuse every protocol, or
// offer standard RDP security only. Each connection is recorded.
package fakerdp

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/tls"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/binary"
	"errors"
	"io"
	"math/big"
	"net"
	"sync"
	"time"

	"github.com/kalik1/hangar/bridge/internal/rdp"
)

// Behaviour is how the server answers a connection.
type Behaviour int

const (
	// RDP answers like Windows: the Connection Confirm selects the best
	// protocol the client asks for (HYBRID_EX, HYBRID, then SSL), TLS
	// follows, then the session (Config.Session; an echo by default).
	RDP Behaviour = iota
	// Silent accepts the connection and never answers.
	Silent
	// NotRDP answers with an SSH server's banner and closes.
	NotRDP
	// Refuse answers RDP_NEG_FAILURE with Config.FailureCode.
	Refuse
	// StandardSecurity selects standard RDP security, without TLS.
	StandardSecurity
	// Hangup closes the connection as soon as it is accepted.
	Hangup
)

// Config configures a Server.
type Config struct {
	// Address is where the server listens; empty is a free port on
	// 127.0.0.1.
	Address   string
	Behaviour Behaviour
	// MinTLSVersion and MaxTLSVersion bound the TLS versions the server
	// takes; zero is TLS 1.2 to 1.3, as Windows 11.
	MinTLSVersion, MaxTLSVersion uint16
	// FailureCode is RDP_NEG_FAILURE's code with Refuse; zero is 5,
	// HYBRID_REQUIRED_BY_SERVER.
	FailureCode uint32
	// Select is the protocol the Connection Confirm selects with RDP, such
	// as rdp.ProtocolSSL (xrdp with TLS, without NLA); zero is the best
	// the client asks for.
	Select uint32
	// Session runs the session over the TLS connection with RDP; nil
	// echoes every byte back until the client closes.
	Session func(net.Conn)
}

// Conn is what the server saw of one connection.
type Conn struct {
	// Request is the X.224 Connection Request, as received.
	Request []byte
	// Confirm is the Connection Confirm the server sent.
	Confirm []byte
	// TLSVersion is the TLS version negotiated; zero without TLS.
	TLSVersion uint16
}

// Server is a fake RDP server, on 127.0.0.1 unless told otherwise.
type Server struct {
	cfg  Config
	ln   net.Listener
	cert tls.Certificate
	// Chain is the server's certificate chain, DER, leaf first: a leaf
	// for "fake-rdp-guest" and the CA that signed it.
	Chain [][]byte

	mu    sync.Mutex
	conns []Conn
	open  map[net.Conn]struct{}
	wg    sync.WaitGroup
}

// Start starts a server.
func Start(cfg Config) (*Server, error) {
	cert, chain, err := certificate()
	if err != nil {
		return nil, err
	}
	addr := cfg.Address
	if addr == "" {
		addr = "127.0.0.1:0"
	}
	ln, err := net.Listen("tcp", addr)
	if err != nil {
		return nil, err
	}
	s := &Server{cfg: cfg, ln: ln, cert: cert, Chain: chain, open: map[net.Conn]struct{}{}}
	s.wg.Add(1)
	go s.serve()
	return s, nil
}

// Host is the server's IP.
func (s *Server) Host() string { return s.ln.Addr().(*net.TCPAddr).IP.String() }

// Port is the server's port.
func (s *Server) Port() int { return s.ln.Addr().(*net.TCPAddr).Port }

// Addr is host:port.
func (s *Server) Addr() string { return s.ln.Addr().String() }

// Conns returns what the server saw of the connections so far, in the
// order they came.
func (s *Server) Conns() []Conn {
	s.mu.Lock()
	defer s.mu.Unlock()
	return append([]Conn(nil), s.conns...)
}

// Close stops the server and closes its connections.
func (s *Server) Close() {
	_ = s.ln.Close()
	s.mu.Lock()
	for c := range s.open {
		_ = c.Close()
	}
	s.mu.Unlock()
	s.wg.Wait()
}

// ClosedPort returns a port on 127.0.0.1 where nothing listens: a
// connection there is refused.
func ClosedPort() (int, error) {
	ln, err := net.Listen("tcp", "127.0.0.1:0")
	if err != nil {
		return 0, err
	}
	port := ln.Addr().(*net.TCPAddr).Port
	return port, ln.Close()
}

func (s *Server) serve() {
	defer s.wg.Done()
	for {
		c, err := s.ln.Accept()
		if err != nil {
			return
		}
		s.mu.Lock()
		s.open[c] = struct{}{}
		i := len(s.conns)
		s.conns = append(s.conns, Conn{})
		s.mu.Unlock()
		s.wg.Add(1)
		go func() {
			defer s.wg.Done()
			defer func() {
				_ = c.Close()
				s.mu.Lock()
				delete(s.open, c)
				s.mu.Unlock()
			}()
			s.handle(c, i)
		}()
	}
}

func (s *Server) record(i int, f func(*Conn)) {
	s.mu.Lock()
	f(&s.conns[i])
	s.mu.Unlock()
}

func (s *Server) handle(c net.Conn, i int) {
	switch s.cfg.Behaviour {
	case Hangup:
		return
	case NotRDP:
		_, _ = c.Write([]byte("SSH-2.0-OpenSSH_9.6\r\n"))
		return
	}
	req, err := readTPKT(c)
	if err != nil {
		return
	}
	s.record(i, func(k *Conn) { k.Request = req })
	if s.cfg.Behaviour == Silent {
		_, _ = io.Copy(io.Discard, c)
		return
	}
	requested, err := rdp.ParseConnectionRequest(req)
	if err != nil {
		return
	}
	var confirm []byte
	switch s.cfg.Behaviour {
	case Refuse:
		code := s.cfg.FailureCode
		if code == 0 {
			code = 5
		}
		confirm = connectionConfirm(3, code)
	case StandardSecurity:
		confirm = connectionConfirm(2, rdp.ProtocolRDP)
	default:
		selected := s.cfg.Select
		if selected == 0 {
			selected = choose(requested)
		}
		confirm = connectionConfirm(2, selected)
	}
	s.record(i, func(k *Conn) { k.Confirm = confirm })
	if _, err := c.Write(confirm); err != nil || s.cfg.Behaviour != RDP {
		return
	}
	minVersion, maxVersion := s.cfg.MinTLSVersion, s.cfg.MaxTLSVersion
	if minVersion == 0 {
		minVersion = tls.VersionTLS12
	}
	if maxVersion == 0 {
		maxVersion = tls.VersionTLS13
	}
	tc := tls.Server(c, &tls.Config{Certificates: []tls.Certificate{s.cert}, MinVersion: minVersion, MaxVersion: maxVersion})
	_ = tc.SetDeadline(time.Now().Add(10 * time.Second))
	if err := tc.Handshake(); err != nil {
		return
	}
	_ = tc.SetDeadline(time.Time{})
	s.record(i, func(k *Conn) { k.TLSVersion = tc.ConnectionState().Version })
	if s.cfg.Session != nil {
		s.cfg.Session(tc)
		return
	}
	_, _ = io.Copy(tc, tc)
}

// choose picks the protocol Windows with NLA would.
func choose(requested uint32) uint32 {
	for _, p := range []uint32{rdp.ProtocolHybridEx, rdp.ProtocolHybrid, rdp.ProtocolSSL} {
		if requested&p != 0 {
			return p
		}
	}
	return rdp.ProtocolRDP
}

// connectionConfirm builds an X.224 Connection Confirm with RDP_NEG_RSP
// (typ 2) or RDP_NEG_FAILURE (typ 3).
func connectionConfirm(typ byte, value uint32) []byte {
	b := []byte{3, 0, 0, 19, 14, 0xd0, 0, 0, 0x12, 0x34, 0, typ, 0x1f, 8, 0, 0, 0, 0, 0}
	if typ == 3 {
		b[12] = 0
	}
	binary.LittleEndian.PutUint32(b[15:], value)
	return b
}

func readTPKT(r io.Reader) ([]byte, error) {
	head := make([]byte, 4)
	if _, err := io.ReadFull(r, head); err != nil {
		return nil, err
	}
	n := int(binary.BigEndian.Uint16(head[2:]))
	if head[0] != 3 || n < 4 {
		return nil, errors.New("not TPKT")
	}
	b := make([]byte, n)
	copy(b, head)
	_, err := io.ReadFull(r, b[4:])
	return b, err
}

// certificate makes a CA and a leaf it signs.
func certificate() (tls.Certificate, [][]byte, error) {
	now := time.Now()
	caKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	caTmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "fake-rdp-ca"},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	caDER, err := x509.CreateCertificate(rand.Reader, caTmpl, caTmpl, caKey.Public(), caKey)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	ca, err := x509.ParseCertificate(caDER)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(2), Subject: pkix.Name{CommonName: "fake-rdp-guest"},
		NotBefore: now.Add(-time.Hour), NotAfter: now.Add(time.Hour),
		KeyUsage: x509.KeyUsageDigitalSignature, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, ca, key.Public(), caKey)
	if err != nil {
		return tls.Certificate{}, nil, err
	}
	chain := [][]byte{der, caDER}
	return tls.Certificate{Certificate: chain, PrivateKey: key}, chain, nil
}
