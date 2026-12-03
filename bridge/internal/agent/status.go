package agent

import (
	"errors"
	"net/http"
	"time"

	apierrors "k8s.io/apimachinery/pkg/api/errors"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
)

// causeCodes are the HTTP status and the Status reason of each cause.
var causeCodes = map[string]struct {
	code   int32
	reason metav1.StatusReason
}{
	v1alpha1.CauseBlocked:            {http.StatusForbidden, metav1.StatusReasonForbidden},
	v1alpha1.CausePermissionDenied:   {http.StatusForbidden, metav1.StatusReasonForbidden},
	v1alpha1.CauseDeniedByPolicy:     {http.StatusForbidden, metav1.StatusReasonForbidden},
	v1alpha1.CauseReadOnly:           {http.StatusForbidden, metav1.StatusReasonForbidden},
	v1alpha1.CauseNotFound:           {http.StatusNotFound, metav1.StatusReasonNotFound},
	v1alpha1.CauseAlreadyExists:      {http.StatusConflict, metav1.StatusReasonAlreadyExists},
	v1alpha1.CauseNotADirectory:      {http.StatusConflict, metav1.StatusReasonConflict},
	v1alpha1.CauseIsADirectory:       {http.StatusConflict, metav1.StatusReasonConflict},
	v1alpha1.CauseDirectoryNotEmpty:  {http.StatusConflict, metav1.StatusReasonConflict},
	v1alpha1.CauseNotARegularFile:    {http.StatusConflict, metav1.StatusReasonConflict},
	v1alpha1.CauseExpired:            {http.StatusGone, metav1.StatusReasonExpired},
	v1alpha1.CauseInvalid:            {http.StatusBadRequest, metav1.StatusReasonBadRequest},
	v1alpha1.CauseNoSpace:            {http.StatusInsufficientStorage, "InsufficientStorage"},
	v1alpha1.CauseNotSupported:       {http.StatusNotImplemented, "NotImplemented"},
	v1alpha1.CauseTimeout:            {http.StatusGatewayTimeout, metav1.StatusReasonTimeout},
	v1alpha1.CauseNotResponding:      {http.StatusServiceUnavailable, metav1.StatusReasonServiceUnavailable},
	v1alpha1.CauseNotConnected:       {http.StatusServiceUnavailable, metav1.StatusReasonServiceUnavailable},
	v1alpha1.CauseAgentError:         {http.StatusInternalServerError, metav1.StatusReasonInternalError},
	v1alpha1.CauseFailed:             {http.StatusInternalServerError, metav1.StatusReasonInternalError},
	v1alpha1.CauseTemporaryFileError: {http.StatusInternalServerError, metav1.StatusReasonInternalError},
}

// CauseStatus is the API error of a call to subresource that failed for one
// of v1alpha1's Cause* values, about field: a parameter, or an agent
// command. code overrides the cause's HTTP status unless it is 0.
func CauseStatus(subresource, cause, field, msg string, code int32) *apierrors.StatusError {
	c, ok := causeCodes[cause]
	if !ok {
		c = causeCodes[v1alpha1.CauseFailed]
	}
	if code != 0 {
		c.code = code
	}
	return &apierrors.StatusError{ErrStatus: metav1.Status{
		Status:  metav1.StatusFailure,
		Code:    c.code,
		Reason:  c.reason,
		Message: msg,
		Details: &metav1.StatusDetails{
			Group:  v1alpha1.GroupName,
			Kind:   v1alpha1.Resource + "/" + subresource,
			Causes: []metav1.StatusCause{{Type: metav1.CauseType(cause), Message: msg, Field: field}},
		},
	}}
}

// CallStatus returns err, of a call to subresource, as the API error it
// answers: an *Error with its reason as the cause, anything else as
// StatusError does.
func CallStatus(subresource string, err error) error {
	var ae *Error
	if !errors.As(err, &ae) {
		return StatusError(err)
	}
	st := CauseStatus(subresource, ae.Reason.cause(), ae.Command, ae.Message, 0)
	switch ae.Reason {
	case NotConnected:
		st.ErrStatus.Details.RetryAfterSeconds = 5
	case NotResponding:
		st.ErrStatus.Details.RetryAfterSeconds = int32(DefaultProbeInterval / time.Second)
	}
	return st
}

func (r Reason) cause() string {
	switch r {
	case Blocked:
		return v1alpha1.CauseBlocked
	case NotSupported:
		return v1alpha1.CauseNotSupported
	case Timeout:
		return v1alpha1.CauseTimeout
	case NotResponding:
		return v1alpha1.CauseNotResponding
	case NotConnected:
		return v1alpha1.CauseNotConnected
	}
	return v1alpha1.CauseAgentError
}
