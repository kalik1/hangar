package guest

import (
	"net/http"

	"github.com/gorilla/websocket"
	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
)

// UpgradeWebsocket answers the websocket handshake of a call to a websocket
// subresource (v1alpha1.Subresource.Websocket) and returns the session's
// connection. A handshake it cannot take is answered with a Status and an
// error is returned; the handler then has nothing more to write.
//
// protocols are the subprotocols the subresource speaks, by preference: the
// first one the client offers is selected. Browsers fail a handshake that
// offered protocols and got none back, and Headlamp's streams always offer
// some.
//
// There is no Origin check, as for KubeVirt's vnc and console: a call
// reaches the bridge only through the API server, which authenticated and
// authorized the caller, and the bridge's own SubjectAccessReview has
// allowed it before the handler runs.
//
// The call is long-running: neither the API server's request timeout nor
// the bridge's applies, and the request's context ends only when the
// handler returns. After the upgrade, a client that goes away shows as a
// read or write error on the connection. The handler owns the connection
// and closes it.
func UpgradeWebsocket(w http.ResponseWriter, r *http.Request, protocols ...string) (*websocket.Conn, error) {
	u := websocket.Upgrader{
		ReadBufferSize:  32 << 10,
		WriteBufferSize: 32 << 10,
		Subprotocols:    protocols,
		CheckOrigin:     func(*http.Request) bool { return true },
		Error:           writeHandshakeError,
	}
	return u.Upgrade(w, r, nil)
}

// writeHandshakeError writes a refused handshake as a Status, as every
// other answer of the bridge.
func writeHandshakeError(w http.ResponseWriter, _ *http.Request, code int, reason error) {
	status := metav1.Status{Status: metav1.StatusFailure, Code: int32(code), Message: reason.Error()}
	switch code {
	case http.StatusBadRequest:
		status.Reason = metav1.StatusReasonBadRequest
	case http.StatusMethodNotAllowed:
		status.Reason = metav1.StatusReasonMethodNotAllowed
	case http.StatusForbidden:
		status.Reason = metav1.StatusReasonForbidden
	default:
		status.Reason = metav1.StatusReasonInternalError
	}
	WriteError(w, &apierrors.StatusError{ErrStatus: status})
}
