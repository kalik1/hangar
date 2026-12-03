/*
 * The kinds of console a VM offers (graphical, serial, remote desktop), in one list: each
 * entry says how the kind is named and drawn, where it lives in the URLs,
 * who may use it, how its connection behaves and which component draws
 * it. The Console tab, the console window, the Activity fallback and the
 * VM's Actions menu read this list; a new kind is a new entry.
 */

import type React from 'react';
import { rdpSettings } from '../model/rdp';
import type { Obj } from '../model/types';
import { rdpAvailability, RdpCheck, rdpOffered } from './rdp/availability';
import type { SessionOptions } from './session';

/**
 * A button of an unavailable kind: switch to another kind (its id), or go
 * to a section of the VM's Configure tab (its anchor, such as 'rdp').
 */
export type KindAction = { label: string; kind: string } | { label: string; configure: string };

/** Whether a VM offers a console kind, and if not, why and what to do instead. */
export type KindAvailability =
  /**
   * `note`: what the kind's check found, for the console type switch;
   * `verified`: the check confirmed it (the switch lights up).
   */
  | { state: 'available'; note?: string; verified?: boolean }
  /** The kind's check has not answered yet. */
  | { state: 'checking'; icon: string; title: string; detail?: string }
  | {
      state: 'unavailable';
      icon: string;
      title: string;
      detail: string;
      action?: KindAction;
      /** A Windows guest whose Remote Desktop may be off: Hangar can turn it on (rdp/GuestSetup.tsx). */
      turnOnRemoteDesktop?: boolean;
    };

export const AVAILABLE: KindAvailability = { state: 'available' };

/** What `availability` gets besides the VM. */
export interface KindContext {
  /** The VM's running instance. */
  vmi?: Obj | null;
  /** The last answer of the kind's check; absent until it answers. */
  check?: unknown;
}

/**
 * An asynchronous check of a VM (the remote desktop's: the guest bridge's
 * rdpprobe), run while a console of the VM is shown, again every
 * CHECK_EVERY_MS, and at once when its key changes.
 */
export interface KindCheck {
  /** What the answer depends on; null when the VM needs no check. */
  key: (vm: Obj, vmi: Obj | null) => string | null;
  run: (vm: Obj) => Promise<unknown>;
}

/** What every console component takes. */
export interface ConsoleProps {
  namespace: string;
  /** The VM (and its instance) name. */
  name: string;
  /** Defaults to the cluster of the current route. */
  cluster?: string;
  /** Give the keyboard to the VM as soon as the console connects. */
  autoFocus?: boolean;
  /** Shown as "Power on" when the VM is off. */
  onRequestPowerOn?: () => void;
  /** Shown as "Resume" when the VM is paused. */
  onRequestResume?: () => void;
  /** The smallest height of the whole unit (toolbar + screen); 260 px by default. */
  minHeight?: number;
}

export interface ConsoleKind {
  /** The kind in the console window's route and in window ids. */
  id: string;
  /** Its name in the Console tab and the console window ("Graphical"). */
  label: string;
  /** An mdi icon: toggle, window header, Activity. */
  icon: string;
  /** Its path under the VM page: /hangar/vm/<namespace>/<name>/<tab>. */
  tab: string;
  /** Its entry in the VM's Actions menu. */
  openLabel: string;
  /**
   * What the user's role needs to open it, checked in the VM's namespace
   * (a SelfSubjectAccessReview; the verb is `get` unless set).
   */
  access: { verb?: string; group: string; resource: string; subresource: string };
  /** How the session reducer treats its connections (session.ts). */
  session: SessionOptions;
  /** On the screen when the server ended the session and the console waits for the user. */
  closedDetail: string;
  /** Size of its pop-up window (CSS px), before fitting the screen. */
  windowSize: readonly [number, number];
  /** The pop-up window's title. */
  windowTitle: (vm: string) => string;
  /** The title of its in-page window (Headlamp Activity). */
  activityTitle: (vm: string) => string;
  /**
   * The component that draws it, loaded the first time the kind is shown
   * (KindConsole): a kind can fetch what it needs (a client library) here.
   */
  load: () => Promise<React.ComponentType<ConsoleProps>>;
  /** On the screen while `load` runs, when it takes a while (a download). */
  loading?: string;
  /** Whether this VM offers the kind; always, when absent. */
  availability?: (vm: Obj, ctx: KindContext) => KindAvailability;
  /** The check whose answer `availability` gets. */
  check?: KindCheck;
  /** Whether the VM's Actions menu offers the kind; always, when absent. */
  offered?: (vm: Obj, vmi: Obj | null) => boolean;
  /**
   * Whether the cluster serves the kind at all (the remote desktop: the
   * guest bridge, in a version with it). False leaves it out of the
   * console type switch, the VM's Actions menu and the console routes
   * (useServedKinds); null (cannot tell) and absent keep it.
   */
  served?: () => Promise<boolean | null>;
}

const KUBEVIRT_CONSOLE = { group: 'subresources.kubevirt.io', resource: 'virtualmachineinstances' } as const;
const GUEST_BRIDGE = { group: 'subresources.hangar.magesgate.com', resource: 'virtualmachineinstances' } as const;

export const CONSOLE_KINDS = [
  {
    id: 'vnc',
    label: 'Graphical',
    icon: 'mdi:monitor',
    tab: 'console',
    openLabel: 'Open console',
    access: { ...KUBEVIRT_CONSOLE, subresource: 'vnc' },
    // KubeVirt can refuse a VNC client instead of handing it the console (preserveSession).
    session: { canPreserve: true },
    closedDetail: 'The session ended.',
    // Sized for a 1280x800 guest plus the toolbar.
    windowSize: [1280, 860],
    windowTitle: vm => `${vm} — Console`,
    activityTitle: vm => vm,
    load: () => import('./VncConsole').then(m => m.VncConsole),
    availability: vm =>
      vm.spec?.template?.spec?.domain?.devices?.autoattachGraphicsDevice === false
        ? {
            state: 'unavailable',
            icon: 'mdi:monitor-off',
            title: `${vm.metadata.name} runs headless`,
            detail:
              'It has no graphics card, so there is no screen to show. Use the serial console, or add a graphics card in Configure → Devices.',
            action: { label: 'Open the serial console', kind: 'serial' },
          }
        : AVAILABLE,
  },
  {
    id: 'serial',
    label: 'Serial',
    icon: 'mdi:console-line',
    tab: 'serial',
    openLabel: 'Open serial console',
    access: { ...KUBEVIRT_CONSOLE, subresource: 'console' },
    session: { canPreserve: false },
    closedDetail: 'The session ended. The serial console may be open in another tab, window or terminal.',
    windowSize: [1000, 680],
    windowTitle: vm => `${vm} — Serial console`,
    activityTitle: vm => `${vm} (serial)`,
    load: () => import('./SerialConsole').then(m => m.SerialConsole),
  },
  {
    id: 'rdp',
    label: 'Remote desktop (RDP)',
    icon: 'mdi:remote-desktop',
    tab: 'rdp',
    openLabel: 'Open remote desktop',
    // The guest bridge's RDP gateway (bridge/internal/rdp).
    access: { ...GUEST_BRIDGE, subresource: 'rdp' },
    // The user signs in for each connection; a session that ends waits for them. The guest takes
    // a few seconds to close a session (a new one meanwhile hung after CredSSP in the prototype).
    session: { canPreserve: false, manualConnect: true, coolDownMs: 3000, stallMs: 20000 },
    closedDetail: 'The remote desktop session ended.',
    windowSize: [1280, 860],
    windowTitle: vm => `${vm} — Remote desktop`,
    activityTitle: vm => `${vm} (remote desktop)`,
    // IronRDP (about 6 MB) is downloaded here, the first time a remote desktop opens.
    load: () => import('./rdp/RdpConsole').then(m => m.loadRdpConsole()),
    loading: 'Loading the remote desktop client',
    // The VM's RDP settings, then the guest bridge's rdpprobe (rdp/availability.ts).
    availability: (vm, ctx) => rdpAvailability(vm, ctx.vmi, ctx.check as RdpCheck | undefined),
    check: {
      key: (vm, vmi) => {
        const s = rdpSettings(vm, vmi);
        return s.enabled ? `${vm.metadata.namespace}/${vm.metadata.name}/${vmi?.metadata.uid ?? ''}/${s.port}` : null;
      },
      // Loaded on use: the call needs Headlamp's API client.
      run: vm => import('./rdp/probe').then(m => m.readRdpProbe(vm.metadata.namespace as string, vm.metadata.name)),
    },
    offered: rdpOffered,
    // Loaded on use, like the check: without the guest bridge, the remote desktop is not offered at all.
    served: () => import('./rdp/probe').then(m => m.rdpServed()),
  },
] as const satisfies readonly ConsoleKind[];

export type ConsoleKindId = (typeof CONSOLE_KINDS)[number]['id'];

/** A kind, or the id of one of CONSOLE_KINDS. */
export type ConsoleKindRef = ConsoleKindId | ConsoleKind;

export function resolveKind(ref: ConsoleKindRef | string | undefined, kinds: readonly ConsoleKind[] = CONSOLE_KINDS): ConsoleKind {
  return typeof ref === 'object' ? ref : consoleKind(ref, kinds);
}

/** The kind with that id; the first kind (graphical) when absent or unknown. */
export function consoleKind(id: string | undefined, kinds: readonly ConsoleKind[] = CONSOLE_KINDS): ConsoleKind {
  return kinds.find(k => k.id === id) ?? kinds[0];
}

export function kindAvailability(kind: ConsoleKind, vm: Obj, ctx: KindContext = {}): KindAvailability {
  return kind.availability?.(vm, ctx) ?? AVAILABLE;
}

/** How often a kind's check runs while a console of the VM is shown (the guest bridge keeps rdpprobe's answer 30 s). */
export const CHECK_EVERY_MS = 15000;

/** The kind a VM page tab shows, if that tab is a console. */
export function consoleKindOfTab(tab: string | undefined, kinds: readonly ConsoleKind[] = CONSOLE_KINDS): ConsoleKind | undefined {
  return kinds.find(k => k.tab === tab);
}
