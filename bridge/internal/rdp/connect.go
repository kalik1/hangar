package rdp

import (
	"context"
	"errors"
	"fmt"
	"net"
	"syscall"
	"time"
)

// x224Fault is how reaching a guest's RDP server failed.
type x224Fault int

const (
	// faultUnreachable: the connection failed, or the server did not
	// answer in time.
	faultUnreachable x224Fault = iota
	// faultNotRDP: something answered, but not as an RDP server (or it
	// closed the connection).
	faultNotRDP
	// faultNegotiation: the server refuses the protocols asked for
	// (RDP_NEG_FAILURE).
	faultNegotiation
	// faultNoTLS: the server offers standard RDP security only.
	faultNoTLS
)

// x224Error is why connectX224 did not reach an RDP server the console
// can use.
type x224Error struct {
	fault x224Fault
	err   error
	// confirm is the server's Connection Confirm, when it sent one.
	confirm ConnectionConfirm
}

func (e *x224Error) Error() string { return e.err.Error() }
func (e *x224Error) Unwrap() error { return e.err }

// connectX224 is the first step of every connection to a guest's RDP
// server, the gateway's and the probe's: TCP to addr within dialTimeout,
// then the X.224 Connection Request cr and the server's Connection Confirm
// within exchangeTimeout (and ctx's deadline). The server must negotiate
// TLS or NLA: the console has no standard RDP security. On success the
// connection is open, with the deadline still set, and closes when ctx
// ends before it is returned; otherwise it is closed and the error is an
// *x224Error.
func connectX224(ctx context.Context, addr string, cr []byte, dialTimeout, exchangeTimeout time.Duration) (net.Conn, ConnectionConfirm, error) {
	dialCtx, cancel := context.WithTimeout(ctx, dialTimeout)
	defer cancel()
	conn, err := (&net.Dialer{}).DialContext(dialCtx, "tcp", addr)
	if err != nil {
		return nil, ConnectionConfirm{}, &x224Error{fault: faultUnreachable, err: fmt.Errorf("connecting to %s: %w", addr, err)}
	}
	stop := context.AfterFunc(ctx, func() { _ = conn.Close() })
	defer stop()

	deadline := time.Now().Add(exchangeTimeout)
	if d, ok := ctx.Deadline(); ok && d.Before(deadline) {
		deadline = d
	}
	_ = conn.SetDeadline(deadline)
	_, err = conn.Write(cr)
	var cc ConnectionConfirm
	if err == nil {
		cc, err = ReadConnectionConfirm(conn)
	}
	fail := func(f x224Fault, err error) (net.Conn, ConnectionConfirm, error) {
		_ = conn.Close()
		return nil, cc, &x224Error{fault: f, err: err, confirm: cc}
	}
	switch {
	case errors.Is(err, ErrNotRDP), hungUp(err):
		// Something took the connection, then closed it or answered
		// something else.
		return fail(faultNotRDP, fmt.Errorf("the X.224 exchange: %w", err))
	case err != nil && ctx.Err() != nil:
		// Closed above because ctx ended, which may come before the
		// connection's own deadline: a timeout, not a refusal.
		return fail(faultUnreachable, fmt.Errorf("reading the Connection Confirm: %w", ctx.Err()))
	case err != nil:
		return fail(faultUnreachable, fmt.Errorf("reading the Connection Confirm: %w", err))
	case cc.Failure:
		return fail(faultNegotiation, fmt.Errorf("the server refuses the protocols asked for (RDP_NEG_FAILURE %d)", cc.FailureCode))
	case !cc.Negotiated || cc.Selected == ProtocolRDP:
		return fail(faultNoTLS, errors.New("the server offers standard RDP security only, without TLS"))
	}
	return conn, cc, nil
}

// hungUp reports whether err is the peer closing the connection.
func hungUp(err error) bool {
	return errors.Is(err, syscall.ECONNRESET) || errors.Is(err, syscall.EPIPE)
}
