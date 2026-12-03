package rdp

import (
	"context"
	"errors"
	"net"
	"net/http"
	"os"
	"sync"
	"time"

	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"

	"github.com/kalik1/hangar/bridge/internal/apis/v1alpha1"
	"github.com/kalik1/hangar/bridge/internal/guest"
)

const (
	defaultProbeTimeout = 5 * time.Second
	defaultProbeTTL     = 30 * time.Second
	// probeBudget bounds a probe call, the VM's settings included, well
	// under the API server's 60 s request timeout.
	probeBudget = 20 * time.Second
	// probeProtocols are what the probe asks for: every protocol the
	// console speaks.
	probeProtocols = ProtocolSSL | ProtocolHybrid | ProtocolHybridEx
)

// Probe returns the handler of the rdpprobe subresource: whether the VM
// answers RDP, from the VM's settings and, when they let it, one X.224
// exchange with the guest (no TLS, no sign-in). It reads the settings and
// connects as the gateway does (endpointOf), and keeps each answer
// ProbeTTL per VMI, address and port.
func (h *Handler) Probe() guest.Handler {
	return guest.HandlerFunc(h.serveProbe)
}

func (h *Handler) serveProbe(w http.ResponseWriter, r *http.Request, call guest.Call) {
	ctx, cancel := context.WithTimeout(r.Context(), probeBudget)
	defer cancel()
	ep, err := h.endpointOf(ctx, call.Target)
	if err != nil {
		guest.WriteError(w, err)
		return
	}
	answer := h.decided(ep, ep.closed(call.Target.Running()))
	if answer.Reason == "" {
		answer = h.probeCached(ctx, call.Target, ep)
	}
	guest.WriteObject(w, http.StatusOK, answer)
}

// decided is an answer the probe gives without connecting.
func (h *Handler) decided(ep endpoint, reason string) v1alpha1.RDPProbe {
	return v1alpha1.RDPProbe{
		TypeMeta: metav1.TypeMeta{Kind: "RDPProbe", APIVersion: v1alpha1.SchemeGroupVersion.String()},
		Reason:   reason, Address: ep.Address, Port: ep.Port, Protocols: []string{},
		CheckedAt: metav1.NewTime(h.now()),
	}
}

type probeEntry struct {
	answer v1alpha1.RDPProbe
	at     time.Time
}

// probeCache keeps answers by VMI, address and port: a VM that restarts,
// moves to another address or changes its port is probed again.
type probeCache struct {
	mu      sync.Mutex
	entries map[string]probeEntry
}

func (h *Handler) probeCached(ctx context.Context, t guest.Target, ep endpoint) v1alpha1.RDPProbe {
	ttl := orDefault(h.ProbeTTL, defaultProbeTTL)
	key := t.String() + "/" + string(t.UID) + "/" + ep.hostPort()
	now := h.now()
	h.probes.mu.Lock()
	e, ok := h.probes.entries[key]
	h.probes.mu.Unlock()
	if ok && now.Sub(e.at) < ttl {
		return e.answer
	}

	answer := h.decided(ep, "")
	answer.Reason, answer.Protocols, answer.NLA = h.check(ctx, ep.hostPort())
	answer.Available = answer.Reason == v1alpha1.RDPReasonOK

	h.probes.mu.Lock()
	defer h.probes.mu.Unlock()
	if h.probes.entries == nil {
		h.probes.entries = map[string]probeEntry{}
	}
	for k, old := range h.probes.entries {
		if now.Sub(old.at) >= ttl {
			delete(h.probes.entries, k)
		}
	}
	h.probes.entries[key] = probeEntry{answer: answer, at: now}
	return answer
}

// check connects to addr and exchanges one X.224 Connection Request and
// Confirm (connectX224, as the gateway does), then closes: the reason, and
// the protocol the server selected.
func (h *Handler) check(ctx context.Context, addr string) (reason string, protocols []string, nla bool) {
	timeout := orDefault(h.ProbeTimeout, defaultProbeTimeout)
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	conn, cc, err := connectX224(ctx, addr, ConnectionRequest(probeProtocols), timeout, timeout)
	var xe *x224Error
	switch {
	case errors.As(err, &xe) && xe.fault == faultUnreachable:
		return failure(err), []string{}, false
	case err != nil:
		// Not an RDP server, or one that refuses TLS: the console cannot use it.
		return v1alpha1.RDPReasonNotRDP, []string{}, false
	}
	_ = conn.Close()
	switch {
	case cc.Selected == ProtocolHybridEx:
		return v1alpha1.RDPReasonOK, []string{v1alpha1.RDPProtocolHybridEx}, true
	case cc.Selected == ProtocolHybrid:
		return v1alpha1.RDPReasonOK, []string{v1alpha1.RDPProtocolHybrid}, true
	case cc.Selected == ProtocolSSL:
		return v1alpha1.RDPReasonOK, []string{v1alpha1.RDPProtocolSSL}, false
	}
	// Standard RDP security, or a protocol the probe did not ask for.
	return v1alpha1.RDPReasonNotRDP, []string{}, false
}

// failure is the reason of a connection that failed: timeout when nothing
// answered in time, refused otherwise: nothing listens (ECONNREFUSED), or
// a firewall rejects it (EHOSTUNREACH from an ICMP reject).
func failure(err error) string {
	var ne net.Error
	if errors.Is(err, os.ErrDeadlineExceeded) || errors.Is(err, context.DeadlineExceeded) || errors.As(err, &ne) && ne.Timeout() {
		return v1alpha1.RDPReasonTimeout
	}
	return v1alpha1.RDPReasonRefused
}
