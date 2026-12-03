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
//
// A bridge pod serves at most MaxSessions sessions at once. Each session
// leaves two Events on its VMI, when the tunnel opens and when it ends:
// the user, and at the end the duration and the bytes each way.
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

	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/guest"
)

// Subprotocol is the websocket subprotocol of the rdp subresource: the
// console offers it, and the gateway selects it.
const Subprotocol = "rdcleanpath.hangar.magesgate.com"

// DefaultPort is the guest's RDP port.
const DefaultPort = 3389

// DefaultMaxSessions is how many RDP sessions a bridge pod serves at once.
const DefaultMaxSessions = 64

// The reasons of the Events a session leaves on its VMI.
const (
	ReasonSessionStarted = "RDPSessionStarted"
	ReasonSessionEnded   = "RDPSessionEnded"
)

const (
	defaultDialTimeout      = 10 * time.Second
	defaultHandshakeTimeout = 20 * time.Second
	defaultPingInterval     = 30 * time.Second
	// maxRequest bounds the RDCleanPath request: a Connection Request and
	// a few short strings.
	maxRequest = 64 << 10
	// relayBuffer is the most the gateway reads from the guest, or copies
	// from a browser message, at once.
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
	// MaxSessions bounds the sessions open at once, from the upgrade to
	// the end; zero is DefaultMaxSessions. Above it the gateway refuses
	// with an RDCleanPath error: general, HTTP 429.
	MaxSessions int
	// Events records each session's start and end on its VMI; nil
	// records none.
	Events guest.Recorder
	// ProbeTimeout bounds the probe's connection and X.224 exchange; zero
	// is 5 s.
	ProbeTimeout time.Duration
	// ProbeTTL is how long a probe's answer is kept; zero is 30 s.
	ProbeTTL time.Duration
	// Clock times the sessions and the probe's answers; nil is the real
	// clock.
	Clock clock.PassiveClock

	probes probeCache

	once     sync.Once
	closing  chan struct{}
	stop     sync.Once
	sessions atomic.Int64
}

func (h *Handler) init() {
	h.once.Do(func() { h.closing = make(chan struct{}) })
}

func (h *Handler) now() time.Time {
	if h.Clock == nil {
		return time.Now()
	}
	return h.Clock.Now()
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
	limit := int64(h.MaxSessions)
	if limit <= 0 {
		limit = DefaultMaxSessions
	}
	// A connection above the limit does not count, and still gets its
	// answer: a browser never sees why a websocket handshake failed.
	full := h.sessions.Add(1) > limit
	if full {
		h.sessions.Add(-1)
	} else {
		defer h.sessions.Add(-1)
	}
	ws, err := guest.UpgradeWebsocket(w, r, Subprotocol)
	if err != nil {
		return
	}
	defer func() { _ = ws.Close() }()
	s := &session{
		h: h, ws: ws, call: call, start: h.now(), full: full, limit: limit,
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
	// full: the bridge already serves its most sessions, limit.
	full  bool
	limit int64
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
	// The start is recorded while the session runs, the end after it.
	recorded := make(chan struct{})
	go func() {
		defer close(recorded)
		s.record(ReasonSessionStarted, userName(s.call)+" opened a remote desktop session")
	}()
	e, up, down := s.relay(ctx, guestConn)
	<-recorded
	s.record(ReasonSessionEnded, fmt.Sprintf("the remote desktop session of %s ended after %s (%s): %s to the VM, %s from the VM",
		userName(s.call), s.h.now().Sub(s.start).Round(time.Second), e.event, bytesText(up), bytesText(down)))
}

// record records an Event on the VMI, if the handler records any.
func (s *session) record(reason, message string) {
	if s.h.Events != nil {
		s.h.Events.Record(s.call.Target, reason, message)
	}
}

// userName is the caller's name for an Event.
func userName(call guest.Call) string {
	if call.User == nil || call.User.GetName() == "" {
		return "an unknown user"
	}
	return fmt.Sprintf("user %q", call.User.GetName())
}

func bytesText(n int64) string {
	if n == 1 {
		return "1 byte"
	}
	return fmt.Sprintf("%d bytes", n)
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
	if s.full {
		return nil, PDU{}, refuse(Error{Code: ErrorGeneral, HTTPStatus: http.StatusTooManyRequests},
			fmt.Errorf("the guest bridge already serves %d RDP sessions, its most", s.limit))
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
	if err != nil {
		return nil, PDU{}, refuse(Error{Code: ErrorGeneral, HTTPStatus: http.StatusInternalServerError}, err)
	}
	// The rdp subresource serves running VMs only: a VM without an address is refused as such.
	switch ep.closed(true) {
	case "":
	case v1alpha1.RDPReasonDisabled:
		return nil, PDU{}, refuse(Error{Code: ErrorDisabled}, fmt.Errorf("RDP is off for the VM (mode %s)", ep.Mode))
	default:
		return nil, PDU{}, refuse(Error{Code: ErrorNoAddress}, errors.New("the VM reports no address on the cluster network"))
	}
	addr := ep.hostPort()
	s.log = s.log.WithValues("address", addr)
	tcp, cc, err := connectX224(ctx, addr, req.X224, orDefault(s.h.DialTimeout, defaultDialTimeout), handshake)
	if err != nil {
		return nil, PDU{}, x224Refusal(err)
	}
	ok := false
	defer func() {
		if !ok {
			_ = tcp.Close()
		}
	}()
	stop := context.AfterFunc(ctx, func() { _ = tcp.Close() })
	defer stop()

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

// x224Refusal is the RDCleanPath error of a failed connectX224.
func x224Refusal(err error) *refusal {
	var xe *x224Error
	if !errors.As(err, &xe) {
		return refuse(Error{Code: ErrorGeneral, HTTPStatus: http.StatusInternalServerError}, err)
	}
	switch xe.fault {
	case faultNotRDP:
		return refuse(Error{Code: ErrorNotRDP}, err)
	case faultNegotiation:
		// The client explains the failure code itself.
		return &refusal{answer: &PDU{Error: Error{Code: ErrorNegotiation}, X224: xe.confirm.Raw}, why: err}
	case faultNoTLS:
		return refuse(Error{Code: ErrorNoTLS}, err)
	}
	return refuse(unreachable(err), err)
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

// end is why a session ended: in the log (why, with the error), in its
// Event (event), and in the close frame to the browser (code and text;
// none when the browser is gone).
type end struct {
	why, event string
	code       int
	text       string
}

const (
	browserLeft = "the browser disconnected"
	guestClosed = "the VM closed the connection"
	guestFailed = "the connection to the VM failed"
)

// guestEnd is the end of a session whose connection to the guest failed
// with err. Windows often resets the connection when the user disconnects,
// so a reset is the guest closing it, as an orderly close is. After a reset
// only one of the reader and the writer gets ECONNRESET: the other gets EOF
// or EPIPE.
func guestEnd(doing string, err error) end {
	if errors.Is(err, io.EOF) {
		return end{why: "the guest closed the connection", event: guestClosed, code: websocket.CloseNormalClosure}
	}
	if hungUp(err) {
		return end{why: "the guest reset the connection", event: guestClosed, code: websocket.CloseNormalClosure}
	}
	return end{why: doing + " the guest: " + err.Error(), event: guestFailed,
		code: websocket.CloseInternalServerErr, text: guestFailed}
}

// relay copies plaintext RDP both ways until either side ends, or the
// bridge stops. It returns why, and the bytes sent to the guest and
// received from it.
func (s *session) relay(ctx context.Context, conn *tls.Conn) (e end, up, down int64) {
	// IronRDP sends a virtual channel's whole answer in one message: a
	// shared folder's answer to a read of several megabytes is one message
	// of that size. Messages are copied to the guest as they arrive, never
	// held whole, so they need no size limit.
	s.ws.SetReadLimit(0)
	var toGuest, fromGuest atomic.Int64
	ended := make(chan end, 3)

	go func() { // browser to guest
		b := make([]byte, relayBuffer)
		for {
			kind, msg, err := s.ws.NextReader()
			if err != nil {
				ended <- end{why: "the browser left: " + err.Error(), event: browserLeft}
				return
			}
			if kind != websocket.BinaryMessage {
				ended <- end{why: "the browser sent text", event: "the browser sent something that is not RDP",
					code: websocket.CloseUnsupportedData, text: "RDP is binary"}
				return
			}
			n, err := io.CopyBuffer(writerOnly{conn}, msg, b)
			toGuest.Add(n)
			if err != nil {
				var werr guestWriteError
				if errors.As(err, &werr) {
					ended <- guestEnd("writing to", werr)
				} else {
					ended <- end{why: "the browser left: " + err.Error(), event: browserLeft}
				}
				return
			}
		}
	}()
	go func() { // guest to browser
		b := make([]byte, relayBuffer)
		for {
			n, err := conn.Read(b)
			if n > 0 {
				fromGuest.Add(int64(n))
				if werr := s.ws.WriteMessage(websocket.BinaryMessage, b[:n]); werr != nil {
					ended <- end{why: "writing to the browser: " + werr.Error(), event: browserLeft}
					return
				}
			}
			if err != nil {
				ended <- guestEnd("reading from", err)
				return
			}
		}
	}()

	ping := time.NewTicker(orDefault(s.h.PingInterval, defaultPingInterval))
	defer ping.Stop()
wait:
	for {
		select {
		case e = <-ended:
			break wait
		case <-ctx.Done():
			e = end{why: "the guest bridge is stopping", event: "the guest bridge stopped",
				code: websocket.CloseGoingAway, text: "the guest bridge is stopping"}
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
	up, down = toGuest.Load(), fromGuest.Load()
	s.log.Info("An RDP session ended", "reason", e.why, "duration", s.h.now().Sub(s.start).Round(time.Second).String(),
		"bytesToGuest", up, "bytesFromGuest", down)
	return e, up, down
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

// writerOnly writes to the guest for io.CopyBuffer, hiding the TLS
// connection's ReadFrom so the copy goes through the buffer, and marks
// its errors so the relay tells a failed write to the guest from a
// browser that left mid-message.
type writerOnly struct{ conn io.Writer }

func (w writerOnly) Write(p []byte) (int, error) {
	n, err := w.conn.Write(p)
	if err != nil {
		return n, guestWriteError{err}
	}
	return n, nil
}

// guestWriteError is a failed write to the guest.
type guestWriteError struct{ err error }

func (e guestWriteError) Error() string { return e.err.Error() }
func (e guestWriteError) Unwrap() error { return e.err }
