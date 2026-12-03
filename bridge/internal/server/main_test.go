package server

import (
	"bytes"
	"flag"
	"io"
	"os"
	"sync"
	"testing"

	"k8s.io/klog/v2"
	"k8s.io/klog/v2/textlogger"
)

// The bridge's logs in these tests: klog's text format on stderr, as
// without a logger, or into one test's buffer while captureLogs has them.
//
// klog's logger is global and swapping it while anything logs is a data
// race, and the API servers the tests start keep logging for a moment after
// their test ended (RunWithContext's shutdown goroutines). So TestMain
// installs the one logger before any server starts, and a test only turns
// the capture and the verbosity on and off, which are safe at any time.
var testLogs = &logSink{out: os.Stderr}

func TestMain(m *testing.M) {
	var fs flag.FlagSet
	klog.InitFlags(&fs)
	testLogs.klogV = fs.Lookup("v").Value
	testLogs.config = textlogger.NewConfig(textlogger.Output(testLogs))
	klog.SetLoggerWithOptions(textlogger.NewLogger(testLogs.config), klog.ContextualLogger(true))
	os.Exit(m.Run())
}

type logSink struct {
	klogV  flag.Value         // klog's -v, for klog.V calls
	config *textlogger.Config // the logger's own, for klog.Background and its kin

	mu      sync.Mutex
	out     io.Writer
	capture *bytes.Buffer
}

func (s *logSink) Write(p []byte) (int, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.capture != nil {
		return s.capture.Write(p)
	}
	return s.out.Write(p)
}

// captureLogs sends everything the bridge logs, at any verbosity and in
// klog's text format, to the returned function until the test ends.
func captureLogs(t *testing.T) func() string {
	t.Helper()
	s := testLogs
	b := &bytes.Buffer{}
	s.mu.Lock()
	if s.capture != nil {
		s.mu.Unlock()
		t.Fatal("the logs are captured already")
	}
	s.capture = b
	s.mu.Unlock()
	was := setVerbosity(t, "10")
	t.Cleanup(func() {
		setVerbosity(t, was)
		s.mu.Lock()
		defer s.mu.Unlock()
		s.capture = nil
	})
	return func() string {
		s.mu.Lock()
		defer s.mu.Unlock()
		return b.String()
	}
}

// setVerbosity sets klog's and the logger's verbosity and returns the
// previous one.
func setVerbosity(t *testing.T, v string) string {
	t.Helper()
	was := testLogs.klogV.String()
	for _, f := range []flag.Value{testLogs.klogV, testLogs.config.Verbosity()} {
		if err := f.Set(v); err != nil {
			t.Fatal(err)
		}
	}
	return was
}
