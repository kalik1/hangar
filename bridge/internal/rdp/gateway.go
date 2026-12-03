// Package rdp is the guest bridge's RDP gateway: the rdp subresource, a
// websocket that carries IronRDP's RDCleanPath protocol from the browser
// to the guest's RDP server, and the rdpprobe subresource, which tells
// whether the guest answers RDP (probe.go).
//
// Both honour the VM's RDP settings, annotations of its VirtualMachine
// (settings.go): RDP on, off, or automatic (on for Windows guests), and
// the port. With RDP off the bridge never connects to the VM.
//
// The browser sends its X.224 Connection Request in an RDCleanPath
// request. The gateway dials the VM's own address and RDP port (never the
// destination the client names), forwards the request, and opens the
// tunnel only after a valid X.224 Connection Confirm: it does the TLS
// handshake with the guest itself (TLS 1.2 at most: Windows 11 25H2 ends
// TLS 1.3 sessions with an "internal error" alert before CredSSP), answers
// with the Connection Confirm and the guest's certificate chain, then
// relays plaintext RDP between the websocket and the TLS connection.
// CredSSP (NLA) runs between the browser and the guest: the gateway never
// sees the user's credentials, and it logs no session content.
//
// The guest's certificate is accepted as it is: the browser to bridge leg
// is authenticated by Kubernetes, the bridge to guest leg stays in the
// cluster network. Its SHA-256 fingerprint is logged for each session.
package rdp

import (
	"context"
	"crypto/sha256"
	"crypto/tls"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"os"
	"reflect"
	"sync"
	"sync/atomic"
	"syscall"
	"time"

	"github.com/gorilla/websocket"
	"k8s.io/client-go/dynamic"
	"k8s.io/klog/v2"
	"k8s.io/utils/clock"

	"github.com/kalik1/hangar/bridge/internal/guest"
)

// Subprotocol is the websocket subprotocol of the rdp subresource: the
// console offers it, and the gateway selects it.
const Subprotocol = "rdcleanpath.hangar.magesgate.com"

// DefaultPort is the guest's RDP port.
const DefaultPort = 3389

const (
	defaultDialTimeout      = 10 * time.Second
	defaultHandshakeTimeout = 20 * time.Second
	defaultPingInterval     = 30 * time.Second
	// maxRequest bounds the RDCleanPath request: a Connection Request and
	// a few short strings.
	maxRequest = 64 << 10
	// maxMessage bounds a websocket message of the session.
	maxMessage = 1 << 20
	// relayBuffer is the most the gateway reads from the guest at once.
	relayBuffer = 64 << 10
)

// Handler serves the rdp subresource, and rdpprobe (Probe). It needs VMs.
type Handler struct {
	// VMs reads KubeVirt's VirtualMachines and their instances, where each
	// VM's RDP settings are (endpointOf).
	VMs dynamic.Interface
	// Port is the RDP port of a VM whose rdp-port annotation names none;
	// zero is DefaultPort. Only tests change it.
	Port int
	// DialTimeout bounds the TCP connection to the guest; zero is 10 s.
	DialTimeout time.Duration
	// HandshakeTimeout bounds each step before the tunnel opens: the
	// client's request, then the X.224 exchange and the TLS handshake with
	// the guest. Zero is 20 s.
	HandshakeTimeout time.Duration
	// PingInterval is how often the gateway pings the browser, so that an
	// idle session is not cut by a proxy on the way; zero is 30 s.
	PingInterval time.Duration
	// ProbeTimeout bounds the probe's connection and X.224 exchange; zero
	// is 5 s.
	ProbeTimeout time.Duration
	// ProbeTTL is how long a probe's answer is kept; zero is 30 s.
	ProbeTTL time.Duration
	// Clock is the probe's clock; nil is the real one.
	Clock clock.PassiveClock

	probes probeCache

	once    sync.Once
	closing chan struct{}
	stop    sync.Once
}

func (h *Handler) init() {
	h.once.Do(func() { h.closing = make(chan struct{}) })
}

// Close ends every session, as the bridge stops.
func (h *Handler) Close() {
	h.init()
	h.stop.Do(func() { close(h.closing) })
}

func orDefault(d, def time.Duration) time.Duration {
	if d <= 0 {
		return def
	}
	return d
}

// ServeGuest runs one RDP session.
func (h *Handler) ServeGuest(w http.ResponseWriter, r *http.Request, call guest.Call) {
	h.init()
	ws, err := guest.UpgradeWebsocket(w, r, Subprotocol)
	if err != nil {
		return
	}
	defer func() { _ = ws.Close() }()
	s := &session{
		h: h, ws: ws, call: call, start: time.Now(),
		log: klog.Background().WithValues("vmi", call.Target.String(), "user", call.User.GetName()),
	}
	s.run()
}

type session struct {
	h     *Handler
	ws    *websocket.Conn
	call  guest.Call
	start time.Time
	log   klog.Logger
}

// refusal is why a session does not open, and the RDCleanPath error that
// tells the client; nil when the client is gone.
type refusal struct {
	answer *PDU
	why    error
}

func refuse(e Error, why error) *refusal { return &refusal{answer: &PDU{Error: e}, why: why} }

func (s *session) run() {
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	go func() {
		select {
		case <-s.h.closing:
			cancel()
		case <-ctx.Done():
		}
	}()

	guestConn, answer, ref := s.open(ctx)
	if ref != nil {
		if ref.answer == nil {
			s.log.Info("An RDP connection ended before it opened", "reason", ref.why.Error())
			return
		}
		s.log.Info("An RDP connection was refused", "reason", ref.why.Error(), "code", ref.answer.Error.Code)
		if s.send(*ref.answer) {
			s.close(websocket.CloseNormalClosure, "")
		}
		return
	}
	defer func() { _ = guestConn.Close() }()
	if !s.send(answer) {
		return
	}
	s.relay(ctx, guestConn)
}

// open reads the client's request and connects to the guest: TCP, X.224,
// then TLS. It returns the TLS connection and the answer for the client,
// or why it refuses.
func (s *session) open(ctx context.Context) (*tls.Conn, PDU, *refusal) {
	handshake := orDefault(s.h.HandshakeTimeout, defaultHandshakeTimeout)
	req, ref := s.readRequest(ctx, handshake)
	if ref != nil {
		return nil, PDU{}, ref
	}
	if len(req.X224) == 0 {
		return nil, PDU{}, refuse(Error{Code: ErrorGeneral, HTTPStatus: http.StatusNotImplemented},
			errors.New("a request without a Connection Request (VMConnect) is not supported"))
	}
	if req.PreconnectionBlob != "" {
		return nil, PDU{}, refuse(Error{Code: ErrorGeneral, HTTPStatus: http.StatusNotImplemented},
			errors.New("preconnection blobs are not supported"))
	}
	if _, err := ParseConnectionRequest(req.X224); err != nil {
		return nil, PDU{}, refuse(Error{Code: ErrorGeneral, HTTPStatus: http.StatusBadRequest}, err)
	}

	// Where the VM's settings say, never the destination the client names.
	readCtx, cancelRead := context.WithTimeout(ctx, handshake)
	ep, err := s.h.endpointOf(readCtx, s.call.Target)
	cancelRead()
	switch {
	case err != nil:
		return nil, PDU{}, refuse(Error{Code: ErrorGeneral, HTTPStatus: http.StatusInternalServerError}, err)
	case !ep.Enabled:
		return nil, PDU{}, refuse(Error{Code: ErrorDisabled}, fmt.Errorf("RDP is off for the VM (mode %s)", ep.Mode))
	case ep.Address == "":
		return nil, PDU{}, refuse(Error{Code: ErrorNoAddress}, errors.New("the VM reports no address on the cluster network"))
	}
	addr := ep.hostPort()
	s.log = s.log.WithValues("address", addr)
	dialCtx, cancelDial := context.WithTimeout(ctx, orDefault(s.h.DialTimeout, defaultDialTimeout))
	defer cancelDial()
	tcp, err := (&net.Dialer{}).DialContext(dialCtx, "tcp", addr)
	if err != nil {
		return nil, PDU{}, refuse(unreachable(err), fmt.Errorf("connecting to %s: %w", addr, err))
	}
	ok := false
	defer func() {
		if !ok {
			_ = tcp.Close()
		}
	}()
	stop := context.AfterFunc(ctx, func() { _ = tcp.Close() })
	defer stop()

	_ = tcp.SetDeadline(time.Now().Add(handshake))
	_, err = tcp.Write(req.X224)
	var cc ConnectionConfirm
	if err == nil {
		cc, err = ReadConnectionConfirm(tcp)
	}
	switch {
	case errors.Is(err, ErrNotRDP), hungUp(err):
		// Something took the connection, then closed it or answered
		// something else.
		return nil, PDU{}, refuse(Error{Code: ErrorNotRDP}, fmt.Errorf("the X.224 exchange: %w", err))
	case err != nil:
		return nil, PDU{}, refuse(unreachable(err), fmt.Errorf("reading the Connection Confirm: %w", err))
	case cc.Failure:
		// The client explains the failure code itself.
		return nil, PDU{}, &refusal{
			answer: &PDU{Error: Error{Code: ErrorNegotiation}, X224: cc.Raw},
			why:    fmt.Errorf("the server refuses the protocols asked for (RDP_NEG_FAILURE %d)", cc.FailureCode),
		}
	case !cc.Negotiated || cc.Selected == ProtocolRDP:
		return nil, PDU{}, refuse(Error{Code: ErrorNoTLS}, errors.New("the server offers standard RDP security only, without TLS"))
	}

	conn := tls.Client(tcp, &tls.Config{
		// The browser gets the chain and binds CredSSP to the guest's key;
		// see the package documentation.
		InsecureSkipVerify: true, //nolint:gosec // G402: the guest's certificate is self-signed
		MinVersion:         tls.VersionTLS12,
		MaxVersion:         tls.VersionTLS12,
	})
	if err := conn.HandshakeContext(ctx); err != nil {
		e := Error{Code: ErrorTLSHandshake}
		if a, ok := alertCode(err); ok {
			e.TLSAlert = int64(a)
		}
		return nil, PDU{}, refuse(e, fmt.Errorf("TLS with the guest: %w", err))
	}
	_ = tcp.SetDeadline(time.Time{})
	state := conn.ConnectionState()
	chain := make([][]byte, 0, len(state.PeerCertificates))
	for _, c := range state.PeerCertificates {
		chain = append(chain, c.Raw)
	}
	if len(chain) == 0 {
		return nil, PDU{}, refuse(Error{Code: ErrorTLSHandshake}, errors.New("the guest sent no certificate"))
	}
	sum := sha256.Sum256(chain[0])
	s.log.Info("An RDP session started", "tls", tls.VersionName(state.Version),
		"cipher", tls.CipherSuiteName(state.CipherSuite), "certificateSHA256", hex.EncodeToString(sum[:]),
		"certificateSubject", state.PeerCertificates[0].Subject.String())
	ok = true
	return conn, PDU{X224: cc.Raw, ServerCertChain: chain, ServerAddr: addr}, nil
}

// readRequest reads the client's RDCleanPath request, which may come in
// several messages, and nothing after it.
func (s *session) readRequest(ctx context.Context, timeout time.Duration) (*PDU, *refusal) {
	bad := func(err error) (*PDU, *refusal) {
		return nil, refuse(Error{Code: ErrorGeneral, HTTPStatus: http.StatusBadRequest}, err)
	}
	stop := context.AfterFunc(ctx, func() { _ = s.ws.Close() })
	defer stop()
	s.ws.SetReadLimit(maxRequest)
	_ = s.ws.SetReadDeadline(time.Now().Add(timeout))
	defer func() { _ = s.ws.SetReadDeadline(time.Time{}) }()
	var buf []byte
	for {
		n, err := PDULength(buf)
		if err != nil {
			return bad(err)
		}
		if n > maxRequest {
			return bad(fmt.Errorf("a request of %d bytes", n))
		}
		if n > 0 && len(buf) >= n {
			if len(buf) > n {
				return bad(fmt.Errorf("%d bytes after the request", len(buf)-n))
			}
			p, err := ParsePDU(buf)
			if err != nil {
				return bad(err)
			}
			return p, nil
		}
		kind, msg, err := s.ws.ReadMessage()
		if err != nil {
			return nil, &refusal{why: fmt.Errorf("reading the request: %w", err)}
		}
		if kind != websocket.BinaryMessage {
			return bad(errors.New("a text message"))
		}
		buf = append(buf, msg...)
	}
}

// send writes one RDCleanPath PDU.
func (s *session) send(p PDU) bool {
	b, err := p.Marshal()
	if err != nil {
		s.log.Error(err, "Encoding an RDCleanPath answer")
		return false
	}
	return s.ws.WriteMessage(websocket.BinaryMessage, b) == nil
}

func (s *session) close(code int, reason string) {
	_ = s.ws.WriteControl(websocket.CloseMessage, websocket.FormatCloseMessage(code, reason), time.Now().Add(time.Second))
}

// relay copies plaintext RDP both ways until either side ends, or the
// bridge stops.
func (s *session) relay(ctx context.Context, conn *tls.Conn) {
	s.ws.SetReadLimit(maxMessage)
	var up, down atomic.Int64
	type end struct {
		why  string
		code int
		text string
	}
	ended := make(chan end, 3)

	go func() { // browser to guest
		for {
			kind, msg, err := s.ws.ReadMessage()
			if err != nil {
				ended <- end{why: "the browser left: " + err.Error()}
				return
			}
			if kind != websocket.BinaryMessage {
				ended <- end{why: "the browser sent text", code: websocket.CloseUnsupportedData, text: "RDP is binary"}
				return
			}
			up.Add(int64(len(msg)))
			if _, err := conn.Write(msg); err != nil {
				ended <- end{why: "writing to the guest: " + err.Error(), code: websocket.CloseInternalServerErr,
					text: "the connection to the VM failed"}
				return
			}
		}
	}()
	go func() { // guest to browser
		b := make([]byte, relayBuffer)
		for {
			n, err := conn.Read(b)
			if n > 0 {
				down.Add(int64(n))
				if werr := s.ws.WriteMessage(websocket.BinaryMessage, b[:n]); werr != nil {
					ended <- end{why: "writing to the browser: " + werr.Error()}
					return
				}
			}
			if err != nil {
				if errors.Is(err, io.EOF) {
					ended <- end{why: "the guest closed the connection", code: websocket.CloseNormalClosure}
				} else {
					ended <- end{why: "reading from the guest: " + err.Error(), code: websocket.CloseInternalServerErr,
						text: "the connection to the VM failed"}
				}
				return
			}
		}
	}()

	ping := time.NewTicker(orDefault(s.h.PingInterval, defaultPingInterval))
	defer ping.Stop()
	var e end
wait:
	for {
		select {
		case e = <-ended:
			break wait
		case <-ctx.Done():
			e = end{why: "the guest bridge is stopping", code: websocket.CloseGoingAway, text: "the guest bridge is stopping"}
			break wait
		case <-ping.C:
			_ = s.ws.WriteControl(websocket.PingMessage, nil, time.Now().Add(5*time.Second))
		}
	}
	if e.code != 0 {
		s.close(e.code, e.text)
	}
	_ = conn.Close()
	_ = s.ws.Close()
	s.log.Info("An RDP session ended", "reason", e.why, "duration", time.Since(s.start).Round(time.Second).String(),
		"bytesToGuest", up.Load(), "bytesFromGuest", down.Load())
}

// unreachable is the RDCleanPath error of a guest the gateway cannot
// reach, with the Windows socket error IronRDP explains.
func unreachable(err error) Error {
	e := Error{Code: ErrorTargetUnreachable}
	var ne net.Error
	switch {
	case errors.Is(err, syscall.ECONNREFUSED):
		e.WSAError = WSARefused
	case errors.Is(err, os.ErrDeadlineExceeded), errors.Is(err, context.DeadlineExceeded), errors.As(err, &ne) && ne.Timeout():
		e.WSAError = WSATimedOut
	case errors.Is(err, syscall.EHOSTUNREACH), errors.Is(err, syscall.ENETUNREACH):
		e.WSAError = WSAHostUnreach
	}
	return e
}

// hungUp reports whether err is the peer closing the connection.
func hungUp(err error) bool {
	return errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE)
}

// alertCode returns the TLS alert in err: one the guest sent ("remote
// error"), whose type crypto/tls does not export, or one this side sent.
func alertCode(err error) (uint8, bool) {
	var op *net.OpError
	if errors.As(err, &op) && op.Op == "remote error" && op.Err != nil {
		if v := reflect.ValueOf(op.Err); v.Kind() == reflect.Uint8 {
			return uint8(v.Uint()), true
		}
	}
	var a tls.AlertError
	if errors.As(err, &a) {
		return uint8(a), true
	}
	return 0, false
}
