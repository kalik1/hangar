package guest

import (
	"context"
	"fmt"
	"time"

	corev1 "k8s.io/api/core/v1"
	metav1 "k8s.io/apimachinery/pkg/apis/meta/v1"
	corev1client "k8s.io/client-go/kubernetes/typed/core/v1"
	"k8s.io/klog/v2"
	"k8s.io/utils/clock"
)

// UserName is the caller's name for an Event: user "alice".
func (c Call) UserName() string {
	if c.User == nil || c.User.GetName() == "" {
		return "an unknown user"
	}
	return fmt.Sprintf("user %q", c.User.GetName())
}

// Recorder records what a user did to a VM: an Event on its VMI.
type Recorder interface {
	Record(t Target, reason, message string)
}

// EventComponent is the Events' source.
const EventComponent = "hangar-guest-bridge"

// maxEventMessage bounds an Event's message, as events.k8s.io bounds its
// note.
const maxEventMessage = 1024

// KubeRecorder writes each record as a core/v1 Event on the VMI, Normal,
// with the bridge's node as its source host. It writes them one by one,
// never aggregated: the trail is one Event per change or session.
type KubeRecorder struct {
	Events corev1client.EventsGetter
	Node   string
	Clock  clock.PassiveClock
}

// Record implements Recorder. A failure is logged: what it records is
// done.
func (r *KubeRecorder) Record(t Target, reason, message string) {
	c := r.Clock
	if c == nil {
		c = clock.RealClock{}
	}
	if len(message) > maxEventMessage {
		message = message[:maxEventMessage-3] + "..."
	}
	now := metav1.NewTime(c.Now())
	ev := &corev1.Event{
		ObjectMeta: metav1.ObjectMeta{GenerateName: t.Name + ".", Namespace: t.Namespace},
		InvolvedObject: corev1.ObjectReference{
			APIVersion: "kubevirt.io/v1",
			Kind:       "VirtualMachineInstance",
			Namespace:  t.Namespace,
			Name:       t.Name,
			UID:        t.UID,
		},
		Reason:              reason,
		Message:             message,
		Type:                corev1.EventTypeNormal,
		Source:              corev1.EventSource{Component: EventComponent, Host: r.Node},
		FirstTimestamp:      now,
		LastTimestamp:       now,
		Count:               1,
		ReportingController: EventComponent,
		ReportingInstance:   r.Node,
	}
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	if _, err := r.Events.Events(t.Namespace).Create(ctx, ev, metav1.CreateOptions{}); err != nil {
		klog.ErrorS(err, "Recording an Event", "vmi", t.String(), "reason", reason, "message", message)
	}
}
