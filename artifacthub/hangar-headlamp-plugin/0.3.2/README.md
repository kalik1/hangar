# Hangar

Hangar is a virtualization console for KubeVirt and CDI, as a
[Headlamp](https://headlamp.dev) plugin. It gives a Kubernetes cluster that
runs VMs the console of a classic virtualizer: an inventory of folders,
hosts and VMs, the VM's front panel with its live screen, consoles,
step-by-step VM creation, templates and clones, snapshots, migrations,
maintenance mode, datastores, networks, an ISO and image library, recent
tasks, events and alarms. Kubernetes stays one switch away (Kubernetes
names, related objects, YAML).

## What you can do

| Area | |
|---|---|
| Inventory | Datacenter → folders (namespaces) → VMs and templates; hosts → running VMs; search by name, IP, host, tag, notes |
| Dashboard | CPU, memory and storage capacity (used, allocated, overcommit), VM states, hosts, alarms, recent tasks |
| VMs | Power on, shut down (guest), restart (guest), suspend, resume, power off, reset; bulk actions; right-click menu |
| Console | Graphical (VNC) and serial consoles, in the page or in windows; the desktop resizes with the window (VirtIO video); Ctrl+Alt+Del and special keys; type text into the guest; screenshots; live thumbnails; remote desktop (RDP) with the guest bridge: sign in with the guest's own account, a sharp picture with H.264, sound, fullscreen with Esc and the Windows key for the guest, mouse capture, the clipboard both ways with text and pictures, a folder of this computer shared as a drive (Chrome, Edge), settings per VM and per user, Diagnostics for troubleshooting (below) |
| Create | Wizard: library image, ISO install, disk image URL, container registry, empty disk; CPU/memory or size profile; firmware, Secure Boot, TPM; disks and datastore; networks; cloud-init |
| Configure | CPU, memory, size profile, firmware, persistent UEFI variables and TPM; CPU flags, reservation and limits, hot-add of CPUs and memory; add, attach, expand, eject, remove disks and CD/DVDs, also while the VM runs (hot-plug); disk cache, I/O mode, I/O threads, serial, read-only, shareable, error policy, block size; network adapters (network, model, link up/down, multi-queue); devices (headless, video card, audio, RNG, watchdog, crash reports, VSOCK, host metrics); shared folders (virtiofs); boot order; power policy; behaviour on host maintenance; shutdown timeout; host pinning; tags; cloud-init; notes |
| Options | Delete protection, start paused, guest clock (UTC, time zone, offset), tablet pointer, ACPI, SMBIOS (UUID, serial, chassis), guest OS tuning; machine type (the versions the hosts offer and KubeVirt accepts) |
| Networking | The NAT range of pod-network adapters (vmNetworkCIDR) avoids the cluster's pod, service and host ranges (a VM on a host whose pods use 10.0.2.0/24 could not reach them); Configure fixes existing VMs |
| Settings | KubeVirt's features (feature gates) in plain words: on or off, maturity per KubeVirt version, what each unlocks, the cluster settings they need; turn them on and off; the delete protection policy |
| Copies | Clone, clone to template, new VM from template (disks copied, new hostname, new fixed MAC on NAT adapters) |
| Snapshots | Take, revert, delete |
| Hosts | State, hardware, usage, VMs; maintenance mode with live evacuation |
| Migration | Live migration to a chosen host or the cluster's choice, with the reason when a VM cannot move |
| Storage | Datastores with capacity and capabilities; every disk with its VM, unattached disks |
| Library | Disk images and ISOs: import from URL or registry, upload from the browser, new VM from an image |
| Networks | Pod network and bridged/VLAN networks (Multus); create and delete |
| Published ports | Make a VM's ports reachable inside the cluster, on every host's port (NodePort), on an address of its own (LoadBalancer: MetalLB or Cilium LB IPAM) or at a web address through the ingress with TLS (cert-manager or the ingress's certificate): presets (SSH, RDP, HTTP, …), lists and ranges, TCP and UDP; live state per port (the VM behind it, the host port, the address and the host that announces it, why it failed); "Reachable at" on the VM summary with lines to copy; every published port of the datacenter in Networks |
| Monitoring | Per-VM and per-host CPU and memory charts; guest agent data (OS, users, filesystems) |
| Operations | Recent tasks with confirmed outcomes; events in plain words; alarms |
| Kubernetes | Switch to show object names, related objects, links to Headlamp pages, YAML editor, YAML review before creating a VM |
| Host devices | Each host's PCI devices (GPUs, SR-IOV virtual functions, SAS/SATA/NVMe controllers, NICs), vGPU profiles, USB devices and disks; give a chosen device to VMs or back to the host; device mappings (what VMs can ask for, free per host) with an Add device flow across hosts; add GPUs, PCI and USB devices to a VM; give a whole host disk to a VM |
| Access | Controls a user's role does not allow are disabled with the reason; `distribution/rbac.yaml` has viewer, VM operator and VM admin roles |


## Requirements

| What | For |
|---|---|
| Headlamp v0.46 or newer, in the cluster or as a web app | Hangar is built against `@kinvolk/headlamp-plugin` 0.14.0 (Headlamp v0.46) |
| KubeVirt 1.5 or newer (tested with 1.7) and CDI (tested with 1.64) | Everything |
| metrics-server | Usage charts |
| Multus | Bridged and VLAN networks |
| VolumeSnapshot CRDs, a snapshot controller and KubeVirt's `Snapshot` feature gate | Snapshots |
| Hangar's node agent (below), IOMMU on the hosts | Host devices (PCI, GPU, USB passthrough, host disks) |
| Hangar's guest bridge (below), the QEMU guest agent in the guest | The guest agent's full report and the files inside a VM |
| Hangar's guest bridge (below), Remote Desktop on in the guest | The remote desktop (RDP) console (below) |
| KubeVirt's `Sidecar` feature gate, spice-vdagent in the guest | Clipboard sharing with the console (below) |
| KubeVirt's `DeclarativeHotplugVolumes` feature gate (not with `HotplugVolumes`) | Disks and CD/DVD media in and out of a running VM |
| KubeVirt's `ExpandDisks`, `VideoConfig`, `PanicDevices`, `VSOCK`, `DownwardMetrics`, `EnableVirtioFsStorageVolumes`/`EnableVirtioFsConfigVolumes` feature gates | A running guest sees a disk grow; video card choice (VirtIO: the desktop resizes with the console window); crash reports; VSOCK; host metrics; shared folders |
| The `LiveMigrate` workload update method in the KubeVirt resource | Adding CPUs and memory to a running VM, live disk moves |
| Kubernetes 1.30 or newer and `distribution/protection-policy.yaml` | Delete protection (below) |
| TopoLVM, Rook-Ceph (optional) | Per-host thin pools; Ceph pool capacity and links to [Cairn](https://github.com/kalik1/cairn) |

Without an optional part, Hangar says what is missing instead of offering
broken buttons. It finds KubeVirt's namespace from the KubeVirt resource,
so it works with the KubeVirt operator (`kubevirt`) and with HCO.

## Install

The plugin ships as a small OCI image,
`ghcr.io/kalik1/hangar-headlamp-plugin:<version>`, holding the plugin folder
`/plugins/hangar-headlamp-plugin/` (amd64 and arm64), and as a tarball on
each [GitHub Release](https://github.com/kalik1/hangar/releases)
(`hangar-headlamp-plugin-<version>.tar.gz`, with its sha256). The folder
has `main.js`, `package.json` and `ironrdp/`, the Remote Desktop client
(about 5 MB) that Hangar downloads only when an RDP console opens: install
the whole folder.

### Headlamp in the cluster (Helm chart)

An initContainer copies the plugin into Headlamp's plugins directory. With
Headlamp's [Helm chart](https://github.com/kubernetes-sigs/headlamp/tree/main/charts/headlamp),
use [`distribution/headlamp-values.yaml`](https://github.com/kalik1/hangar/blob/main/distribution/headlamp-values.yaml)
(trimmed here; the file also sets resources and drops capabilities):

```yaml
config:
  pluginsDir: /headlamp/plugins
initContainers:
  - name: hangar-plugin
    image: ghcr.io/kalik1/hangar-headlamp-plugin:0.3.2
    imagePullPolicy: IfNotPresent
    command: [sh, -c, "cp -R /plugins/hangar-headlamp-plugin/. /hangar-plugin/"]
    securityContext: {runAsNonRoot: true, runAsUser: 100, runAsGroup: 101, readOnlyRootFilesystem: true}
    volumeMounts: [{name: hangar-plugin, mountPath: /hangar-plugin}]
volumes:
  - {name: hangar-plugin, emptyDir: {sizeLimit: 32Mi}}
volumeMounts:
  - {name: hangar-plugin, mountPath: /headlamp/plugins/hangar-headlamp-plugin, readOnly: true}
```

```bash
helm upgrade --install headlamp headlamp/headlamp --namespace headlamp \
  --reuse-values -f distribution/headlamp-values.yaml
```

Helm replaces lists instead of merging them: if your values already have
`initContainers`, `volumes` or `volumeMounts` (other plugins), add these
entries to your lists. A new version arrives with a new image tag, which
rolls Headlamp's pod.

### From the release tarball

Extract `hangar-headlamp-plugin-<version>.tar.gz` (after checking its
sha256) into a folder named `hangar-headlamp-plugin` in Headlamp's plugins
directory; the archive holds the plugin folder's files under one top
folder:

```bash
mkdir -p "$PLUGINS_DIR/hangar-headlamp-plugin"
tar -xzf hangar-headlamp-plugin-0.3.2.tar.gz --strip-components=1 \
  -C "$PLUGINS_DIR/hangar-headlamp-plugin"
```

### Roles

[`distribution/rbac.yaml`](https://github.com/kalik1/hangar/blob/main/distribution/rbac.yaml) has the roles for users
other than cluster-admin: `hangar-viewer`, `hangar-vm-operator` and
`hangar-vm-admin` (bind them per folder with a RoleBinding, or cluster-wide
with a ClusterRoleBinding), and `hangar-hardware-admin` for host devices.
Controls a user's role does not allow are disabled with the reason.
`hangar-vm-admin` may create Secrets, only to keep a VM's cloud-init user
data when it is longer than KubeVirt takes inline (2,048 bytes); no role
reads, lists or changes Secrets. With the guest bridge (below),
`hangar-viewer` also reads what a VM's guest agent reports and whether it
answers remote desktop, `hangar-vm-operator` opens remote desktops, and
`hangar-guest-admin` gives the files inside VMs, and turns on Remote Desktop
in Windows guests.

```bash
kubectl apply -f distribution/rbac.yaml
```

The `hangar-reload-devices` Role lives in KubeVirt's namespace (`kubevirt`
in the file): change it if KubeVirt runs elsewhere. The part of
`hangar-hardware-admin` in `hangar-system` comes with the node agent
(below).

### Host devices (passthrough)

KubeVirt passes a host device to a VM only after it is bound to vfio-pci
on its host, and the API has no list of a host's hardware. Hangar's node
agent does both: a DaemonSet in `hangar-system` (busybox, scripts in a
ConfigMap) that publishes each host's PCI, USB and disk inventory and
binds the devices you give to VMs, with a udev rule so they stay bound
after a reboot. It gives back to the host only what it bound itself, and
refuses what the host needs (its disk controllers, the NICs that carry its
addresses, anything in their IOMMU groups).

```bash
kubectl apply -k distribution/node-agent
```

Hosts need the IOMMU on: VT-d/AMD-Vi in the firmware and
`intel_iommu=on iommu=pt` (or `amd_iommu=on iommu=pt`) on the kernel
command line. Hangar turns on KubeVirt's `HostDevices` feature gate with
the first device mapping. People who manage devices need
`hangar-hardware-admin`: the ClusterRole of `distribution/rbac.yaml` and
the Role of the same name in `hangar-system`
(`distribution/node-agent/rbac.yaml`), bound to the same subjects.

Undo: give the devices back to the host from each host's Hardware tab,
delete the mappings, then `kubectl delete -k distribution/node-agent` and
`kubectl -n hangar-system delete configmap hangar-passthrough`. A host that
still has `/etc/udev/rules.d/60-hangar-vfio.rules` binds those devices to
vfio-pci at boot until the file is removed.

### Guest agent (guest bridge)

KubeVirt shows a little of what a VM's QEMU guest agent knows (OS, users,
filesystems). Hangar's guest bridge gives the rest, and the files inside
the VM, to the users RBAC allows: a DaemonSet in `hangar-system` (image
`ghcr.io/kalik1/hangar-guest-bridge:<version>`, amd64 and arm64) that
serves an aggregated API, `subresources.hangar.magesgate.com/v1alpha1`,
with five subresources of KubeVirt's `virtualmachineinstances`:

| Subresource | Verbs | Role |
|---|---|---|
| `guestinfo` | get | `hangar-viewer` (and the roles that include it) |
| `guestfiles` | get, create, update, delete | `hangar-guest-admin` |
| `guestsetup` | get, update, delete | `hangar-guest-admin` |
| `rdp` | get (a websocket) | `hangar-vm-operator` (and `hangar-vm-admin`) |
| `rdpprobe` | get | `hangar-viewer` (and the roles that include it) |

The API server checks the user's RBAC on the subresource, as for KubeVirt's
own (`virtualmachineinstances/vnc`); the bridge builds every guest command
itself, and runs no command a user sends. `hangar-guest-admin` works in the
guest with the guest agent's rights (root on most guests): it is not part
of `hangar-vm-admin`, so bind it on its own, per folder with a RoleBinding,
or for some VMs with a Role of your own that names them in
`resourceNames`. On Fedora and the RHEL family SELinux confines the agent
(writes in /tmp and /var/tmp only, part of the guest hidden): a VM's Files
tab shows what it reaches, and the guest-side change, with its revert, that
lets it reach every file.

A new file that the Files tab uploads to a Linux guest has mode 0644; a file
that it replaces keeps its mode and its owner. The mode needs `guest-exec`:
where the guest agent's configuration blocks it, the upload works too, but
the new file gets the agent's own mode, 0666 (every user of the guest may
write to it), and the tab says so and asks before the upload.

```bash
kubectl apply -k distribution/guest-bridge
```

Each pod reaches the VMs of its host through their launcher pods' libvirt
sockets, under the kubelet's `/var/lib/kubelet/pods` (read-only): it runs as
root with only the `DAC_OVERRIDE` capability, as `spc_t` under SELinux, with
the runtime's default seccomp filter, not privileged (the namespace's Pod Security level is `privileged`, as the node
agent needs too). A call for a VM on another host goes to the bridge pod of
that host; the remote desktop (`rdp`, `rdpprobe`) is served by any bridge
pod, which dials the VM over the cluster network. The bridge reads the VMIs
and the VMs (their remote desktop settings). The bridge makes its own CA and serving certificate (the Secret
`hangar-guest-bridge-tls`) and sets the APIService's `caBundle`; it needs no
cert-manager. Each pod requests 10m CPU and 64 MiB of memory (limit
128 MiB). The bundle also puts remote desktop sessions in a priority
level of their own in the API server (`flowcontrol.yaml`, the FlowSchema
and PriorityLevelConfiguration `hangar-remote-desktop`): each session
holds one of kube-apiserver's request seats for its whole life, and there
they compete only with each other, with 66 seats on each kube-apiserver
at its default settings. They are optional: without them sessions share
the `global-default` level with the cluster's other calls.

Undo, the APIService first (an APIService without its server leaves the
cluster's API discovery incomplete), then the rest but the namespace, which
the node agent shares, then what the bridge made itself:

```bash
kubectl delete apiservice v1alpha1.subresources.hangar.magesgate.com
kubectl delete -k distribution/guest-bridge -l app.kubernetes.io/name=hangar-guest-bridge
kubectl -n hangar-system delete secret/hangar-guest-bridge-tls lease/hangar-guest-bridge --ignore-not-found
```

`kubectl delete namespace hangar-system` afterwards only when the node agent
is gone too.

### Remote desktop (RDP)

The console's third type, **Remote desktop (RDP)**, is a full RDP client in
the browser (IronRDP's web client, downloaded the first time one opens). It
reaches the VM through the cluster API only: the guest bridge's `rdp`
subresource tunnels the session (IronRDP's RDCleanPath protocol) to the
RDP port (3389 unless the VM sets another) of the VM's own address, its pod
IP with the default NAT (masquerade) adapter, or else the first address its
guest agent reports. You sign in
with an account of the guest in a form on the console's screen: the user
name is remembered per VM in your browser, the password is never stored
and is typed for each connection. The sign-in (Network Level
Authentication) runs between your browser and the guest; the bridge never
sees it. The picture uses H.264 where the browser decodes it (WebCodecs),
on Windows 10 as on Windows 11, and RDP's other codecs elsewhere. One
connection at a time; when a session ends the console says why (you
signed out, another connection took it over, the network, the guest
refused the account, an error in the guest) and offers Reconnect. Connect
waits 3 s after a session ended, the time the guest takes to close it
(after a reload or in another tab of the same browser too), and a
connection that gets no answer for 20 s is closed with a message. Each
guest bridge pod serves up to 64 sessions at once; past that the console
says the bridge is busy. Each session leaves two Events on the VM
instance, `RDPSessionStarted` and `RDPSessionEnded` (who, how long, why
it ended, the bytes each way); what is typed or shown is never logged.

Before you sign in, the console checks whether the VM answers RDP (the
bridge's `rdpprobe`: one exchange with the guest's RDP server, no sign-in)
and, when it does not, says why: RDP off for the VM, no address yet,
nothing on the port, no answer in time, not an RDP server. The console type
switch lights up when the VM answers; viewers see it too. Each VM's
**Configure → Remote desktop (RDP)** section sets it (users who may edit
the VM; read-only for others), as annotations of the VirtualMachine:

| Annotation | Values |
|---|---|
| `hangar.magesgate.com/rdp` | `auto` (the default): on for Windows guests (Hangar's guest OS detection: the guest agent, else the VM's OS annotations, preference or labels), off for others; `on`; `off`. With RDP off the bridge never connects to the VM. |
| `hangar.magesgate.com/rdp-port` | the guest's RDP port, 1 to 65535; 3389 when absent |
| `hangar.magesgate.com/rdp-defaults` | the console's defaults for everyone (Configure's **Console defaults**): a JSON object of options set to `true` or `false`, e.g. `{"h264": false}`. A missing option keeps Hangar's default; unknown keys and other values are ignored (Configure says so), and text that is not a JSON object leaves Hangar's defaults. |

The console's options, with Hangar's defaults:

- `autoResolution` (Automatic resolution): on. The VM's desktop follows
  the console: its size in your screen's pixels (an even width, 640–8192
  × 480–8192) at your screen's scale (high-DPI screens and browser zoom,
  in 25 % steps), so the picture is pixel for pixel, fullscreen included.
  A new size goes to the VM once the console has kept its size for 1.5 s,
  at least 4 s after the previous one (Windows' remote display driver
  fails on quick successive changes). Off, the desktop keeps the size it
  connected with, scaled to fit. Applies at once.
- `h264` (H.264 video): on.
- `relativeMouse` (Relative mouse): on. With the mouse captured, 3D
  applications and games turn their camera with the mouse's movement,
  without the pointer stopping at the edge of the screen: while the VM
  hides its pointer (a game's camera), the movement and the buttons go to
  the VM as relative mouse input; while it shows its pointer, the captured
  mouse moves it as usual. Windows 11 24H2 and later support it; on other
  guests (Windows 10, older Windows 11) the captured mouse keeps moving the
  pointer, and the console says relative mouse is not supported by this
  guest.
- `audio` (Sound): on. The VM's sound plays in your browser, at the VM's
  own volume (its volume slider), uncompressed: about 1.4 Mbit/s while
  sound plays, nothing when the VM is silent. It starts with your Connect
  click (browsers play a page's sound only after a click). **Mute** in
  the toolbar silences it at once, for as long as the console is open.
  Windows needs nothing more (only the policy "Do not allow audio and
  video playback redirection" turns it off); xrdp guests need its
  PulseAudio or PipeWire module.
- `captureFullscreen` (Capture the mouse in fullscreen): on, **Capture mouse**
  also makes the console fullscreen.
- `fileTransfer` (File transfer): on.
- `printer` (Printer): on. Print in the VM to "Hangar (browser)"; the PDF
  then appears in the console, to open or save (below).
- `sharedFolder` (Shared folder): off. Chrome and Edge only (below).

The console's **Settings** (toolbar) shows each option at its value for
you: your own choice, else the VM's default, else Hangar's. Your changes
are kept for this VM in your browser, also when the VM's defaults change
later; **Reset to the VM's defaults** forgets them. An option that is agreed with the guest when the session
opens (H.264, relative mouse, sound, file transfer, the printer, the shared
folder) applies from the next connection: the menu says so and offers
**Reconnect now** (you sign in again). At the bottom of the menu,
**Diagnostics** (off by default, for this browser) shows under the screen
the session's details, the graphics the VM agreed to and the codecs it
sends (H.264 when the browser decodes the VM's H.264 pictures, or which of
RDP's other codecs and why), the video's rate and where its time goes, the
throughput each way, the VM's address, the remote desktop client's version
and a log of the session, with **Copy report** for a problem report. While it is on, the
remote desktop client also logs its own steps there, from the next page
load.

It needs the guest bridge (above; without it Hangar offers no remote
desktop at all), the role `hangar-vm-operator` (or
`hangar-vm-admin`), and in a Windows guest (Pro, Enterprise, Education or
Server; Home has no RDP server) the points below. Hangar sets up the first
three itself, through the guest agent: **Configure → Remote desktop (RDP) →
In Windows → Turn on Remote Desktop**, also offered on the console's screen
when a Windows guest does not answer.

- **Remote Desktop on**: Settings → System → Remote Desktop, or in an
  administrator PowerShell:
  `Set-ItemProperty 'HKLM:\System\CurrentControlSet\Control\Terminal Server' fDenyTSConnections 0`;
- **the firewall open for it** on the profile of the VM's network (the NAT
  adapter is usually a Public network):
  `Enable-NetFirewallRule -Group '@FirewallAPI.dll,-28752'` (the Remote
  Desktop rules, whatever the language of Windows);
- **Network Level Authentication** may stay on (the default, recommended):
  Hangar signs in with it. Without it the guest still needs TLS: standard
  RDP security without TLS is not supported;
- an account that may sign in remotely: an administrator, or a member of
  Remote Desktop Users. With a Microsoft account, sign in as its e-mail
  address and its password (not the PIN);
- relative mouse (3D applications and games with the mouse captured)
  needs Windows 11 24H2 or later, nothing more; other guests get the
  emulated capture;
- H.264 needs nothing in the guest. Leave the policy "Prioritize H.264/AVC
  444 graphics mode for Remote Desktop connections" unset: the browser
  decodes H.264 4:2:0 only, and with that policy Windows sends 4:4:4
  pictures the console cannot show.

Optional, for a smoother Windows guest:

- **the graphics card's driver**, in a VM with its own graphics card:
  Windows Update usually installs it by itself after a while, or use the
  vendor's installer;
- **60 frames per second**: Windows limits remote sessions to 30. Hangar
  lifts that (Configure → Remote desktop (RDP) → In Windows), or set the
  DWORD `DWMFRAMEINTERVAL` to 15 (decimal) under
  `HKLM\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations`, then
  restart Windows. In an administrator PowerShell:
  `New-ItemProperty 'HKLM:\SYSTEM\CurrentControlSet\Control\Terminal Server\WinStations' DWMFRAMEINTERVAL -PropertyType DWord -Value 15 -Force`.

Hangar sets up Windows itself in **Configure → Remote desktop (RDP) → In
Windows**, which has two actions for a running Windows guest with its guest
agent, for users with `hangar-guest-admin` on the VM. Each shows its state,
says exactly what it changes before you confirm, and can be undone:

- **Turn on Remote Desktop**: connections allowed (`fDenyTSConnections` 0),
  Network Level Authentication required, the service Remote Desktop
  Services enabled and running, and Windows' own firewall rules for Remote
  Desktop on. It works at once. Windows Home has no Remote Desktop server,
  and a policy that keeps Remote Desktop off wins: Hangar says so and
  changes nothing;
- **60 frames per second**: `DWMFRAMEINTERVAL` 15. It applies after Windows
  restarts; Hangar never restarts it.

Undo puts back what each value was before Hangar changed it (noted in the
guest, under `HKEY_LOCAL_MACHINE\SOFTWARE\Hangar`), and leaves what someone
changed since. Remote Desktop that was on before Hangar stays on; 60 frames
per second that you set by hand can be undone too. Hangar sets nothing else
in the guest: no drivers, no security features, no commands of yours. The bridge runs its own scripts only (`guestsetup` takes the name of
an action, nothing more), and each change leaves an Event on the VM instance
with who and what (`GuestSetupApplied`, `GuestSetupUndone`, or
`GuestSetupFailed` when it did not end well).

Windows desktop editions have one interactive session: signing in over RDP
locks the VM's own screen (the graphical console shows the lock screen),
and signing in there ends the RDP session. Linux guests work on a best
effort basis, with RDP switched on in Configure, and an RDP server that
speaks TLS:
gnome-remote-desktop (recommended), or xrdp with `security_layer=tls`
(xrdp opens a session of its own). Hangar speaks TLS 1.2 with every
guest: an RDP server that knows only TLS 1.0 or 1.1 (a very old xrdp,
Windows Server 2008 R2 without its updates) is refused. On Headlamp
desktop the remote desktop client may not load (untested): the console
then says it is unavailable there.

**Fullscreen** (toolbar) fills the screen with the VM's desktop; the
toolbar slides in when the pointer reaches the top edge. In Chrome and
Edge, Esc, the Windows key and system shortcuts such as Alt+Tab go to the
VM too; hold Esc, or use the toolbar, to leave fullscreen. **Capture
mouse** keeps the pointer in the console, so every movement goes to the VM,
also at the edge of the screen (3D applications and games): the pointer
you see is the VM's, and it follows the VM when an application moves it;
with relative mouse (the option above), a game's camera gets the mouse's
movement itself.
**Right Ctrl + Right Alt** releases the mouse; these keys never reach the
VM, and AltGr (Left Ctrl + Right Alt on Windows) still types. A short note
on the screen says so when the mouse is captured. Fullscreen and capture
are independent: by default capturing also goes fullscreen and releasing
leaves it (the option above), while Fullscreen alone keeps the pointer
free. In fullscreen, when the browser lets go of the mouse (another window
took the focus), a click on the desktop captures it again.

The clipboard is shared both ways while connected: text, formatted text
and pictures (screenshots), through RDP's own clipboard channel, so the
guest needs nothing more (Windows turns it off only with the policy "Do not
allow Clipboard redirection"). **Ctrl+V in the console** (Ctrl+Shift+V,
Shift+Insert) pastes your computer's clipboard in the VM, in every browser
and on plain http too. What the VM copies goes to your clipboard as far as
the browser allows, and always shows in the console's **Clipboard** panel
(Copy to this computer, Save picture; a dot on the button when something
new waits there), which also sends text or a pasted picture to the VM:

| Browser | Your computer → VM | VM → your computer |
| --- | --- | --- |
| Chrome, Edge (https) | Ctrl+V in the console; allow "see text and images copied to the clipboard" when asked and what you copy reaches the VM at once (its own Paste menu too) | at once |
| Firefox (https) | Ctrl+V in the console | right after Ctrl+C/X in the console, else from the panel |
| Safari (https) | Ctrl+V in the console | from the panel (Safari writes the clipboard only within a click) |
| any browser, plain http | Ctrl+V in the console | text only, right after Ctrl+C/X in the console; pictures with Save picture |

On a Mac, Cmd+V in the console is not a paste: paste into the panel's
field. Linux guests with xrdp share text both ways; pictures from your
computer do not reach them.

Files and folders go both ways through the same clipboard (Windows turns
file copy off with the policies "Do not allow Clipboard redirection" or "Do
not allow drive redirection"). **To the VM**: drop files or folders on the
console, or send them from the console's **Files** panel, then paste them in
a folder of the VM (Ctrl+V, or Paste in Explorer) within 60 s; the screen
counts down, with Cancel, and Windows shows its own copy dialog for a large
copy. Until they are pasted, Ctrl+V in the console pastes the files, not
your computer's clipboard. **From the VM**: files and folders you copy in
the VM show in the Files panel (a dot on the button), each with **Save**:
in Chrome and Edge on https you pick where the file or folder goes and it is
written there as it arrives; other browsers save each file in their
downloads (a folder's files without their folders). One save runs at a
time, with progress and Cancel. Up to 2 GB per file, names with their
folders up to 259 characters, up to 1000 files and folders per drop; the
panel says what was left out, failed (not pasted in time, the VM stopped,
the session ended) or was cancelled. The **File transfer** setting (on by
default) turns it off from the next connection.

With **Shared folder** on (Settings, or the VM's console defaults), in
Chrome and Edge on https, a session gets the drive **Shared** ("Shared on
Hangar" in This PC: Hangar is the client's name in every session,
`\\tsclient\Shared`); **Share folder** in the toolbar picks
a folder of your computer for it (the browser asks to let Hangar edit its
files) until the session ends, or **Stop sharing**. The VM works on the
files directly and reaches nothing outside that folder. A file the VM
writes reaches the folder when the program closes it. Explorer in the VM
does not notice changes made on your computer by itself (press F5); times
and attributes set in the VM are not kept, the browser gives no dates for
folders, the drive shows 1 TB free whatever your disk has, and on Linux
and other case-sensitive file systems names must match in case. Firefox and Safari
have no Share folder (the browser cannot give a page a folder). Windows
turns the drive off with the policy "Do not allow drive redirection".

To print from the VM, with **Printer** on (the default):

1. In the VM, print to **Hangar (browser)** (Windows lists it as "Hangar
   (browser) (redirected …)"; it is the session's default printer).
2. The PDF then appears on the console's screen: **Open** shows it in a
   new tab of the browser, to read it or print it on your computer;
   **Save** keeps it (in Chrome and Edge on https you pick where, other
   browsers put it in their downloads).

Windows turns each print job into a PDF with its Microsoft Print to PDF
driver (there by default in Windows 10 and 11); Hangar names it after the
VM and the time, `<VM> print 2026-12-03 101542.pdf`. The notice stays until
you open, save or close it, also in fullscreen, and says why when a job did
not arrive (the session ended, or the job was larger than 128 MiB). Every
job is in the console's **Files** panel too (a dot on the button), in the
browser's memory, until you remove it or close the console. Windows turns
the printer off with the policy "Do not allow client printer redirection".

### The image library

Hangar keeps disk images and ISOs in one namespace, `hangar-library` by
default. The Library view creates it on first use, with the RBAC that
lets every folder clone from it (`datavolumes/source`).


### Clipboard sharing

Copy and paste between your computer and a VM's graphical console is a
per-VM switch (Configure, or the New VM wizard's last step). It runs a
KubeVirt hook sidecar (KubeVirt's own `sidecar-shim` image and a small
script in a ConfigMap of the VM's folder) that gives the VM a
`qemu-vdagent` port. It needs:

- KubeVirt's `Sidecar` feature gate. It is cluster-wide (anyone who may
  edit VMs can then add hook sidecars): Hangar asks before turning it on,
  and only a user who may update the KubeVirt resource can;
- spice-vdagent in the guest and an unlocked desktop session;
- a restart of the VM.

On plain http the browser lets Hangar write your clipboard only right after
a key press or click in the console.

### KubeVirt features

Settings → Features lists KubeVirt's feature gates in plain words: on or
off, how mature each one is (GA features are always on; Alpha ones only when
listed in the KubeVirt resource; Beta ones only when listed up to KubeVirt
v1.8, and unless disabled from v1.9), what it unlocks in Hangar and
which VMs use it, next to the cluster settings some of them need
(LiveMigrate updates, live updates, hot-add ceilings, where UEFI and TPM
state is kept, the default behaviour on host maintenance). The maturity
table is per KubeVirt minor version (v1.7 to v1.10, taken from their
sources); for another version Hangar says the maturity is unknown. A user who may patch the
KubeVirt resource turns a feature on or off there: Hangar changes only the
feature gate lists (featureGates, disabledFeatureGates), read fresh before
writing, and never writes
`HotplugVolumes` together with `DeclarativeHotplugVolumes`. Controls
elsewhere that need a feature that is off are disabled with the reason and
a link to it.

### Published ports

Configure → Published ports makes a VM's ports reachable through a
Kubernetes Service that selects its pod (KubeVirt's `vmi.kubevirt.io/id`
label, as `virtctl expose` does) and is owned by the VM, so it goes with it:

- **inside the cluster** (ClusterIP): `<vm>-cluster.<folder>.svc`;
- **on every host's port** (NodePort, 30000-32767): if firewalld runs on the
  hosts, open that range there (the node agent tells Hangar where it runs);
- **on an address of its own** (LoadBalancer): from an address pool an admin
  made, a MetalLB `IPAddressPool` with an `L2Advertisement`, or a Cilium
  `CiliumLoadBalancerIPPool` with a `CiliumL2AnnouncementPolicy` and
  Cilium's L2 announcements on. Hangar never creates a pool, and never uses
  k4all's `k4all-ingress-pool` (the ingress's own address);
- **at a web address through the ingress** (an Ingress `<vm>-web-<hash>`, for
  an HTTP port of the guest): `https://<name>/`, with TLS ending at the
  ingress. Through Traefik the address answers on HTTPS (443) only. The
  panel suggests `<vm>-<folder>.<ingress address>.nip.io`, a name public
  wildcard DNS resolves by itself. The certificate comes from a cert-manager
  issuer (a ClusterIssuer, or an Issuer of the folder), or is the ingress's
  default certificate, which browsers warn about. Hangar shows the address
  the name must point at, the certificate's state (from the Ingress and its
  Certificate, never the Secret) and tests the address once from the
  browser. Deleting the VM deletes the Ingress and cert-manager's
  Certificate; the certificate's Secret stays unless cert-manager runs with
  `--enable-certificate-owner-ref` (k4all's does not).

Only an adapter on the pod network with NAT (masquerade) or passt can
publish; a VM on a bridged or VLAN network has its own address there. When
the adapter lists `ports`, only those reach the guest: Hangar adds the
published ones, which the guest gets at its next restart. The guest must
listen on the port and its firewall allow it.

Roles: `hangar-viewer` reads Services, EndpointSlices, the address pools,
Ingresses and IngressClasses, cert-manager's Certificates, Issuers and
ClusterIssuers (no Secrets); `hangar-vm-operator` publishes (create, patch,
delete on Services and Ingresses); changing the adapter's port list is a VM
edit (`hangar-vm-admin`). A role bound per folder cannot list the
cluster-wide IngressClasses and ClusterIssuers: the panel then takes the
class by name and offers the folder's Issuers and the default certificate.
Who announces an address shows when the user may also read MetalLB's
`servicel2statuses` (metallb-system) or Cilium's L2 leases (kube-system);
Hangar's roles do not grant them.

### Delete protection

Configure → Options → Protection is Proxmox's protection flag: nobody can
delete the VM or its disks (from Hangar, kubectl, or by deleting the
folder) until it is turned off. Hangar labels the VM and its disks
`hangar.magesgate.com/protected=true`; a ValidatingAdmissionPolicy refuses
the delete. The label alone protects nothing, so Hangar offers the switch
only when the policy is installed (Settings → Delete protection says so):

```bash
kubectl apply -f distribution/protection-policy.yaml
```

Remove it with `kubectl delete -f distribution/protection-policy.yaml`.

Deleting a namespace that holds protected VMs or disks stops halfway: it
stays in Terminating until their protection is turned off. Headlamp's
Namespace page shows a "Protected from deletion (Hangar)" section with them
before you delete; Hangar itself offers no folder delete. CDI's temporary
claims (labelled `cdi.kubevirt.io/OwnedByUID`) copy the label and are left
deletable by the policy.

### Cluster objects for distributions

Each [GitHub Release](https://github.com/kalik1/hangar/releases) also
carries the cluster objects of that version, for distributions that
install them next to the plugin image:

- `hangar-cluster.yaml`: the roles and the delete protection
  (`distribution/rbac.yaml` and `distribution/protection-policy.yaml`);
- `hangar-node-agent.yaml`: the node agent (`distribution/node-agent`,
  built with kustomize), privileged, in its own file so a distribution can
  leave it out;
- `hangar-guest-bridge.yaml`: the guest bridge (`distribution/guest-bridge`,
  built with kustomize), with the bridge image of the same release, in its
  own file too.

The two in `hangar-system` share their Namespace object, and only it:
removing one must keep the namespace while the other is installed.

### On k4all

[k4all](https://github.com/gpillon/k4all) v2.7.0 and later install Hangar
with virtualization on: the plugin in Headlamp, the roles, the delete
protection and the node agent, from this repository's releases; v2.7.2 and
later the guest bridge too (`spec.features.virt.hangar.guestBridge: false` in
the ClusterConfig leaves it out). Nothing to
do; a ClusterConfig override from the file below can stay (k4all keeps its
own pin of the plugins it ships) or go. The version is k4all's: each k4all
release ships one Hangar release, and an override of the same image with
another tag is ignored.

Older k4all releases configure Headlamp through their ClusterConfig, so the
plugin survives k4all upgrades:
[`distribution/k4all-headlamp-overrides.yaml`](https://github.com/kalik1/hangar/blob/main/distribution/k4all-headlamp-overrides.yaml).

```bash
kubectl patch clusterconfig k4all-cluster-config --type merge \
  --patch-file distribution/k4all-headlamp-overrides.yaml
```

Helm lists replace, so the file repeats the k4all plugin's own
initContainer, volume and mount: keep its tag in step with the k4all
release. Headlamp must be `Managed` by k4all for the override to apply.

## Build

```bash
# IronRDP's web client, for the RDP console (Rust, wasm-pack and Node; see
# third_party/ironrdp/README.md): into plugin/vendor/ironrdp
third_party/ironrdp/build.sh

cd plugin
npm ci
npm run lint && npm run tsc && npm test && npm run build   # dist/: main.js, ironrdp/
npm run package                                            # the release tarball

# the image, from the repository root
podman build -f Containerfile --build-arg PLUGIN_VERSION=0.3.2 \
  -t ghcr.io/kalik1/hangar-headlamp-plugin:0.3.2 .

# the guest bridge (Go, bridge/go.mod's toolchain)
cd bridge && go vet ./... && go test ./... && cd ..
podman build -f Containerfile.bridge --build-arg BRIDGE_VERSION=0.3.2 \
  -t ghcr.io/kalik1/hangar-guest-bridge:0.3.2 .
```

`.github/scripts/bridge-e2e.sh <image>` runs the bridge's bundle on a
two-node kind cluster, as CI does (without KubeVirt: a stub of its VMI CRD).

`npm test` runs `headlamp-plugin test` (vitest with the plugin's own
configuration; plain `vitest run` lacks it).

Without `third_party/ironrdp/build.sh` the plugin still builds, without
`ironrdp/`: the RDP console then says it is unavailable. The image copies
the built `plugin/dist/` and `plugin/package.json` (no build inside it). CI
builds IronRDP once per pin and patch queue (cached) and hands the built
plugin to the image and the release; a weekly canary applies the patch
queue to IronRDP's master.

## Release

1. Set the version in `plugin/package.json` (`npm version <x.y.z>
   --no-git-tag-version` in `plugin/`), in the image tags of `distribution/`
   (the plugin's and the guest bridge's) and in this README; merge to main.
2. Tag main `v<x.y.z>` and push the tag. The
   [release workflow](https://github.com/kalik1/hangar/blob/main/.github/workflows/release.yaml) checks that the tag
   matches the files, runs CI, pushes the plugin and guest bridge images
   for amd64 and arm64, publishes a GitHub Release with the tarball, its
   sha256, its `artifacthub-pkg.yml` and the cluster objects
   (`hangar-cluster.yaml`, `hangar-node-agent.yaml`,
   `hangar-guest-bridge.yaml`), and commits that metadata to
   `artifacthub/hangar-headlamp-plugin/<x.y.z>/` on main for
   [Artifact Hub](https://artifacthub.io) (repository kind *Headlamp
   plugins*, URL `https://github.com/kalik1/hangar/artifacthub`).
   To claim the listing, set the repository ID from artifacthub.io in
   `artifacthub/artifacthub-repo.yml`. A new image's GHCR package
   (`hangar-guest-bridge` with 0.2.0) is private until its owner makes it
   public in the package settings.
3. A release candidate is a tag with a suffix, `v<x.y.z>-rc.<n>`: only
   `plugin/package.json` takes that version, and README.md and
   `distribution/` keep the pins of the last release. The workflow
   publishes the same images and assets as a GitHub pre-release, which never
   becomes the latest release, and commits nothing to `artifacthub/`; its
   `hangar-guest-bridge.yaml` runs the candidate's bridge image.

Design notes: [DESIGN.md](https://github.com/kalik1/hangar/blob/main/DESIGN.md).

## License

GPL-3.0-only: see [LICENSE](https://github.com/kalik1/hangar/blob/main/LICENSE).

The plugin folder also carries IronRDP's web client, MIT OR Apache-2.0, in
`ironrdp/<build>/`: its licenses (`LICENSE-MIT`, `LICENSE-APACHE`), its
commit and Hangar's patches (`SOURCE.txt`), and `THIRD-PARTY-NOTICES.txt`,
the name, version, license and license texts of every Rust crate and npm
package built into it ([third_party/ironrdp](https://github.com/kalik1/hangar/blob/main/third_party/ironrdp/README.md#third-party-notices)).
