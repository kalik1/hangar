package guestfiles

import (
	"errors"
	"fmt"
	"strings"

	"github.com/kalik1/hangar/bridge/internal/agent"
	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
)

// fileError is an operation that the guest, or the bridge's checks, refused.
type fileError struct {
	// cause is one of v1alpha1's Cause* values.
	cause string
	// field is the parameter it is about, or the agent command.
	field   string
	message string
	// code overrides the cause's HTTP status.
	code int32
}

func (e *fileError) Error() string { return e.message }

func invalid(param, msg string) *fileError {
	return &fileError{cause: v1alpha1.CauseInvalid, field: param, message: msg}
}

func failed(cause, param, msg string) *fileError {
	return &fileError{cause: cause, field: param, message: msg}
}

// statusError returns err as the API error the call answers.
func statusError(err error) error {
	var fe *fileError
	if errors.As(err, &fe) {
		return agent.CauseStatus(v1alpha1.SubresourceGuestFiles, fe.cause, fe.field, fe.message, fe.code)
	}
	return agent.CallStatus(v1alpha1.SubresourceGuestFiles, err)
}

// errnoCauses read a guest's error message: strerror's words (glibc, musl
// and busybox say the same, in the C locale the scripts set), the shells'
// own, PowerShell's and Windows'.
var errnoCauses = []struct {
	text  string
	cause string
}{
	{"no such file", v1alpha1.CauseNotFound},
	{"directory nonexistent", v1alpha1.CauseNotFound},
	{"cannot find the file", v1alpha1.CauseNotFound},
	{"cannot find the path", v1alpha1.CauseNotFound},
	{"cannot find path", v1alpha1.CauseNotFound},
	{"does not exist", v1alpha1.CauseNotFound},
	{"permission denied", v1alpha1.CausePermissionDenied},
	{"operation not permitted", v1alpha1.CausePermissionDenied},
	{"access is denied", v1alpha1.CausePermissionDenied},
	{"access to the path", v1alpha1.CausePermissionDenied},
	{"read-only file system", v1alpha1.CauseReadOnly},
	{"file exists", v1alpha1.CauseAlreadyExists},
	{"cannot overwrite existing file", v1alpha1.CauseAlreadyExists},
	{"already exists", v1alpha1.CauseAlreadyExists},
	{"not a directory", v1alpha1.CauseNotADirectory},
	{"is a directory", v1alpha1.CauseIsADirectory},
	{"directory not empty", v1alpha1.CauseDirectoryNotEmpty},
	{"directory is not empty", v1alpha1.CauseDirectoryNotEmpty},
	{"no space left on device", v1alpha1.CauseNoSpace},
	{"disk quota exceeded", v1alpha1.CauseNoSpace},
	{"not enough space on the disk", v1alpha1.CauseNoSpace},
	{"subdirectory of itself", v1alpha1.CauseInvalid},
	{"invalid argument", v1alpha1.CauseInvalid},
	{"invalid user", v1alpha1.CauseInvalid},
	{"invalid group", v1alpha1.CauseInvalid},
	{"unknown user", v1alpha1.CauseInvalid},
	{"unknown group", v1alpha1.CauseInvalid},
}

// guestCause returns the cause a guest's error message names, or "".
func guestCause(msg string) string {
	lower := strings.ToLower(msg)
	for _, c := range errnoCauses {
		if strings.Contains(lower, c.text) {
			return c.cause
		}
	}
	return ""
}

// fileFailure turns an error of a guest-file-* call on path into the
// file's error where the agent's message names one (qemu-ga's "failed to
// open file '...' (mode: 'r'): Permission denied", say).
func fileFailure(err error, param, path string) error {
	var ae *agent.Error
	if !errors.As(err, &ae) || ae.Reason != agent.AgentError {
		return err
	}
	if cause := guestCause(ae.Message); cause != "" {
		return failed(cause, param, fmt.Sprintf("%s: %s", path, deniedHint(cause, ae.Message)))
	}
	return err
}

// deniedHint adds why a guest agent may be denied what root could do.
func deniedHint(cause, msg string) string {
	if cause != v1alpha1.CausePermissionDenied {
		return msg
	}
	return msg + " (the guest's permissions, or SELinux, which confines the guest agent on Fedora and the RHEL family " +
		"to /tmp and /var/tmp for writes unless the guest is changed to let it reach every file)"
}

// The exit statuses the bridge's scripts end with when they find what is
// wrong themselves; any other status is read from the error message.
const (
	exitNotFound      = 2
	exitDenied        = 13
	exitExists        = 17
	exitNotDir        = 20
	exitIsDir         = 21
	exitNotEmpty      = 39
	exitNotRegular    = 40
	exitRefused       = 64
	exitTemporaryFile = 75
	exitNoTool        = 127
)

var exitCauses = map[int]string{
	exitNotFound:      v1alpha1.CauseNotFound,
	exitDenied:        v1alpha1.CausePermissionDenied,
	exitExists:        v1alpha1.CauseAlreadyExists,
	exitNotDir:        v1alpha1.CauseNotADirectory,
	exitIsDir:         v1alpha1.CauseIsADirectory,
	exitNotEmpty:      v1alpha1.CauseDirectoryNotEmpty,
	exitNotRegular:    v1alpha1.CauseNotARegularFile,
	exitRefused:       v1alpha1.CauseInvalid,
	exitTemporaryFile: v1alpha1.CauseTemporaryFileError,
	exitNoTool:        v1alpha1.CauseNotSupported,
}

// scriptFailure is the error of a script that did not end with 0.
func scriptFailure(res *agent.ExecResult, param, what string) error {
	msg := strings.TrimSpace(string(res.Stderr))
	if msg == "" {
		msg = fmt.Sprintf("exit status %d", res.ExitCode)
	}
	if res.Signal != 0 {
		msg = fmt.Sprintf("ended by signal %d: %s", res.Signal, msg)
	}
	// The statuses no tool ends with say it all; the message comes before
	// the low ones, which a shell or a tool may end with for another reason
	// (dash ends a syntax error with 2).
	var cause string
	switch res.ExitCode {
	case exitNotRegular, exitRefused, exitTemporaryFile, exitNoTool:
		cause = exitCauses[res.ExitCode]
	}
	if cause == "" {
		cause = guestCause(msg)
	}
	if cause == "" {
		cause = exitCauses[res.ExitCode]
	}
	if cause == "" {
		cause = v1alpha1.CauseFailed
	}
	if cause == v1alpha1.CauseTemporaryFileError {
		msg = "the guest has no temporary file for the listing in " + guestTempDir + ": " + msg
	}
	return failed(cause, param, fmt.Sprintf("%s: %s", what, deniedHint(cause, oneLine(msg))))
}

func oneLine(s string) string {
	s = strings.TrimSpace(s)
	s = strings.ReplaceAll(s, "\r\n", "; ")
	return strings.ReplaceAll(s, "\n", "; ")
}
