// Command fake-rdp is a stand-in for a guest's RDP server
// (internal/fakerdp) for the guest bridge's end-to-end test on kind
// (.github/scripts/bridge-e2e.sh), where it runs as a pod. It answers the
// X.224 Connection Request like Windows, then TLS, then echoes. It is not
// part of Hangar: Containerfile.bridge builds it only with
// --target fake-rdp.
package main

import (
	"flag"
	"fmt"
	"os"
	"os/signal"
	"syscall"

	"github.com/kalik1/hangar/bridge/internal/fakerdp"
)

func main() {
	listen := flag.String("listen", ":3389", "address to listen on")
	flag.Parse()
	s, err := fakerdp.Start(fakerdp.Config{Address: *listen})
	if err != nil {
		fmt.Fprintln(os.Stderr, "fake-rdp:", err)
		os.Exit(1)
	}
	fmt.Println("fake-rdp: listening on", s.Addr())
	stop := make(chan os.Signal, 1)
	signal.Notify(stop, syscall.SIGTERM, os.Interrupt)
	<-stop
	s.Close()
}
