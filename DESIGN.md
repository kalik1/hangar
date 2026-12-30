# Hangar: design

Hangar is a Headlamp plugin that gives KubeVirt and CDI the console of a
classic virtualizer. It is a separate addon from the k4all plugin: it works
on any cluster with KubeVirt, and k4all installs it like any other Headlamp
plugin (see README.md).

## 1. The idea

KubeVirt and CDI are a complete hypervisor stack without a console. People
who run VMs think in VMs, hosts, datastores, networks, ISOs, templates,
snapshots and consoles, not in PVCs, DataVolumes, NADs and pods. Hangar
speaks their language everywhere, and keeps Kubernetes one switch away:
the **Kubernetes** switch in the top bar shows the object names next to the
virtualizer words, adds a Kubernetes tab with the objects behind a VM and
the YAML editor, and lets the New VM wizard open the YAML before creating.

| Hangar says | Kubernetes object |
|---|---|
| Datacenter | the cluster |
| Host | Node |
| Folder | Namespace |
| Virtual machine | VirtualMachine (+ VirtualMachineInstance while running, + virt-launcher pod) |
| Template | a VirtualMachine labelled `hangar.magesgate.com/template: "true"`, kept off |
| Disk | PersistentVolumeClaim, usually created by a DataVolume |
| Datastore | StorageClass (+ CDI StorageProfile) |
| Image, ISO (library) | DataVolume/PVC labelled `hangar.magesgate.com/image: "true"` in the library namespace |
| Network | the pod network (NAT), or a Multus NetworkAttachmentDefinition (bridge, OVS, VLAN) |
| Size profile | VirtualMachineClusterInstancetype |
| Guest OS tuning | VirtualMachineClusterPreference |
| Snapshot, revert | VirtualMachineSnapshot, VirtualMachineRestore |
| Migrate (move while running) | VirtualMachineInstanceMigration |
| Maintenance mode | cordon the node, then migrate its VMs away |
| Host device (GPU, PCI, USB passthrough) | `gpus` / `hostDevices` in the VM, by resource name |
| Device mapping | an entry of the KubeVirt CR's `permittedHostDevices` (PCI by vendor:device, vGPU by mdev type, USB by vendor/product) |
| Give a device to VMs | the node agent binds it to vfio-pci on its host (ConfigMap `hangar-system/hangar-passthrough`) |
| Give a disk to a VM | a local Block PersistentVolume on `/dev/disk/by-id/...` + a PVC in the VM's folder |
| Power policy | `spec.runStrategy` |
| On host maintenance | `evictionStrategy` |
| Guest customization | cloud-init NoCloud user data |
| Options (Proxmox) | `startStrategy`, `domain.clock`, `devices.inputs`, `features.acpi`, `firmware.uuid/serial` + `domain.chassis`, `spec.preference` |
| Protection | the label `hangar.magesgate.com/protected=true` on the VM and its disks, enforced by a ValidatingAdmissionPolicy (`distribution/protection-policy.yaml`) |
| Hot-plug, hot-add | hot-pluggable volumes (`DeclarativeHotplugVolumes`), more sockets/memory up to `maxSockets`/`maxGuest` (live update through a live migration) |
| Shared folder | `devices.filesystems[].virtiofs` + a PVC, ConfigMap or Secret volume |
| Datacenter features | the KubeVirt resource's `developerConfiguration.featureGates` |

## 2. Screens

One Headlamp route, `/hangar/:view?/:a?/:b?/:c?`, so the app shell stays
mounted while you move: the inventory tree keeps its state, the metrics
history keeps growing, the tasks keep being followed.

- **Top bar**: product mark, datacenter (cluster) with host and VM counts,
  search across VMs (name, IP, host, tags, notes) and hosts, the Kubernetes
  switch, New VM. Below it the views: Dashboard, Virtual machines, Hosts,
  Storage, Networks, Flavors, Tasks & events, Settings.
- **Inventory tree** (left, resizable, can be hidden): datacenter → folders
  → VMs and templates; in the host views, datacenter → hosts → the VMs
  running on each. LEDs show power state. Arrow keys move, Right/Left
  expand/collapse, Enter opens, right-click or the context-menu key opens
  the VM's menu.
- **Recent tasks** (bottom dock): every operation started from Hangar, with
  its outcome confirmed from the live objects (see 4).
- **Dashboard**: CPU, memory and storage capacity (used, allocated to VMs,
  overcommit), VM states, hosts with usage, alarms, recent tasks.
- **Virtual machines**: sortable list with power state, guest
  OS, folder, host, IP, vCPU, memory, storage, CPU usage sparkline, uptime,
  tags; filter by state and text; bulk power on, shut down, restart,
  suspend, resume, power off, delete; right-click menu.
- **VM page**: the faceplate (3), a "restart to apply your changes" bar
  when KubeVirt reports RestartRequired, then tabs:
  - Summary: guest (agent: OS, kernel and architecture, host name, time
    zone, the agent's version and since when it is connected, IPs per
    interface, saying when they do not come from the agent, the users
    logged in with their names on hover, filesystems with usage and a
    warning at 85 %; through the guest bridge, the load averages and a
    clock more than 5 s off the host's; without an agent, how to install
    it for the guest's OS; with one that does not respond, how to restart
    it), hardware and devices, notes (edit in place), tags, usage,
    "Reachable at" (each address the VM answers on, with the line to copy:
    `ssh -p 30022 user@host`, `http://192.0.2.10/`, the cluster DNS name, its
    own address on a secondary network), placement and policies (host,
    folder, power policy, maintenance behaviour, live-migration capability
    and why not), recent tasks.
  - Console: graphical (noVNC) and serial (xterm.js) consoles, embedded or
    in their own browser window (a pop-up on the route
    `/hangar-console/:namespace/:name/:kind`, no app bar or sidebar, one
    window per VM: opening it again brings it back). While the window is
    open the Console tab steps aside (KubeVirt serves one client per VM;
    the windows tell each other through a BroadcastChannel). If the browser
    blocks pop-ups the console opens in an in-page window (Headlamp
    activity) that says so. The console types come from one list
    (`console/kinds.ts`: name, icon, paths, permission, session behaviour,
    component); a type the user's role does not allow (its subresource:
    `vnc`, `console`, or the guest bridge's `rdp`) stays in the switch,
    disabled, with the reason. Each type checks its own subresource, in
    the switch and in the Actions menu: "Open serial console" follows
    `console` (it followed `vnc` before Hangar 0.3.0; Hangar's roles grant
    both together, so only a hand-made role sees a difference).
  - Resize the desktop to the window (a toolbar switch next to Fit): the
    console asks for the size of its screen over VNC (RFB SetDesktopSize,
    the ExtendedDesktopSize extension; QEMU passes it to the display
    device, which only virtio-gpu takes) and the guest's desktop follows
    the window, the pop-up or the embedded console, with no guest agent.
    On by default with the VirtIO video card and a server that announced
    ExtendedDesktopSize; the choice is kept per VM in the browser. Requests
    wait 300 ms after the last resize, never go below 640×480 and keep the
    width in steps of 8 (the width CVT modes take); a size the guest
    answered with another is not asked again until the window changes. A
    request with no change in 5 s says once that the guest did not change
    its resolution (from 90 s after a power-on, while firmware and boot
    loader ignore requests) and the screen is scaled meanwhile. With VGA,
    Bochs, Cirrus or ramfb the switch is disabled; a click on it says why,
    with a one-click change to VirtIO (at the next restart) for users who
    may patch the VM. noVNC keeps the extension private
    (`console/desktopSize.ts` is the one place that reaches into it), so
    its own `resizeSession` stays off. The wizard gives desktop guests (an
    image or installer named Workstation, Desktop, KDE…) the VirtIO card
    where the `VideoConfig` gate is on. Windows is offered the checkbox
    unchecked (it needs viogpudo from virtio-win) until its lab test,
    kalik1/hangar#19, passes (`WINDOWS_VIRTIO_VIDEO_DEFAULT`).
  - Remote desktop (RDP), the third console type (`console/rdp/`), with
    the guest bridge. While the VM runs and no session is open, its screen
    is a sign-in form ("Sign in to <vm>": user name, password, Connect);
    the user name is remembered per VM in the browser
    (`hangar.console.rdp-user/<cluster>/<namespace>/<vm>`, next to the
    resize choice), the password is never stored and is dropped once
    IronRDP has it. Connect opens IronRDP's `<iron-remote-desktop>` in the
    screen at the screen's size in device pixels and the screen's scale
    factor (devicePixelRatio in 25 % steps; `console/rdp/autoResolution.ts`),
    with Display Control, the picture scaled to fit; while the
    `autoResolution` setting is on, the desktop follows the screen (a
    ResizeObserver, devicePixelRatio changes) through Display Control: a
    request goes out once the size has been stable for 1.5 s, never less
    than 4 s after the previous one or the connection, latest size only
    (Windows 11's remote display driver crashed after three resizes in
    12 s). IronRDP resizes its canvas without telling its element, so the
    console watches the canvas and fits the picture again. It asks for
    H.264 (EGFX AVC420 through WebCodecs; IronRDP offers it only
    where the browser decodes it, and Hangar's IronRDP patch egfx-v10-avc420 offers it
    with the RDP 10 capability sets too, the only ones Windows 10 confirms
    H.264 for; their AVC444 is never decoded, so the guest docs ask to leave
    Windows' AVC 444 policy unset). The toolbar: status (with the desktop's
    size), Send Ctrl+Alt+Del, Clipboard, Files, Share folder, Mute, Settings,
    Disconnect, Capture mouse, Fullscreen, the keyboard indicator; the
    keyboard goes to the guest while the desktop has the focus, the mouse
    with absolute positions. When a session ends or cannot open, an
    overlay says why in plain words ("The VM refused the user name or
    password", "Nothing answers on the RDP port of the VM…", "You signed
    out of the VM", "Another connection took over this session…", how the
    guest bridge closed the connection) with Reconnect, which leads back to
    the sign-in; Connect waits 3 s after a session ended ("The VM is still
    closing the last session"), and a connection with nothing from the
    bridge for 20 s is closed with a message. The first
    open downloads IronRDP ("Loading the remote desktop client"); where it
    cannot load (Headlamp desktop) the console says the remote desktop is
    unavailable here. A viewer sees the type in the switch, disabled.
  - Remote desktop availability: before the sign-in, the console asks the
    guest bridge's `rdpprobe` whether the VM answers RDP (a kind's `check`
    in `console/kinds.ts`, run by `useConsoleAvailability` while a console
    of the VM is shown: at once, every 15 s, at once again when the VM
    restarts or its port changes; the bridge keeps answers 30 s). While it
    checks, and when the VM does not answer, the console's place says why
    (RDP off for the VM, no address yet, nothing on the port, no answer in
    time, not an RDP server, no guest bridge) with "Open the RDP settings"
    (Configure, `#rdp`) and, for a Windows guest on whose port nothing
    answers, "Turn on Remote Desktop", with the same dialog as Configure's
    (`console/rdp/GuestSetup.tsx`); a VM that does not run is left to the
    console, which offers to power it on; a role without `rdpprobe`, or a failed
    check, never blocks it. Once a console has been shown for the VM and
    its instance, a later failed check does not take it away
    (`useShownAvailability`). The switch lights the RDP button when the VM
    answers, with the address and port; a viewer, who may not connect,
    reads it in the disabled button's tooltip. The Actions menu offers
    "Open remote desktop" only for VMs with RDP on. In a cluster whose
    guest bridge does not serve `rdp` and `rdpprobe` (none installed, or
    an older one; the group's discovery, cached per cluster) the remote
    desktop disappears: a kind's `served` answers false and
    `useServedKinds` leaves it out of the switch, the Actions menu and the
    console routes (its path and window route show the graphical
    console). While discovery has not answered, or when the bridge does not
    answer, the kind stays, with the reason on its screen.
  - Configure → Remote desktop (RDP): Automatic (on for Windows guests by
    Hangar's guest OS detection, off for others), On or Off, and the port
    (empty: 3389), as the VM's annotations `hangar.magesgate.com/rdp` and
    `hangar.magesgate.com/rdp-port` (`model/rdp.ts`); read-only for users
    who cannot patch the VM. The guest bridge reads them with the same
    rule: both test it on `bridge/internal/rdp/testdata/settings.json`.
    Below them, "Console defaults": a switch per option the console offers,
    saved as `hangar.magesgate.com/rdp-defaults` (only the options that
    differ from Hangar's defaults, plus keys this version does not know;
    no annotation when nothing is left; written only when the defaults
    changed, so a mode or port change leaves a hand-written one alone).
    An annotation that is not a JSON object, or a known key that is not
    true or false, is called out with what the console uses instead.
    For Windows guests, "In Windows" (`views/vm/RdpSetup.tsx`) has the two
    things Hangar sets up in the guest through its agent: Turn on Remote
    Desktop, and 60 frames per second. Each shows its state, read from the
    guest when the panel opens (not polled: it starts PowerShell there),
    and its dialog lists what changes, value by value, before it changes
    it, then the result; Undo does the same. Without the role, the guest
    agent or a running VM, or on Windows Home, the section says why.
  - Remote desktop settings (toolbar → Settings, `console/rdp/RdpSettingsMenu.tsx`):
    a switch per option the console offers, at its effective value (the
    user's choice, else the VM's default, else Hangar's; a line under it
    says when it is the VM's default or the user's choice), "Reset to the
    VM's defaults", and Diagnostics. The user's choices are kept per
    cluster, namespace and VM (`hangar.console.rdp-settings/<cluster>/<namespace>/<vm>`,
    next to the user name), each as the user set it, also a value equal
    to the VM's default of the moment, so a later change of the VM's
    defaults never overrides an explicit choice (only "Reset to the VM's
    defaults" forgets them), and followed across windows of the browser. A connection
    opens with the settings of the moment; an option agreed when the
    session opens (`applies: 'next-connection'`), changed during it, is
    marked "Applies at the next connection" (a dot on the Settings
    button) with "Reconnect now", which ends the session and goes straight
    to the sign-in.
  - Remote desktop Diagnostics (`console/rdp/DiagnosticsPanel.tsx`): off by
    default, one switch for the browser (`hangar.console.rdp-diagnostics`).
    On, a panel under the screen shows the session (state, how long,
    desktop size, the settings it opened with), the graphics the VM
    confirmed (the graphics pipeline's version, whether it allows H.264,
    the updates by codec), the picture's codec, the video's pictures per
    second and bit rate, how fast they are shown (pictures received,
    decoded and painted, the time of each step), the websocket's throughput
    each way, the VM's address and RDP security (`rdpprobe`), the path
    through Headlamp, the IronRDP build and log level, and a log (the
    session's steps and IronRDP's lines), with "Copy report". Off, the
    console shows none of it and gathers nothing.
  - Remote desktop clipboard (`console/rdp/useRdpClipboard.ts`): text,
    formatted text (HTML) and pictures (PNG) both ways over RDP's clipboard
    channel; IronRDP converts to and from CF_UNICODETEXT, "HTML Format" and
    CF_DIBV5. Hangar owns it in every browser: the console hands
    `<iron-remote-desktop>` a backend module that wraps IronRDP's
    (`clipboardChannel.ts`), so every session gets Hangar's clipboard
    callbacks in place of the element's own (which has none on plain http
    and text only in Firefox and Safari). Ctrl+V (Ctrl+Shift+V,
    Shift+Insert) is kept from IronRDP, the browser's paste lands in a
    hidden field in the screen, its text, HTML and PNG go to the VM when
    they changed since Hangar last saw this computer's clipboard, then the
    VM gets the key (the modifiers went to it as pressed; those released
    meanwhile are released for it). In Chromium on https, once the user
    allows "see text and images copied to the clipboard", IronRDP's own
    watch gives the VM what is copied at once; what it reads passes through
    Hangar, which drops the read-back of what it just wrote from the VM.
    What the VM copies goes to this computer's clipboard when the browser
    allows it (the Clipboard API with the focus, or right after a key
    press; a copy command after Ctrl+C/X on plain http, text only), else it
    waits in the Clipboard panel (a dot on the button) with Copy to this
    computer and Save picture; the panel also sends text or a pasted
    picture. When the VM opens its clipboard (each session) it gets the
    newest content of either side, so a reconnect keeps it. The panel and
    the toolbar say what the browser allows: without the clipboard
    permission, Ctrl+V in the console still pastes, the VM's own Paste
    menu does not see this computer's clipboard.
  - Remote desktop file transfer (`console/rdp/useRdpFiles.ts`, the model
    in `fileTransfer.ts`): IronRDP's RdpFileTransferProvider over RDP's
    clipboard channel (FileGroupDescriptorW), one per session when the
    `fileTransfer` setting is on (`client.ts` `enableFiles`, before
    connect). To the VM: a drop anywhere on the screen (the provider's
    `handleDrop`: folders with what is in them, up to 1000 entries) or the
    Files panel's pickers (files; a folder through `webkitdirectory`) is
    checked first: files over 2 GB and names over 259 characters with their
    folders are left out (IronRDP would skip them on the wire and shift the
    other files' indexes). While the files wait for the paste (offered,
    answered by the VM's format list response, then 60 s, IronRDP's window)
    and while the VM pulls them, Hangar sends nothing else to the VM's
    clipboard, since any other format list replaces the files: the clipboard
    reducer's `files` hold (Ctrl+V gives the VM only the keys, IronRDP's
    watch is not forwarded, the Clipboard panel's Send waits). No answer
    within 10 s means the guest does not take files. Cancel (IronRDP patch
    file-transfer-cancel, `cancelUpload`) withdraws them, answers the VM's further requests
    with errors and empties the VM's clipboard. Sending waits while files
    are saved from the VM (offering files releases the VM's locks on its
    own). From the VM: the provider's `files-available` list, grouped into
    its top-level files and folders (`copiedItems`), each saved on demand
    and one at a time (its `cancelDownload` stops one): in Chromium
    on https into the file (`showSaveFilePicker`) or folder
    (`showDirectoryPicker`, under a name not taken there) the user picks,
    written as it arrives (Hangar's `DownloadStorage` is the provider's
    storage backend), elsewhere into IronRDP's own storage (the origin's
    private file system, else memory) and then the browser's downloads;
    that storage lives with the console, not the session. What the VM
    copies next replaces what was not saved. IronRDP's error messages are
    named in the panel (too large, not pasted in time, the VM stopped,
    refused, something else copied, unreadable, timed out, storage, session
    ended, cancelled). The Files panel (`FilesPanel.tsx`) lists generic
    rows (`transferRows.ts`, direction, progress, buttons by id), so other
    features that bring files from the VM list theirs in it too.
  - Remote desktop sound (`console/rdp/useRdpSound.ts`, the `audio` option,
    on by default): IronRDP's audio callback hands the console the guest's
    uncompressed PCM (stereo 16-bit at 48, 44.1 or 22.05 kHz, about
    1.4 Mbit/s while it plays) and its volume; Web Audio plays it
    (`soundPlayer.ts`): one output per console, made and woken in the
    Connect click (browsers start a page's sound only from a click), each
    block on the audio clock right after the last one, the first 100 ms
    ahead for the network's jitter, blocks beyond 0.5 s of waiting sound
    dropped so the sound keeps up with the picture (`sound.ts`). The
    guest's volume sets each side's level, Mute (toolbar) silences
    everything at once; the sound still waiting stops when the session
    ends. Off, the session asks the guest for no sound at all.
  - Remote desktop fullscreen and mouse capture (`console/useFullscreen.ts`,
    `console/FullscreenToolbar.tsx`, `console/rdp/useMouseCapture.tsx`):
    Fullscreen puts the whole console unit on the display, without the
    bezel, with Keyboard Lock (Chromium: Esc, the Windows key and system
    shortcuts go to the guest; holding Esc leaves); the toolbar then sits
    above the screen and slides in at the top edge (a 6 px strip), with a
    keyboard focus inside it, or while its Clipboard, Files, Share folder or
    Settings panel is open (the panels open inside the fullscreen element);
    it shows for 2 s when fullscreen starts. Capture mouse is Pointer Lock
    on IronRDP's canvas; a note at the top of the screen says "Right Ctrl +
    Right Alt releases it" for a few seconds. Those keys, by physical key
    code in either order, release the mouse and never reach the guest: the
    first one is held back until its partner comes (then neither goes) or
    anything else happens (another key, a click, the wheel, 300 ms: then the
    guest gets it first), so AltGr, which Windows reports as Left Ctrl +
    Right Alt, and Right Ctrl shortcuts type as usual
    (`console/rdp/releaseKeys.ts`). A partner that comes after the 300 ms
    still releases the mouse, but the first key has reached the guest by
    then (pressed, and released with the release): on purpose, so a game
    that uses Right Ctrl alone is never held up for long. The `captureFullscreen` option (default
    on) makes Capture mouse go fullscreen too; releasing leaves the
    fullscreen the capture entered, not one the user chose with the
    Fullscreen button. In fullscreen, a capture the browser ended (the
    window lost the focus) comes back with a click on the desktop, which the
    guest does not get. The session ending releases the mouse too.
    With the `relativeMouse` option (default on), a guest that announces
    relative mouse input (Windows 11 24H2 and later) gets the captured
    mouse's movement and buttons as RDP relative events while it hides its
    pointer (`console/rdp/relativeMouse.ts`, Hangar's IronRDP patches
    relative-mouse and server-input-flags); elsewhere the capture stays emulated and the capture's note
    and the settings menu say relative mouse is not supported by this
    guest.
  - Remote desktop shared folder (`console/rdp/useSharedFolder.ts`,
    `sharedFolder.ts`): with the Shared folder option on (off by default)
    and the File System Access API (Chrome, Edge, on https), a session
    announces the drive "Shared" through IronRDP's drive redirection
    (device 100; "Shared on Hangar" in Windows: every session names its
    client Hangar, `CLIENT_NAME` in `console/rdp/client.ts`, instead of
    IronRDP's "ironrdp-web"); "Share folder" in the toolbar (a panel: Choose a folder…,
    Share another folder…, Stop sharing) lets the user pick a folder with
    `showDirectoryPicker` (read and write), shared until the session ends,
    never kept. Until one is chosen the drive answers "not ready". IronRDP
    hands every file request of the VM to the page and the page answers
    with an NTSTATUS: create (the six dispositions), close, read, write,
    stat, list (`\dir\pattern`, with `*`, `?` and the DOS wildcards,
    ignoring case), volume (a fixed 1 TiB), set-basic (accepted, not
    kept), set-size, set-delete (on the last close; not a folder with
    entries) and rename (the browser's move(), or copy and remove where
    move() is missing or refused: headless Chrome 124 refuses it). Every
    path is confined to the folder before it is touched (`drivePath.ts`):
    `..` is refused (access denied), and so are drive letters, UNC and
    device paths, `/`, streams, wildcards and control characters in names
    (name invalid); the folder itself is never deleted or renamed.
    Requests run one after the other in their order, as IronRDP requires.
    Writes go to the file's writable (Chromium's `.crswap` swap file,
    hidden from the VM) and reach the file when the VM closes it, reads it,
    renames or deletes it, or the folder stops being shared. Where the
    browser has no API the button is absent and the setting disabled
    ("Chrome and Edge only"). In fullscreen its panel opens inside the
    fullscreen element, like Clipboard, Files and Settings.
  - Remote desktop printer (`console/rdp/useRdpPrinter.ts`, the model in
    `printJobs.ts`): with the Printer option on (the default) a session
    announces one printer, "Hangar (browser)", with the "Microsoft Print
    to PDF" driver (IronRDP's printer redirection, device 2: the shared
    folder is 100), so Windows renders each job to a PDF. IronRDP streams
    each job's bytes to the page (`printJobStreamCallbacks`: start, data,
    complete, error); one spooler per session collects them and the job
    becomes a row of the Files panel (ids `print-<n>`, before the file
    transfer's rows), named `<VM> print <date> <time>.pdf`. IronRDP keeps
    a job to 128 MiB (and a write to 16 MiB, and the print data waiting
    for the page to 128 MiB) and calls the error callback for nothing
    else, so an error is reported as "Larger than 128 MiB"; the spooler
    also stops collecting past 128 MiB itself. A job whose bytes do not
    start with `%PDF-` is offered to save as `.prn`, never opened. Open
    shows a PDF in a new tab from a `blob:` URL of type `application/pdf`
    (the browser's PDF viewer; the tab's opener is cleared), kept until the
    row is removed; Save writes to the file the user picks (Chromium on
    https) or the browser's downloads. Jobs still printing when the session
    ends are marked as lost. The Files button shows with the printer on
    even with File transfer off; its dot covers both. A notice over the
    screen (`PrintNotice.tsx`) tells of each job until the user opens, saves
    or closes it, or opens the Files panel: the newest that arrived, else the
    one on its way, and how many more wait in Files. It lies at the bottom
    right, above the guest's taskbar, clear of the file transfer's line and
    fullscreen's toolbar at the top; it does not resize the screen, and a
    press of the mouse on it leaves the keyboard with the VM.
  - Clipboard sharing (Configure → Clipboard sharing, or the wizard's last
    step): a KubeVirt hook sidecar (feature gate `Sidecar`, KubeVirt's
    sidecar-shim image, a script in the ConfigMap `hangar-clipboard-hook`
    of the folder) gives the VM a `qemu-vdagent` port with copy/paste and
    no mouse, so QEMU's VNC server and spice-vdagent in the guest share the
    clipboard through noVNC's extended clipboard. The port goes in as QEMU
    arguments because KubeVirt re-reads the hook's XML and drops
    `<clipboard/>`. In the console, Ctrl+V (Ctrl+Shift+V, Shift+Insert) is
    kept from noVNC, the browser's paste lands in a hidden field, the text
    goes to the VM when this computer's clipboard changed, then the VM gets
    the shortcut. What the VM copies shows in the console's Clipboard panel
    and goes to this computer's clipboard on https, or right after
    Ctrl+C/X in the console on plain http (a user gesture); otherwise the
    panel's "Copy to this computer" does it. VMs without it keep "Type
    text".
  - Guest: everything the QEMU guest agent reports, read every 30 s while
    the tab is open, from KubeVirt's API (the VMI's status, the
    subresources guestosinfo, userlist and filesystemlist) and from the
    guest bridge's `guestinfo` (`subresources.hangar.magesgate.com`, the
    agent's read-only commands). Sections: System (OS, kernel, host name,
    time zone, the guest's clock against the host's, the agent's version,
    since when it is connected, its commands and which are disabled), CPU
    (vCPUs online, each CPU's times, load), Memory (memory blocks next to
    the configured size), Disks and filesystems (the guest's disks matched
    to the VM's by serial, then PCI address, then libvirt's device name,
    with partitions and I/O counters; usage bars; freeze state), Network
    (the guest's interfaces matched to the VM's adapters by MAC, with
    addresses and counters; routes on qemu-ga 9.1 and later), Users,
    Devices and drivers (Windows, virtio-win drivers marked), SSH keys
    (read only: root, the VM's cloud-init users from its inline user data,
    passed as `sshUsers`, and the users logged in). Each section says where
    its data comes from and when it was read, and why a part is missing:
    the bridge is not installed (then the tab has KubeVirt's part and says
    what the bridge adds), the user's role lacks `guestinfo` on this VM (a
    SelfSubjectAccessReview that names the VM; `hangar-viewer` grants it),
    the agent is not connected (with how to install it), the agent does not
    respond (from the bridge's health, never from `AgentConnected`, which
    stays True on a broken agent; with the restart line, and KubeVirt's
    data marked as possibly stale), a command the guest blocks (with the
    guest-side change for its OS: on RHEL-family guests a `sed` that adds
    the commands to `FILTER_RPC_ARGS`, or the systemd drop-in that empties
    it, each followed by the agent's restart), or a command too new for
    the guest's agent (with the version it needs).
  - Files: the VM's folders next to a folder of this PC, through the guest
    bridge's `guestfiles` (the agent's file commands; listings, stat, mkdir,
    rename, chown and delete through `guest-exec`) and the browser's File
    System Access API (Chromium and Electron; the folder is kept in
    IndexedDB, the browser asks for permission again). Each pane has its
    roots (the guest's mount points from `guestinfo`, the drives on
    Windows), a path bar, sorting and a filter. Copies go both ways by
    buttons or by dragging between the panes, and files dropped from this
    PC's file manager land in the VM's folder; folders are walked on both
    sides, and the overwrite questions (replace, skip, keep both, apply to
    all) come before the first byte moves. Uploads write chunks of 1 MiB:
    the first at offset 0 with `truncate`, each next at the size so far, a
    failed one again at the same offset (the bridge's writes are
    idempotent, which also carries a copy through a live migration's 503s);
    keep both creates the new name exclusively first. On Linux the bridge
    makes a new file itself, with mode 0644, before the agent opens it: the
    agent gives what it makes 0666, whatever its umask, and a `chmod` after
    the upload would leave a moment in which others can write to it. Where
    the guest blocks `guest-exec` nothing lists the folder nor sets a mode:
    the tab reads one byte of each name to find what an upload would
    replace, does not offer keep both, the owner or the SHA-256, and asks
    before it makes a file that every user of the guest can change.
    Downloads read 3 MiB
    at a time until the bridge says end of file. An optional SHA-256 check
    hashes the bytes as they go against the guest's `sha256sum`
    (`Get-FileHash` on Windows). Each copy is a task in the tasks dock
    (progress, speed, time left, Cancel; one copy at a time per VM); a
    cancelled upload deletes a file it created and says when a replaced
    one is left incomplete. Above 200 MB the tab warns that the agent
    channel is slow (about 13 MB/s up, 19 MB/s down) and points disk images
    to Storage. On Linux, what Hangar creates gets the folder's owner, the
    agent's (root) or one typed in (chown after the last chunk). "Edit on
    this PC" saves a VM file to this PC with a writable handle, watches it
    (`FileSystemObserver` where the browser has it, `getFile()` every 2 s),
    and writes a save back on a click or on every save, after checking the
    VM copy against the version read (size and mtime, then the SHA-256):
    when both changed, keep the VM's, overwrite it, or save both. Editing
    ends with the page. Firefox and Safari get the VM pane with upload, a
    download (`showSaveFilePicker` where there is one, else a plain
    browser download) and "Replace with a local file", which checks the
    VM copy against a download made in this page. The tab shows only what
    the agent reaches: on Fedora and the RHEL family SELinux confines it
    (`virt_qemu_ga_t`), a listing it could not read whole is marked
    partial with the count it read, a denied write outside /tmp and
    /var/tmp says why, and the tab shows the guest-side change (a CIL
    module that puts the agent's domain in `files_unconfined_type`, and the
    drop-in that empties `FILTER_RPC_ARGS`) with its revert and its cost:
    with it, whoever has `hangar-guest-admin` on the VM reads and changes
    every file as root. The bridge relabels what it creates
    (`restorecon`). Commands the guest blocks come with the two ways to
    enable them; Windows and Debian or Ubuntu say that the agent runs as
    SYSTEM or root. The tab needs `hangar-guest-admin` on this VM (a
    SelfSubjectAccessReview per verb that names it, so `resourceNames`
    bindings count); without `update`, `create` or `delete` those actions
    are off. Transfers sit behind one interface (`FileChannel`), so another
    channel can take the bridge's place.
  - Configure: CPU/memory/size profile, firmware and TPM (with persistent
    UEFI variables and TPM state), CPU flags (require/disable, with the hosts
    that offer each flag from KubeVirt's node labels), reservation and
    limits, hot-add ceilings and, for a running VM, what applies at once
    (more sockets up to maxSockets and memory between the boot size and
    maxGuest go in through a live migration; the rest at restart, with the
    reason); disks and CD/DVD (add new, attach existing, insert an ISO,
    expand, eject, remove, delete; while running with DeclarativeHotplugVolumes:
    VirtIO/SCSI disks in and out, ISOs into an empty drive that existed at
    power-on; per-disk cache, I/O mode, own I/O thread, serial, read-only,
    shareable, error policy, block size; I/O threads and multi-queue for the
    VM); network adapters (network, model, MAC, link up/down on every
    binding but SR-IOV, live; multi-queue); Devices (headless, video card,
    audio, VirtIO RNG, i6300esb watchdog, pvpanic, VSOCK, host metrics);
    Shared folders (virtiofs from a disk, ConfigMap or Secret, with the
    guest's mount command); vGPU display and boot framebuffer for mediated
    GPUs; Options (delete protection, start paused, clock, tablet pointer,
    ACPI, SMBIOS, guest OS tuning); machine type (`domain.machine.type`:
    the types the hosts report through machine-type.node.kubevirt.io that
    match the KubeVirt resource's emulatedMachines, else KubeVirt's
    defaults q35*/pc-q35*, with the datacenter default; restart-only; a
    running VM keeps its resolved type when it moves, because its pod asks
    for hosts that offer it). Pod-network adapters: the NAT range
    (`networks[].pod.vmNetworkCIDR`, KubeVirt's default 10.0.2.0/24) must
    not overlap a host's pod range (CiliumNode spec.ipam.podCIDRs, else
    Node podCIDRs, else pod addresses), the service range (ServiceCIDR,
    else a /16 around the kubernetes Service) or a host address, or the VM
    cannot reach them (k4all #72: a Cilium host's pods in 10.0.2.0/24). The
    wizard picks 10.0.2.0/24 when free, else 172.31.254.0/24 downwards
    (shown behind the Kubernetes switch); Configure warns about an
    overlapping adapter with a fix (next restart). Controls whose KubeVirt feature gate is
    off are disabled with one line and a link to Settings → Features, but
    can always be turned off. Where Proxmox has an option KubeVirt lacks
    (start order, KVM on/off, SPICE, hibernation, disk QoS and SSD
    emulation, ROM-Bar, x-vga, vIOMMU, USB hot-plug), Hangar says so where
    a user looks for it. DNS of
    the pod network adapter (what the guest gets by DHCP — cluster DNS,
    search domains, the hosts' domains — and the VM's dnsPolicy/dnsConfig:
    cluster first, the host's servers, or only listed servers; also in the
    wizard's Network step); boot order; power policy, maintenance behaviour, shutdown timeout, host
    pinning; tags; cloud-init. **Published ports** (below).
  - Snapshots: take, revert, delete.
  - Monitor: CPU and memory over the last 30 minutes.
  - Events: of the VM and everything behind it, in plain words.
  - Kubernetes (with the switch on): related objects, links to Headlamp's
    own pages, Edit YAML.
- **New VM wizard**: name and folder (a new folder is created on the fly),
  operating system and boot source (library image, ISO install, URL,
  container registry, empty disk), CPU and memory (custom or size profile,
  firmware, TPM), disks and datastore, network adapters, guest
  customization (form or own cloud-config), review with power policy and
  maintenance behaviour, Create (or Review YAML). The form adds the user
  `k4all` by default as a `users:` entry (cloud-init deprecates `user:`)
  with what an image's default user has (sudo without a password, bash
  where the OS has it), its password and SSH keys; with the user field
  empty the image's own default user gets them. Ubuntu and Debian images
  lack the QEMU guest agent: `packages` installs it. "Let the guest agent
  reach the whole guest" (off by default, not with an own cloud-config,
  `GUEST_AGENT_FULL_ACCESS`) adds, at first boot, a systemd drop-in with an
  empty `FILTER_RPC_ARGS` (every agent command on RHEL and Rocky), a CIL
  module where SELinux is on (`virt_qemu_ga_t` in `files_unconfined_type`
  with chown, fowner and fsetid: every file, the domain stays enforcing)
  and a restart of the agent, merged into the same `packages`,
  `write_files` and `runcmd` keys; the wizard states the trade-off
  (anyone with `hangar-guest-admin` on the VM can change every file as
  root). KubeVirt refuses
  inline user data over 2,048 bytes (`cloudInitUserMaxLen`): `createVm`
  (`api/cloudInit.ts`) keeps longer user data in a Secret of the VM's
  folder (`cloudInitNoCloud.secretRef`, key `userdata`) and refuses with
  the reason when it cannot make it; the review says so. It needs only
  `create` on Secrets (hangar-vm-admin): a dry run of the Secret first
  (refused: nothing is created), then the VM, which gives its UID, then
  the Secret with the VM as its owner, so the garbage collector deletes it
  with the VM and nothing is patched; if that Secret still fails, the VM
  is deleted again. A VM created running waits for the Secret that long
  (the kubelet retries the mount). No Hangar role reads Secrets. On k4all, guest
  customization also asks for k4all's metadata service on 169.254.169.254
  (on by default when k4all's ClusterConfig turns it on:
  `spec.features.virt.metadata.enabled`, read instead of looking for the
  admission policy, whose name is k4all's own detail): the template label
  `k4all.magesgate.com/metadata: enabled`, `chassis.asset: OpenStack Nova`
  (cloud-init looks for the service only with it) and a ServiceAccount
  picker (label `k4all.magesgate.com/service-account`, the folder's
  `default` without it). The cloud-init disk stays: VMs in folders that
  enforce PodSecurity baseline or restricted are not injected and keep
  using it (D8). The VM summary says whether the VM gets the service, what
  it serves (instance-id = the VM's UID, cloud-init data, tokens) and why
  not (service off, not asked or opted out with
  `k4all.magesgate.com/metadata: disabled` under scope All, no pod network
  adapter, PodSecurity). k4all's Warning Events on the VM (reason
  `Metadata…` from a k4all component) are history, not state: k4all
  cannot clear them, they fade with the Event TTL (an hour by default).
  They become notes with their age ("k4all, 12m ago: …"), the newest of
  each reason, and those older than the running instance are dropped;
  `MetadataNotServed` marks the VM not served only when Hangar cannot read
  the folder, whose labels are current, and `MetadataChassisAsset` is left
  to the spec check below. Hangar does not read the `k4all-md-<vm>` Secret
  for the current state: even metadata only needs `get` on Secrets, which
  also returns their data (user-data, tokens), and a viewer role must not
  need that. k4all sets the asset tag on the VMs
  it serves when they have none; a tag of the user's wins, and then
  cloud-init never looks for the service: the summary and the SMBIOS row
  and dialog say so for VMs that get the service.
- **Clone, clone to template, new VM from template**: every persistent disk
  is copied with CDI; the copy gets a new fixed MAC on its NAT adapters
  (none on the others), a new firmware UUID and serial, and its own
  hostname in cloud-init. User data the source keeps in a Secret goes into
  a Secret of the copy's own, in the same order: never inline, where
  anyone who may read the VM would see it. Reading the source's Secret
  needs `get`, which no Hangar role gives; without it the dialog says what
  the copy gets: in the same folder the source's Secret (its hostname,
  gone with the source), in another folder no cloud-init user data (a
  reference to a Secret that is not there would keep it from starting).
- **Hosts**: list with state, VMs, CPU and memory usage, hardware; host
  page with resources (used and allocated), its VMs and whether each can
  move live, usage charts, events, **Enter/Exit maintenance mode**.
  Its **Hardware** tab lists what the node agent reads on the host: PCI
  devices by kind (graphics and accelerators, storage controllers with
  SAS/SATA/NVMe named as such, network, USB controllers, audio, other;
  bridges and chipset on request), each with address, IDs, driver, IOMMU
  group, SR-IOV relations and vGPU profiles, and a state with an LED: with
  the host (its driver), preparing, ready for VMs (and in which mapping),
  in use by a VM (link), kept for the host (its disk controller, the NICs
  that carry its addresses, their IOMMU groups) with the reason. Actions:
  **Give to VMs** (the device and its IOMMU group mates; joins the
  mapping of identical devices or creates one), **Give back to host**,
  **Offer to VMs** for USB devices and vGPU profiles, **Give to a VM** for
  free disks, **Take back**, **Reload devices**. Banners say when the
  IOMMU is off (on k4all with a link to the addon's node settings,
  `/k4all/settings/nodes`, which adds the kernel arguments), when KubeVirt's
  passthrough gate is off, and when devices were prepared after KubeVirt's
  agent started (so VMs may not get them).
- **Device mappings** (from Hosts): what VMs can ask for, Proxmox's
  resource mappings: name, kind (GPU, PCI device, vGPU profile, USB
  device), what it matches, free of total per host, the VMs asking for
  it; rename, delete. **Add device** (button, empty state, and "Add
  another host's device" on a PCI mapping's row) is the way in from the
  datacenter: kind (GPU or accelerator, storage controller, network
  controller, other PCI, USB device, vGPU profile, host disk), then the
  exact devices across the hosts (live inventory, filter by host, each
  with driver, IOMMU group, state, and why it cannot be given), then the
  mapping (new; identical PCI devices always share theirs), then review.
  It runs the Hardware tab's flow on every chosen host in parallel (one
  task per host), then creates the mapping once or reloads each host. A VM's **Configure** has a Host devices panel: the
  devices it asks for and the physical one it holds while running, Add
  (pick the mapping with its free count per host, optionally only one
  host), Remove; its Summary lists them.
- **Storage**: four sections, each deep-linkable as
  `/hangar/storage/<section>` (old `/hangar/library` and `/hangar/templates`
  links redirect here):
  - *Datastores*: StorageClasses in plain words (type, live migration,
    snapshots, expansion, how disks are copied, what happens to deleted
    disks) with honest capacity: for TopoLVM thin pools the node annotations
    report the overprovisioning limit, so Hangar reads the real pool usage
    from the topolvm-node metrics (needs `pods/proxy`) and says when it
    cannot; Ceph pools show usable space after replication and the
    cluster's health. Actions: New datastore (a StorageClass copied from an
    existing one of the same driver, so its secrets come along; pick the
    Ceph pool or TopoLVM device class, reclaim, binding, expansion; YAML in
    Kubernetes mode), make one the default for new VMs
    (`storageclass.kubevirt.io/is-default-virt-class`, which CDI prefers to
    the cluster default), delete an empty one.
  - *Disks*: every disk with the VM using it, folder, size, datastore and
    the host of local ones, its volume snapshots and state; unattached disks
    are flagged; move to another datastore, expand, attach an unattached
    disk to a VM of its folder, delete (DataVolume first, then the PVC). CDI
    internals (`prime-*`, scratch, tmp) are hidden.
  - *Images*: the library, disk images and ISOs in the library namespace;
    import from a URL or a container registry, upload from the browser
    (upload token, then the file straight to CDI's upload proxy with
    progress), edit name and OS, delete, New VM from an image; CDI
    DataSources and DataImportCrons as boot sources. It creates the library
    and its sharing RBAC on first use and repairs the sharing if it is
    missing.
  - *Templates*: VMs labelled `hangar.magesgate.com/template`, with guest
    OS, folder, size, disks and their datastores; New VM from a template,
    edit, clone into another template, convert back to a VM, delete; New
    template from a powered-off VM (clone it or convert it).
  - Ceph-backed datastores and disks link to the Ceph plugin (pool, RBD
    image) when that plugin is installed: Hangar finds its routes
    (`/ceph/pools/:pool`, `/ceph/rbd/:pool/:image`) among the routes
    Headlamp registered, so a missing plugin never gives a dead link.
- **Networks**: the pod network and the Multus networks parsed from their
  CNI config (type, bridge, VLAN, MTU, folders, VMs using them); create a
  bridge/OVS network offering only what the hosts have (nmstate
  NodeNetworkState, ovs-cni resources); delete when unused; every
  published port of the datacenter (`/hangar/networks/ports`: VM, port,
  how, address, state, conflicts: a guest port published twice the same
  way, an address and port two Services claim, a Service whose VM is
  gone); a per-host panel of NICs, bonds, VLANs and bridges.
- **Published ports** (VM → Configure; `src/model/ports.ts`,
  `src/api/ports.ts`): a Service per VM and way of publishing,
  `<vm>-cluster` (ClusterIP, "inside the cluster"), `<vm>-nodeport`
  (NodePort, "on every host's port") and `<vm>-lb` (LoadBalancer, "on an
  address of its own", `allocateLoadBalancerNodePorts: false`), labelled
  `app.kubernetes.io/managed-by: hangar` and `hangar.magesgate.com/vm`, owned
  by the VM (controller, blockOwnerDeletion false, as `virtctl expose`
  from KubeVirt v1.9), so deleting the VM deletes them. Other Services that
  select the VM's pod show read-only. Ports: presets in the order the guest
  OS suits (SSH first for Linux, RDP and WinRM for Windows), lists and
  ranges expanded to one Service entry each (at most 100 at once), TCP or
  UDP; duplicates and guest ports the VM already publishes that way are
  refused; a chosen host port is checked against the Services the user can
  see. Only a pod-network adapter with masquerade or passt publishes (a
  pod bridge has no pod address; Multus adapters have their own address,
  shown instead). When the adapter lists `ports` (or `portRanges`), only
  those reach the guest: Hangar adds the published ones (a VM edit, at the
  next restart, with "Restart now"); a published port missing from the
  list is flagged on its row. LoadBalancer pools: MetalLB IPAddressPools
  and Cilium CiliumLoadBalancerIPPools with their free addresses (the
  controller's count, `status.availableIPv4` or `cilium.io/IPsAvailable`),
  those that cannot serve the VM's Service with the reason
  (serviceAllocation, serviceSelector, turned off, full), never
  `k4all-ingress-pool`; with no usable pool the mode is off and says what
  an admin creates for the CNI. Hangar always names the MetalLB pool
  (`metallb.io/address-pool`), so MetalLB never picks the ingress's; a
  Cilium pick with MetalLB also installed gets Cilium's class
  `io.cilium/l2-announcer`, which MetalLB leaves alone. Each row's live
  state, from objects polled every 5 s while the panel is open: the
  Service (the publish change's pending → done | failed row), the VM behind
  it (EndpointSlices: ready, not ready yet, off, its pod not selected), the
  allocated host port and every host's address (IPv4 unless the guest has
  IPv6) with firewalld's warning (the node agent reports it; k4all's
  `k4all-cni-firewalld` opens only the CNI's ports), the LoadBalancer
  waiting / assigned (address, pool) / announced (MetalLB: ServiceL2Status
  or the speaker's `nodeAssigned` Event; Cilium: the holder of the lease
  `cilium-l2announce-<ns>.<svc>` in kube-system) / failed (MetalLB
  `AllocationFailed`, Cilium `cilium.io/IPAMRequestSatisfied=False`, in
  words). Every change is also a task.
  **A web address** (H-08b, `src/model/web.ts`, `src/api/web.ts`): an HTTP
  port of the guest at `https://<host>/` through the cluster's ingress, one
  Ingress per address (`<vm>-web-<hash5 of the host>`, owned by the VM,
  labelled like the Services), whose backend is the VM's `<vm>-cluster`
  Service (its port is added when missing, so the selector and the "VM
  behind it" state are the same). TLS ends at the ingress; a guest serving
  only HTTPS publishes on its own address or a host port instead. The class
  is the default one, else the only one, else the user picks; through
  Traefik's controller (`traefik.io/ingress-controller`) the Ingress gets
  `router.entrypoints: websecure` and `router.tls: "true"`, so the VM is
  never reachable over plain HTTP through the ingress and no redirect
  Middleware is needed; other controllers get no controller annotation and
  their own behaviour applies. The host: a DNS-1123 name, no wildcard, not
  used by an Ingress Hangar can see; suggested `<vm>-<folder>.<ingress
  IPv4>.nip.io` (the address from an Ingress status of the class, else
  Traefik's Service). The certificate: a cert-manager ClusterIssuer or
  folder Issuer with its Ready condition (the annotation and `spec.tls` with
  `<ingress>-tls`; an ACME HTTP-01 issuer is refused for a nip.io name of a
  private address), or the ingress's default certificate with the browser
  warning said plainly and no `spec.tls`. The row: the address the name
  must point at (the Ingress's `status.loadBalancer`, or "waiting for the
  ingress to publish its address"), the TLS state from the Ingress and
  `certificates.cert-manager.io` (default / requesting / valid until /
  failed / unknown: no right to read Certificates, or a Secret made
  elsewhere), never from a Secret, and a one-time URL test: one no-cors
  fetch with a 5 s timeout, whose answer proves only that this browser
  reached the name and trusted a certificate for it; a failure cannot tell
  DNS, routing and TLS apart, so it says so next to a link that opens the
  address. Headlamp (v0.46) sets no Content-Security-Policy on its page
  (only `sandbox` on service-proxy responses); a policy that refuses the
  fetch (a `securitypolicyviolation`) hides the button.
- **Flavors** (`/hangar/flavors/vm|cpu|tuning`):
  - VM flavors: KubeVirt instancetypes grouped in families with plain names
    (Balanced, Burstable, CPU intensive, Memory intensive, Network
    functions, Real time, and Hangar's own), each size with vCPU, memory,
    CPU model, extras (dedicated CPUs, huge pages, NUMA, overcommit, GPU),
    the hosts that can run it (CPU manager, huge pages, CPU model, device
    resources from the node; on k4all a missing CPU manager or huge pages
    links to the addon's node settings, `/k4all/settings/nodes`) and the
    VMs using it. KubeVirt's flavors are
    read-only ("Make a custom copy"); Hangar's (label
    `hangar.magesgate.com/flavor-family`, cluster-wide or one folder) are
    created as a ladder of sizes from a purpose and a memory-per-vCPU
    ratio, edited, extended and deleted when unused.
  - CPU models: per host its maker and host model; presets with a verdict
    (Portable — every host, Portable per maker, Host model, Host
    passthrough); the cluster default (`spec.configuration.cpuModel`); the
    templates with their effective model and "Make portable"; the host ×
    model matrix with instruction sets. The wizard and Configure offer the
    same choice with the same verdict; a flavor with a model locks it.
  - Guest OS tuning: KubeVirt preferences, read-only, with the VMs using
    them.
- **Snapshots** (VM tab): a timeline from "Now" with reverts between
  snapshots; each snapshot says what it holds and whether it is quiesced
  (guest agent), crash-consistent or taken off; take, revert (shut down or
  power off first, optional safety snapshot, power on after), delete. When
  the cluster lacks something (CRDs, the KubeVirt `Snapshot` feature, a
  snapshot class for the datastore) the tab says exactly what.
- **Tasks & events**: all tasks, and the virtualization events of the
  cluster (VMs, instances, migrations, disks, snapshots, host processes).
- **Settings** (Datacenter settings, `/hangar/settings/features|protection`,
  where Proxmox has Datacenter → Options and vSphere the cluster's
  Configure tab):
  - *Features*: KubeVirt's feature gates grouped by what they unlock in
    Hangar (disks, devices, sharing, CPU and memory, network), each with an
    LED (on, off, always on), its maturity (GA, Beta, Alpha, Deprecated,
    Discontinued, or unknown), where it shows in Hangar and the VMs that
    use it; other gates listed in the KubeVirt resource, and the rest of
    the version's table on request. The maturity table is keyed by KubeVirt
    minor version (`src/model/gateTables.ts`: v1.7.0, v1.8.4, v1.9.1 and
    v1.10.0 sources; from v1.9 Beta gates are on by default and turned off
    through disabledFeatureGates); for
    another version maturity is "unknown" and an unlisted gate's state is
    unknown too. Next to it, the cluster settings those features need:
    LiveMigrate workload updates, vmRolloutStrategy, the hot-add ratio and
    ceilings, the VM state datastore (as KubeVirt picks it:
    vmStateStorageClass, else the default VM datastore, else the cluster
    default, RWO unless its profile offers RWX), the default eviction
    strategy. A user who may patch the KubeVirt resource (SelfSubjectAccessReview)
    turns a gate on or off after a confirmation that says what changes,
    flags Alpha features as experimental and lists the VMs that use it;
    Hangar reads the resource fresh and merge-patches only the
    featureGates list with its resourceVersion (retry on conflict), and
    never writes HotplugVolumes with DeclarativeHotplugVolumes. On k4all
    (its API group is served) the gates k4all's ClusterConfig turns on or
    off (the annotations `k4all.magesgate.com/feature-gates` and
    `k4all.magesgate.com/disabled-feature-gates` on the KubeVirt resource:
    the lists have a single manager) are read-only, "Managed by k4all —
    change it in the k4all addon", linked to
    `/k4all/settings/virtualization#feature-gates`; the others Hangar turns
    on and off as before, and k4all keeps them (it removes only its own).
    What k4all's operator applies (`model/ownership.ts`, managedFields,
    manager exactly `k4all-operator`) is read-only too: the VM state
    datastore and software emulation (links to the addon), the release's
    update methods ("set by the k4all release"). Those managedFields come
    from a GET of the KubeVirt resource (`api/managedFields.ts`):
    Headlamp's list hooks delete them from listed objects. cpuModel, evictionStrategy,
    vmRolloutStrategy and the device mappings stay Hangar's.
    Each switch has a row state (`ui/rowState.tsx`, idle → pending → done |
    failed): while the patch runs it shows the asked position and "Turning
    on"; then the state from the object the patch returned, kept
    (`api/kubevirtCopy.ts`, per cluster, the same copy device mappings keep)
    until the polled list has it; a failure puts the switch back and says
    why on the row, with a link to the k4all addon when k4all owns the gate.
  - *Delete protection*: whether the policy and its binding are installed
    (GET on both; "cannot tell" without the right to read them), how to
    install it, the protected VMs.

## 3. Look and feel

A machine room seen through a clean console. Pages are quiet and dense:
Headlamp's theme and font, light and dark, tabular numbers, hairline
panels, one icon set (mdi, bundled offline). The one loud element is the
**faceplate** at the top of a VM page: a dark band drawn like the front
panel of a rack server, with its ears and screws, the live console screen
in a bezel, the status LED, an asset-label strip (guest OS, CPU, memory,
storage, IP, host, folder) and hardware-like buttons (power, restart,
suspend, console) next to the Actions menu. The wizard's step rail and the
product mark reuse the same chassis colour.

Power state is a LED everywhere (tree, lists, faceplate, search), always
with a word next to it: green on, amber suspended, blue pulsing in
transition (no pulse with reduced motion), red error, hollow grey off.
Copy uses the words a virtualization admin uses, sentence case, verbs on
buttons; errors say what happened and how to fix it; destructive actions
confirm and say what is lost (delete asks to type the name).

## 4. Data and operations

- `src/api/data.tsx`: one provider watches the lists (Headlamp's list
  hooks: VMs, VMIs, migrations, nodes, PVCs, DataVolumes, namespaces,
  virt-launcher pods, snapshots, restores) and polls the slow ones
  (StorageClasses, instance types, preferences, StorageProfiles,
  NetworkAttachmentDefinitions, KubeVirt and CDI config) to keep the
  number of WebSockets low. Missing CRDs (404) turn features off (`has`).
  Headlamp (v0.46) deletes `metadata.managedFields` from every listed
  object: whatever reads ownership from them (what k4all owns) GETs the
  single object instead (`src/api/managedFields.ts`).
- `src/api/metrics.ts`: metrics-server, every 15 s while Hangar is open:
  each VM's virt-launcher pod (what the VM really uses on its host) and each
  host; 30 minutes of history in memory.
- `src/api/actions.ts`: every write is a **task** (`runTask`). The API call
  may succeed long before the outcome; a task can carry `until` (the VM is
  on/off/paused/gone, the migration succeeded, the import finished, the
  snapshot is ready, the restore completed), which `useTaskResolver`
  checks against the live objects every 5 s, with a timeout that turns the
  task into "check the target" instead of hanging. Tasks are kept per
  cluster in localStorage.
- VM edits (Configure) are pure functions on a copy (`src/model/edit.ts`)
  applied with a PUT carrying the resourceVersion: a concurrent change is
  refused, not overwritten. KubeVirt decides what applies live and flags
  RestartRequired for the rest.
- Delete protection (`src/model/protection.ts`, `src/api/protection.ts`):
  Configure → Options labels the VM, the dataVolumeTemplates of its disks
  (so disks created later carry it; CDI copies DataVolume labels to the
  PVC) and the existing DataVolumes and PVCs; on, the VM first; off, the
  disks first, so a deletable VM never has undeletable disks its
  deletion would hang on. CD/DVD media (per-VM ISO copies) are not
  protected. The admission policy refuses DELETE of labelled
  VirtualMachines, DataVolumes and PVCs (objectSelector on the old object,
  reason Forbidden). Hangar's delete flows disable delete for protected
  VMs and disks with the reason, bulk delete skips them, removing a disk
  from a protected VM keeps the disk (still protected; Storage → Disks can
  remove its protection), and a disk move labels the new disk and unlabels
  the old one before deleting it.
- Permissions: SelfSubjectAccessReviews (`src/api/permissions.ts`), cached
  5 minutes; actions the user's role does not allow are disabled with the
  reason. `distribution/rbac.yaml` has viewer, VM operator and VM admin
  roles.

### Moving VMs between hosts

`src/model/placement.ts` gives, for a VM and every host, two verdicts with
reasons: **live** (migration while running) and **powered off** (cold
migration). The VMI's `LiveMigratable` condition is the ground truth for
"live at all" and is reworded (`HostDeviceNotLiveMigratable` → "it uses a
device of its host"); per host Hangar adds what KubeVirt checks later:

- CPU: a host-model VM can go where the source's host model is offered for
  migration (`cpu-model-migration.node.kubevirt.io/<model>`) with every
  `host-model-required-features` of the source; an Intel → AMD move is named
  as such. Named models need `cpu-model.node.kubevirt.io/<model>`.
- maintenance (cordon), KubeVirt schedulable label, taints, the VM's node
  selector and affinity, a host pin;
- memory: allocatable minus what VM pods there request (and minus real use
  when metrics-server answers);
- devices (hostDevices, gpus): free units of each resource on the host
  (allocatable minus VM pod limits);
- disks: each PVC's PV node affinity tells which hosts can use it (TopoLVM,
  local PVs: one host, even when the PV says RWX), RWX without host
  affinity is shared, RWO without it is "network, one host at a time".

Live migration posts a VirtualMachineInstanceMigration (with
`addedNodeSelector` for a chosen host); its phase becomes the task's words
("Copying memory to the target host"). A powered-off move pins the VM to the
host (required node affinity) and restarts it; the task waits until it runs
there (`vmOnHost`), then Hangar lifts the pin (KubeVirt applies that live,
no restart) unless the user chose to keep the VM on that host. A VM that is
off keeps the pin until it starts. Free memory counts every pod's requests
on the host as the scheduler does (sidecar init containers, overhead), read
once when the dialog opens; without the right to list pods, VM pods only. Maintenance mode shows
the plan first: VMs that leave live and where, the others with the reason,
and optionally moves those powered off.

Disks move between datastores (`src/model/move.ts`, `src/api/move.ts`):
live with KubeVirt's volume migration (a blank DataVolume on the target,
then the VM's volume points at it with `updateVolumesStrategy: Migration`;
it needs the `LiveMigrate` workload update method in the KubeVirt CR), or
powered off with a CDI clone that the VM uses once it is complete. The new
DataVolume is owned by the VM and replaces the old `dataVolumeTemplates`
entry; the old disk is deleted after the switch when asked. The move is a
staged task (`diskMove`: copy → switch or cleanup) that the task resolver
advances, so it continues after a reload of the page that started it. A
powered-off move whose copies are not made yet ends instead when no page
followed it for three minutes: nothing in the cluster tells whether a VM that
is off was started and stopped meanwhile, and the move would copy its disk,
power it on and delete the old disk without anyone asking any more.
Datastore pickers say how far disks reach (shared, network, local) and with
more than one host offer a shared datastore first. Move disks disables a
datastore that no host offers where the VM's placement rules (node selector,
affinity with the host pin, taints) let it run, and names the hosts when only
some of them do (`datastoreFit`). The hosts are those of the StorageClass's
`allowedTopologies` and, with TopoLVM, the nodes annotated with its device
class; the room check counts the same ones. Where they are not known nothing
is disabled. Ceph pools (Rook) show
cluster health and usable space after replication.

**Hangar deletes no disk, and calls no move complete, on indirect evidence.**
The old disk goes only when the new one is seen to hold everything and the
VM, if it runs, to run on it: its launcher pod mounts the new claim and not
the old one. Without that proof both disks stay, and the task says so.

- A powered-off copy has its proof before the switch: CDI finished it, and the
  VM has not run since (below). A VM that the move shut down must also be seen
  to run again (the instance, not only its pod). A VM that was off already is
  not started for it: its old disk goes as soon as it names the copy.
- A live copy has it after. virt-handler of the target host
  (`migration-target.go`, `finalizeMigration`, KubeVirt 1.7 to 1.9) sets
  `migrationState.completed` on the instance and removes its
  `migratedVolumes`, and the instance then runs in the migration's pod. This
  lasts as long as the instance: KubeVirt deletes its migrations with it.
  What outlives it (`volumeUpdateState` on the VM), and the claim that the
  instance's `volumeStatus` names, are written when the copy is asked for.

So the change that points a VM to its new disks also notes them on the VM
(`move.hangar.magesgate.com/<volume>`: both claims, and for a live copy the
instance that ran on the old disk). Only that instance can give the proof,
which is noted too before anything is deleted. If the VM stopped or restarted
first, it may be on an empty disk (KubeVirt starts an Always VM there by
itself): the VM's page offers to put the old disk back or to keep the new one,
and the old disk is no longer owned by the VM, so it outlives it. Putting it
back removes the Migration strategy, or KubeVirt would copy the empty disk over
it. The page may also have been closed while the copy was finished and the VM
restarted later: the question is then a needless one, and nothing is lost.

A powered-off copy writes the disk in full, and on TopoLVM it must fit what
the thin pools really have free, on a host where TopoLVM still accepts it (the
Move disks dialog reads them as the storage views do, or says that it cannot).
CDI retries a failing copy for ever without calling it Failed: three restarts
of its pod, or ten minutes not running, end the move. Until the VM uses its copies they carry the
annotation `hangar.magesgate.com/moving`, and the VM must stay off: a clone
pod and the VM's pod on the same shared filesystem take its SELinux label
from each other, and what the guest writes after the copy is lost. So every
start in Hangar, whoever asks, is refused with the progress
(`diskMoveHold`), and the VM's page offers to cancel the move. A move that
ends early (failed, cancelled, or the VM was started outside Hangar) deletes
the copies, then starts the VM again on its old disks if it had shut it
down. Only copies with the annotation are ever deleted.

A VM started with kubectl, also while no Hangar page is open, must not be
switched to a copy that misses what it wrote. The annotation's value says how
the VM was off when the copy was made (`offMark`), and a VM whose value is
another one now, or is not known, keeps its old disk. The value is the time of
the VM's Ready condition while its reason is `VMINotExists`: virt-controller
(1.7 to 1.9) lets an instance go only after it wrote the VM's status with the
instance there, so every run, however short, gives the condition a new time.
A Manual or Once VM that was shut down in the guest keeps its finished
instance: there the value is the instance's uid. The change of the VM carries
the resourceVersion the check read, so a start in between refuses it. A live
move has the opposite condition: the VM must run, with no restart pending,
because KubeVirt copies nothing otherwise and the VM would start from an empty
disk. It also needs a host of the same CPU maker: KubeVirt 1.7.1 and later
start no migration to another one, whatever the CPU model.

## 5. Code layout

```
plugin/
  scripts/gen-icons.mjs      bundles the mdi icons the sources use (prebuild)
  scripts/gen-ironrdp.mjs    names the IronRDP build (pin + hash of its inputs), into
                             src/console/ironrdp.generated.ts (prebuild)
  vendor/ironrdp/            the built IronRDP web client (third_party/ironrdp/build.sh; git-ignored)
  src/index.tsx              registrations: sidebar entry, the route
  src/shell/                 HangarApp (layout), TopBar, Inventory, TasksDock, nav, settings
  src/views/                 dashboard, vms, vm (page, faceplate, tabs, dialogs, options,
                             devices, shared folders), hosts, storage (datastores, disks,
                             templates), library (images), networks, tasks, settings (features,
                             delete protection)
  src/wizard/                New VM wizard and its catalog (OS, size profiles, images)
  src/console/               console kinds (kinds.ts: VNC, serial, RDP), screenshots, console windows;
                             rdp/: the remote desktop (sign-in, IronRDP's element, end reasons, clipboard,
                             sound, settings, Diagnostics, mouse capture, relative mouse and release keys,
                             shared folder, printer)
  src/api/                   resources, client, data provider, actions, metrics, guest
                             agent, permissions
  src/model/                 pure logic with unit tests: vm, vmspec, edit, vmoptions
                             (options, devices, CPU, disk settings, shares, hot-add),
                             gates (feature gate table), protection, tasks, units,
                             ownership (k4all's fields, shared with Cairn), metadata,
                             hardware (inventory, mappings, passthrough edits),
                             inventory, capacity, alarms, ...
  src/ui/                    tokens, LED, kit (panels, meters, …), DataTable, dialogs
distribution/node-agent/     the host agent: DaemonSet, agent.sh (bind, inventory), render.awk (JSON)
distribution/guest-bridge/   the guest bridge's DaemonSet, Service, APIService and RBAC;
                             flowcontrol.yaml: the remote desktop's API priority level
bridge/                      the guest bridge (Go): an aggregated API server for the guest agent
                             (internal/guestinfo, guestfiles, guestsetup),
                             and the RDP gateway (internal/rdp); cmd/fake-rdp and internal/fakerdp:
                             a fake RDP server for tests and CI's kind e2e
third_party/ironrdp/         IronRDP's pin (upstream.env), Hangar's patch queue (patches/) and
                             build.sh, which builds the web client into plugin/vendor/ironrdp,
                             with its third-party notices (notices.mjs)
distribution/protection-policy.yaml   the delete protection ValidatingAdmissionPolicy
```

```bash
third_party/ironrdp/build.sh      # IronRDP for the RDP console (README.md, Build)
cd plugin
npm ci
npm run lint && npm run tsc && npm test && npm run build   # dist/: main.js, ironrdp/
```

## 6. Decisions

- Folders are namespaces. A namespace is also the security boundary, which
  matches how teams split VMs; empty folders exist when a namespace has the
  label `hangar.magesgate.com/folder: "true"`.
- Templates are stopped VMs with a label, not a separate kind: they are
  visible to every KubeVirt tool, editable like a VM, and new VMs are
  copies (CDI clones), which needs no snapshot support.
- Clones copy disks with CDI DataVolumes (`source.pvc`), not the
  VirtualMachineClone API, which needs volume snapshots. The source must be
  off for a consistent copy (CDI also refuses a PVC in use).
- NAT (masquerade) adapters get a fixed MAC when Hangar makes them (wizard,
  clone, Add adapter): `02:` (locally administered, unicast) and five random
  bytes, new for each copy. Without `macAddress` KubeVirt draws a new MAC at
  every start, and a Linux guest on a persistent disk then sees a new NIC
  and can lose its network settings. Only NAT adapters: their MAC lives on
  the private link between the guest and its own pod, so it never meets
  another VM's. Bridged and SR-IOV adapters sit on a real network, where a
  MAC picked at random could collide and is the user's (or the network
  team's) call: Hangar leaves it unset and a clone drops the source's.
- ISOs are copied per VM (a DataVolume cloned from the library), so any
  host can mount them and nothing is shared across hosts.
- The library namespace is shared with every folder through a Role on
  `datavolumes/source` bound to all service accounts and authenticated
  users: without it CDI refuses to clone a library image into another
  namespace (found in testing).
- No custom font: Headlamp's font keeps the plugin at home in Headlamp and
  air-gap friendly.
- Published ports select KubeVirt's `vmi.kubevirt.io/id` label, which every
  virt-launcher pod carries from KubeVirt v1.7 (the VMI name, hashed past 63
  characters; v1.9.1 `pkg/virt-controller/services/template.go:1739`,
  `pkg/apimachinery/labels.go`), not `vm.kubevirt.io/name` (deprecated, the
  pod's hostname: `spec.hostname` when the VM sets one) nor
  `kubevirt.io/domain` (a pod annotation). Before v1.7 Hangar adds its own
  template label `hangar.magesgate.com/vm`, which reaches the pod at the
  next start. A launcher pod's VM is its owner (the VMI), for the same
  reason.

- The remote desktop is IronRDP's web client in the browser, tunnelled by
  the guest bridge (`bridge/internal/rdp`), not a gateway of its own: the
  user's RBAC on `virtualmachineinstances/rdp` decides, as for KubeVirt's
  `vnc`, and nothing needs a network path to the VM. The bridge speaks
  RDCleanPath: it does the X.224 exchange and the TLS handshake with the
  guest (TLS 1.2 exactly: Windows 11 25H2 ends TLS 1.3 sessions from Go
  before CredSSP, and 1.0 and 1.1 are not offered), hands the guest's certificate chain to the browser and
  relays plaintext RDP; CredSSP runs between browser and guest, so the
  bridge never sees credentials. It dials only the VM's own address (the
  pod IP with masquerade binding, else the guest agent's first address)
  and port, whatever the client asks, and opens the tunnel only after a
  valid X.224 Connection Confirm: it is not a TCP proxy into the cluster.
  The port and whether to connect at all are the VM's settings (its
  VirtualMachine's annotations, read for each session and probe): with RDP
  off, by the VM's choice or because the guest is not Windows, the bridge
  never connects. The OS detection is the plugin's, without the library
  image's hint, which the bridge cannot read. `rdpprobe` checks with one
  X.224 exchange (no TLS, no sign-in) and keeps the answer 30 s per VM
  instance, address and port. Any bridge pod serves both (no forwarding
  to the VM's host); `rdpprobe` answers for a VM that does not run too. The guest's
  certificate is accepted without a prompt (the browser to bridge leg is
  Kubernetes', the rest stays in the cluster network); its SHA-256 is
  logged per session, the content never.
- One RDP connection at a time and no automatic reconnect (the session
  reducer's `manualConnect`): in the prototype, Windows 11's remote display
  driver crashed after two overlapping connections and after quick
  resizes. The password is typed for each connection: Reconnect goes back
  to the sign-in rather than keeping it in the page. Connect counts again
  only 3 s after a connection ended (`coolDownMs`; the end time is kept
  per VM in the browser, so a reload or another tab waits too), and a
  connection whose websocket brings nothing for 20 s before the session
  opens is closed (`stallMs`): in the prototype a reconnect 5 s after a
  reload hung after CredSSP while Windows was still closing the old
  session, which showed as a black screen. The console watches IronRDP's
  own websocket (IronRDP opens it from the URL the console gives,
  `console/rdp/socket.ts`) for that progress, to close it, and to read how
  the guest bridge closed it; Windows' end reasons arrive as IronRDP's
  text of the ErrorInfo code, which `console/rdp/endReason.ts` matches.
- A guest bridge pod serves at most 64 RDP sessions (`rdp.Handler`
  `MaxSessions`): the sessions cost the pod memory (128 MiB limit) and one
  kube-apiserver seat each. Above it the bridge still upgrades and answers
  the client's RDCleanPath request with an error (general, HTTP 429): a
  browser never sees why a websocket handshake failed. Each session that
  opens leaves two Events on the VMI, `RDPSessionStarted` and
  `RDPSessionEnded` (the user, the duration, why it ended, the bytes each
  way), through the recorder guestfiles uses; refused connections leave
  none, and only the bridge's log says why.
- Hangar sets up Windows for the remote desktop itself, with two fixed
  actions (`bridge/internal/guestsetup`), not a way to run commands. A
  call to `guestsetup` carries an action's name and nothing else, and its
  PowerShell scripts take no parameters, so nothing a client sends can
  become code. GET, PUT and DELETE are three verbs (read, apply, undo), so
  a role can have the first alone. `hangar-guest-admin` has them: it
  already writes every file in the guest, so they give it nothing new. What
  a value was before Hangar changed it is noted in the guest's registry, not
  in the cluster: it goes with the disk (snapshots, clones, restores), and
  the bridge keeps no state and needs no right to write the VM. Undo puts
  back only what still is as Hangar set it. Whether a restart is pending
  comes from a volatile registry key, which Windows drops when it restarts.
  The firewall rules are found by their group's id, the same in every
  language of Windows.
- The remote desktop's clipboard is Hangar's, not IronRDP's component's:
  that one decides once per element from the browser (no clipboard at all
  on plain http, text only in Firefox and Safari), while a paste event
  carries text, HTML and pictures in every browser without a permission.
  The hook point is the element's own `module` input (a backend module),
  not a patch to IronRDP.
- The remote desktop's options are one list, `RDP_OPTIONS` in
  `model/rdpOptions.ts`: each option's built-in default, when a change
  applies (at once, or at the next connection because it is agreed when
  the session opens), its label and help, and whether the console offers
  it. The settings menu and Configure draw from it; the options agreed at
  connection time reach IronRDP in one place, `sessionConfig`
  (`console/rdp/client.ts`). The annotation accepts every option of the
  spec, also those the console does not offer yet.
- The shared folder's drive is announced when the session opens, before
  a folder is chosen, and answers "not ready" until then: IronRDP's web
  client announces drives only at connection (its RDPDR channel can add
  drives later, but the web session does not expose it), so choosing,
  changing or stopping the folder during a session needs no IronRDP
  patch. The page confines paths itself (IronRDP passes what the VM
  sends), refusing every `..` rather than resolving it, since Windows
  sends canonical paths.
- The printer needs no IronRDP patch either: the pinned web client has
  printer redirection with its jobs streamed to JavaScript. Its error
  callback gives no reason; in the pinned sources every cause is a size
  limit, so the console names it "larger than 128 MiB" rather than
  carrying a patch for the reason. Print jobs live in the console's
  memory (a Blob per job), not in the origin's storage: a job is at most
  128 MiB and goes away with its row or the console.
- Diagnostics reads the negotiated graphics from the session: IronRDP
  does not report them, so Hangar's IronRDP patch graphics-codecs
  records the capability set the VM confirms for the graphics pipeline
  (MS-RDPEGFX) and counts the updates by codec (H.264 4:2:0 and 4:4:4,
  ClearCodec, Planar, RemoteFX, RemoteFX Progressive, Alpha), and the
  `graphics_codecs` session extension hands them to the page
  (`RemoteDesktop.graphicsCodecs`). H.264 4:4:4 updates, which the
  browser's decoder cannot draw, are named with the guest policy behind
  them. The H.264 decoder's profile and size, the video's rate and
  IronRDP's log lines still come from outside IronRDP: the browser's
  WebCodecs `VideoDecoder` and console, both through one shared,
  pass-through patch of the page's global while the panel is shown
  (`console/rdp/taps.ts`).
  IronRDP's log level is set once per page by its first load, so the page
  loads it at INFO (not WARN) while Diagnostics is on; DEBUG would log
  every screen update.
- A Windows guest sends the next frames once the browser acknowledged the
  earlier ones, so a video is as fast as the browser decodes, converts and
  paints it, on the page's main thread. Windows' own counters call that
  "insufficient client resources"; Hangar's IronRDP patch video-stats
  measures the steps (`RemoteDesktop.videoStats`) while Diagnostics is
  shown, and "Copy report" has the last 30 seconds with pictures. Patch
  yuv-simd makes the longest of them (the conversion to RGB) several times
  shorter.
- Windows 10 sends one H.264 picture that stands alone (an IDR picture) at
  the start of the stream, and no other of its own accord. A browser decoder
  flushed or closed later left the video crawling, or the desktop frozen
  until its size changed. Hangar's IronRDP patch h264-recovery avoids the
  flush after a pause of the page, and a session that lost its decoder
  starts the graphics pipeline over (MS-RDPEGFX 3.3.5.19, version 10.3 or
  later).
- The remote desktop's sound is Hangar's Web Audio player on IronRDP's
  audio callback, which delivers uncompressed PCM only: no codec in the
  browser, the bandwidth of CD audio while sound plays. The guest sends
  its volume only to a client that says it applies it (MS-RDPEA 2.2.4.1),
  which IronRDP's web client did not: Hangar's IronRDP patch audio-volume says so.
  RDP's volume level is logarithmic (equal steps sound equally louder),
  so the console takes the level as the loudness heard: each halving is
  10 dB lower (gain = level^1.66). Mute is the console's, not an option:
  it applies at once and lasts while the console is open.
- A captured mouse without relative input (`console/rdp/pointer.ts`):
  the browser freezes the pointer's position under Pointer Lock, so the
  console keeps the VM's pointer position itself, moves it by the mouse's
  movement scaled to the desktop (as fast as the pointer moved over the
  picture, kept on it) and sends absolute positions through IronRDP's own
  mousemove handler (a synthetic event on its canvas, so its input state
  stays whole); IronRDP never sees the frozen positions. When the VM moves
  its pointer itself (a game centring it under its camera), Hangar's
  IronRDP patch pointer-position reports the position (`pointerPosition`, IronRDP
  dropped it: "not applicable for web") and the next move goes on from
  there. The browser hides its pointer, so the console draws the VM's
  pointer image (the CSS cursor IronRDP sets on its canvas) at that
  position; an image whose most opaque pixel has alpha below 16 counts as
  hidden (GLFW 3.4 hides the cursor over RDP with a one-pixel alpha 1
  image). Pointer Lock asks for no raw movement here, so the movement
  keeps the system's pointer acceleration and feels like the pointer.
- Relative mouse (`console/rdp/relativeMouse.ts`, in
  `console/rdp/useMouseCapture.tsx`): with the `relativeMouse` option on,
  the session announces relative mouse input (RDP 10.12, IronRDP patch
  relative-mouse) and the console reads the guest's input flags (patch
  server-input-flags,
  `serverInputFlags`) when the session opens and at each capture (a
  reactivation, such as a new desktop size, brings new flags). Relative
  events go out only when the flags include `INPUT_FLAG_MOUSE_RELATIVE`:
  Windows 10 22H2 does not announce it and ends the session on one, so
  there the capture stays emulated, the capture's note adds "Relative
  mouse is not supported by this guest" and the settings menu shows the
  option disabled with the reason. The patch also drops a relative event
  the flags of the moment leave out, so no console bug can end such a
  session. With the option off, nothing is announced or said.
- Relative events only while the VM hides its pointer (the empty CSS
  cursor, or an image under the hidden-pointer rule above); absolute
  positions while it shows it, also on a guest that takes relative mouse.
  The stories that need relative movement (a 3D application's or a game's
  camera, user stories 26–27) are the moments the application hides the
  pointer (games, GLFW's disabled cursor), and with the pointer hidden
  nothing drawn depends on where it is. With the pointer shown (a
  desktop, a game's menu: story 26's "every movement goes to the guest"
  with a visible pointer), Windows treats relative input like a physical
  mouse's, with its own pointer speed and acceleration, and does not tell
  the client where the pointer went (a pointer position update reports an
  application moving it, not the user's input): the console could no
  longer draw the VM's pointer where it is, and clicks would land
  elsewhere than shown. Absolute positions keep it exact. A 3D
  application that keeps its pointer shown while turning the camera
  centres it after each move, which the emulated capture follows (patch
  pointer-position), as on Windows 10 (story 28). While relative, the buttons go as
  relative events too (an absolute button event carries IronRDP's last
  absolute position, and the pointer would jump there); a button's
  release goes the way its press went (IronRDP releases only the buttons
  it pressed, the VM would keep the others down), and the buttons still
  down when the capture ends are released. The wheel stays with IronRDP:
  the server ignores a wheel event's position ([MS-RDPBCGR]
  2.2.8.1.2.2.3). Relative events carry whole units: the fractions wait
  for the next move. The emulated position keeps following the movement,
  so the pointer reappears about where the camera left it (or where the
  application puts it). Pointer Lock asks for raw movement
  (`unadjustedMovement`) in a session with relative mouse, since games
  apply their own sensitivity; the pointer shown while captured then
  moves without the system's acceleration. The choice is made when the
  capture starts: changing it during a capture is not something every
  browser supports.
- IronRDP opens its websocket itself and cannot take Headlamp's. Headlamp
  does not export how it builds stream URLs and protocols (base path,
  desktop backend port, the token protocol of browser-kept kubeconfigs),
  so the console lets `ApiProxy.stream()` build them with a WebSocket that
  only records them (`console/rdp/socket.ts`).
- Remote desktop sessions have a priority level of their own in
  kube-apiserver's API Priority and Fairness
  (`distribution/guest-bridge/flowcontrol.yaml`: the FlowSchema and the
  PriorityLevelConfiguration `hangar-remote-desktop`, for every
  authenticated user's `get` of `virtualmachineinstances/rdp`).
  kube-apiserver counts the websocket as an ordinary request (an
  aggregated API cannot make it long-running), so each session holds a
  seat for its whole life; in `global-default` (about 49 seats by default)
  sessions would compete with Headlamp's own calls. Sizing, from the
  bridge's cap of 64 sessions per pod: kube-apiserver shares its seats
  (600 by default: `--max-requests-inflight` 400 plus
  `--max-mutating-requests-inflight` 200) in proportion to the levels'
  `nominalConcurrencyShares` (245 for the default levels), and 30 shares
  give ceil(600 × 30 / 275) = 66 seats on each kube-apiserver: one bridge
  pod's sessions and two to spare. The level never borrows (sessions
  compete only with each other) and lends 90 % of its seats while they are
  unused (seats in use are never taken back; lent ones return at the next
  adjustment, every 10 s), so the other levels lose nothing while nobody
  has a remote desktop open. A session that finds no seat waits up to
  15 s, then gets 429. More sessions per kube-apiserver need more shares.
  The two objects are optional: without them sessions sit in
  `global-default`, as KubeVirt's VNC does (`bridge/internal/app`
  bundle and envtest tests check the match and the size).

## 7. Known limits

- CPU models across makers: a VM with a named model both makers offer
  (e.g. SandyBridge) moves live between Intel and AMD hosts — tested on a
  mixed cluster, Intel → AMD → Intel, guest healthy — but QEMU does not officially
  support it and the guest keeps the maker it booted with. Host model and
  host passthrough move live only within a maker (host passthrough only
  between identical CPUs).
- Editing a flavor changes new VMs only: KubeVirt keeps, per VM, a copy of
  the flavor it was sized with.
- KubeVirt allows one console client per VM: a new console (window, tab,
  another user) takes over the previous one.
- Resizing the desktop to the window needs the VirtIO video card (a
  restart to change it), a guest with the virtio-gpu driver whose desktop
  follows the display (GNOME, KDE on Wayland; Windows with the VirtIO GPU
  driver, viogpudo) and changes the desktop for every console of the VM.
- "Type text" types for a US keyboard layout in the guest.
- Remote desktop clipboard: this computer's clipboard reaches the VM with
  Ctrl+V in the console; the VM's own Paste menu sees it only in Chromium
  on https with the clipboard permission. On a Mac, Cmd+V in the console
  is not a paste: paste into the Clipboard panel's field. Firefox writes
  what the VM copies right after a key press in the console, Safari only
  from the Clipboard panel; on plain http text only, pictures with Save
  picture. Files are not part of it. Linux guests with xrdp: text both
  ways; xrdp takes pictures from the client only as CF_DIB, which
  IronRDP does not offer.
- Remote desktop: the desktop keeps the size it had when the session
  opened (scaled to the window). Windows desktop editions allow one
  interactive session: an RDP sign-in locks the VM's own screen. Sign-in
  uses NTLM inside CredSSP (no Kerberos). Standard RDP security without
  TLS, preconnection blobs and Hyper-V-style VMConnect are not supported.
  Each open session holds one request seat of kube-apiserver's priority
  and fairness for its whole life, in the level `hangar-remote-desktop`:
  66 seats on each kube-apiserver at its default settings, past which a
  new session waits 15 s and is refused. The guest bridge speaks TLS 1.2
  only with the guest: an RDP server that knows only TLS 1.0 or 1.1 (a
  very old xrdp, Windows Server 2008 R2 without its updates) is refused
  (the TLS handshake fails). On Headlamp desktop (Electron) loading
  IronRDP is untested: where it does not load, the remote desktop says it
  is unavailable here, with the load error and without its settings or
  Diagnostics menu. Diagnostics turned on during a session does not know the H.264
  decoder's profile opened before (the codecs it does know); IronRDP's
  own lines start from the next page load.
- Remote desktop shared folder: Chrome and Edge on https only. Explorer
  in the VM does not see changes made on this computer until F5 (IronRDP
  never completes change notifications). A file the VM writes reaches the
  folder when the program closes it (a page closed meanwhile loses those
  writes). The browser tells no times for folders, keeps no times or
  attributes the VM sets, and tells nothing of the disk: the drive shows
  a fixed 1 TiB. Names are matched as the computer's file system does
  (case-sensitive on Linux). One folder at a time, for the session.
- Remote desktop printer: Windows guests with the Microsoft Print to PDF
  driver; up to 128 MiB per job. Windows gives no document name, so jobs
  are named after the VM and the time. A job cannot be cancelled from the
  console (cancel it in the VM's print queue).
- Clipboard sharing needs spice-vdagent in the guest and an unlocked
  desktop session (a locked screen or the login screen has no agent), the
  KubeVirt `Sidecar` feature gate (cluster-wide: anyone who may edit VMs can
  then add hook sidecars) and a restart of the VM. Text only. On plain http
  the browser lets Hangar write this computer's clipboard only right after
  a key press or click.
- Uploads go from the browser straight to CDI's upload proxy: the browser
  must trust its certificate (a self-signed one must be accepted once) and
  stay open until the upload ends.
- A revert that first shuts the VM down runs in the browser: closing it
  midway leaves the VM off without reverting.
- Published ports: Hangar cannot see the guest's firewall; the guest must
  listen on the port and allow it. Who announces a LoadBalancer address
  needs reading MetalLB's `servicel2statuses` or Cilium's leases in
  kube-system, which Hangar's roles do not grant (MetalLB's `nodeAssigned`
  Event covers its first hour). Port ranges are one Service entry each (a
  Service has no ranges), at most 100 at a time. SCTP is not in KubeVirt's
  port list. A web address carries HTTP to the guest (TLS ends at the
  ingress); removing it keeps the port inside the cluster. cert-manager
  keeps a web address's certificate Secret after the Ingress goes unless it
  runs with `--enable-certificate-owner-ref`.
- The Guest tab: the guest's disks match the VM's for certain by serial
  or PCI address; otherwise by libvirt's device name, which the guest
  usually, not always, uses too. Disks that Hangar makes or attaches have
  a serial: their name, at most 20 characters (in a Linux guest
  `/dev/disk/by-id/virtio-<serial>`), unique in the VM. CD/DVD drives have
  none (KubeVirt does not pass it on), nor the cloud-init disk, nor disks
  made elsewhere without one: the disk's settings in Configure set it. A
  clone has its source's serials: only guest software that pools the disks
  of several VMs by serial needs them changed. SSH keys of
  a cloud-init user whose user data is in a Secret are read only once that
  user logs in (no Hangar role reads Secrets). Headlamp keeps only an
  error's message, so the bridge's `retryAfterSeconds` is not read: a 503
  is asked again after 2 s, twice, then at the next 30 s poll. The Windows
  paths (devices and drivers) are tested with fixtures only until
  kalik1/hangar#19.
- The Files tab: the File System Access API exists in Chromium-based
  browsers and Electron, on https or localhost; elsewhere the tab has no
  local pane and no "Edit on this PC". A browser cannot start a local
  application, so the tab names the file and its folder. Folders are not
  uploaded from the file manager by drag and drop (only from the PC
  pane). A plain browser download keeps the file in memory until it ends.
  Through the guest agent a copy moves about 13 MB/s up and 19 MB/s down,
  and the agent is busy meanwhile. Symbolic links and devices inside a
  copied folder are not copied. The Windows paths are tested with
  fixtures only until kalik1/hangar#19.
- With Cilium, its `cni-exclusive` setting disables Multus: networks
  can be created but VMs get no secondary NIC until it is turned off.
- With Cilium's kube-proxy replacement, VMs on the pod network
  reach no ClusterIP (so no DNS) unless Cilium runs with
  `socketLB.hostNamespaceOnly: true` (Cilium's setting for KubeVirt).
- A guest gets DNS servers and search domains by DHCP, not resolver options
  (ndots): those stay in the VM's pod.

- VMs with host devices (PCI, GPU, USB) cannot move while running: KubeVirt
  refuses. They move powered off, to a host with a free device of the same
  kind.
- Live migration between hosts with different CPU makers is impossible;
  powered off the VM gets the new host's CPU model.
- Disk moves and the pin lift after a powered-off move run in the browser:
  with no Hangar page open they wait (the disk move resumes when the browser
  that started it opens one, unless its copies were not made yet: then it has
  to be asked again, and a VM that it shut down stays off; a pin not lifted
  stays, visible in Configure → Policies).
- KubeVirt hands out identical devices of a host as a pool (one mapping
  per vendor:device id): you choose which physical devices a host offers,
  not which one a VM gets. To reserve one device for one VM, give only
  that one to VMs on its host and pin the VM there.
- KubeVirt's device plugin lists a host's devices when it starts: after a
  device changes sides Hangar restarts KubeVirt's agent on that host
  (virt-handler; running VMs are not affected). If the page closes before
  that step, the Hardware tab offers Reload devices.
- Devices bound by the agent stay with vfio-pci at boot through a udev
  rule; a driver built into the host's initramfs can still grab one first,
  then the agent rebinds it and KubeVirt needs a reload (the Hardware tab
  says so).

- Hot-plug: KubeVirt skips declarative hot-plug while a VM has
  `updateVolumesStrategy: Migration` (left by a live disk move): Hangar's
  hot-plug edits put the default back. CD/DVD media go into a running VM
  only through an empty drive that existed at power-on (KubeVirt cannot add
  a drive live); SATA disks cannot be hot-plugged. KubeVirt keeps a disk it
  created after the disk leaves the VM (owned by the VM): Hangar deletes it
  when asked, or drops the ownership to keep it.
- Hot-added CPUs reach the guest at once, but some Linux guests (Fedora
  cloud images) leave them offline until `echo 1 >
  /sys/devices/system/cpu/cpuN/online`; hot-added memory (virtio-mem) is
  onlined by the guest. The CPU and memory dialog writes only what changed:
  any other template change (even the BIOS default) makes KubeVirt ask for
  a restart and skip the hot-add.
- Persistent UEFI/TPM state on an RWO datastore does not stop live moves:
  KubeVirt v1.7 copies it to a new disk for the target host (tested).
- CPU and memory hot-add need the VM to move live (KubeVirt migrates it to
  resize it): VMs on single-host disks or with host devices grow at their
  next restart. Only sockets can be added; memory needs at least 1 GiB,
  goes in 2 MiB blocks, and cannot go below the size at power-on while
  running.
- Feature gate maturity is known per KubeVirt minor version (v1.7 to v1.10,
  `src/model/gateTables.ts`); a newer KubeVirt shows "maturity unknown"
  until the table gains it.
- vGPU display options apply to mediated devices only and were not tried on
  a real vGPU.
- KubeVirt before v1.8.4 draws a VM's VSOCK CID from the whole 32-bit range
  while its VMI schema accepts int32 only: on recent Kubernetes about one
  power-on in two of a VSOCK VM stays in Starting (kubevirt#17688, fixed in
  v1.8.4 and v1.9). Configure → Devices says so on those versions; powering
  the VM off and on again draws a new CID.
- A VM with shared folders that is stuck before running cannot be powered
  off with a grace period (KubeVirt's VMI update webhook refuses the patch:
  "volume … doesn't have a matching disk", kubevirt#19522, fix pending);
  setting its power policy to Off stops it.
- Feature gates: from KubeVirt v1.9 Beta gates are on unless listed in
  disabledFeatureGates; Hangar turns a Beta gate off there (and writes
  disabledFeatureGates only on v1.8 and later). Tables for v1.7 to v1.10.

## 8. Later

- NIC hot-plug through the GA HotplugNICs feature (Hangar edits the spec;
  KubeVirt plugs bridged adapters in live, Hangar does not say so yet).
- Export a VM or a disk (VirtualMachineExport) and import from other
  virtualizers (CDI's VDDK / oVirt / OpenStack populators).
- Folder quotas (ResourceQuota) shown as folder capacity.
- VM–VM affinity rules ("keep apart", "keep together") as DRS-like groups.
- Translations (Italian first) through Headlamp's i18n.
- A current-state signal for k4all's metadata warnings that is not a
  Secret (e.g. a condition or an annotation on the VM, written and cleared
  by the operator), so the VM summary need not read Events as history: to
  decide with k4all.
