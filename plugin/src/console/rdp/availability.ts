/*
 * Whether a VM offers its remote desktop, for the Console tab, the console
 * window and the console type switch: the VM's RDP settings first
 * (model/rdp.ts, the same rule as the guest bridge), then the bridge's
 * rdpprobe, which connects to the guest (one X.224 exchange) and says why
 * not. Pure: the call itself is in probe.ts.
 */

import { rdpSettings } from '../../model/rdp';
import type { Obj } from '../../model/types';
import type { KindAvailability } from '../kinds';

/** The answer of the guest bridge's rdpprobe (bridge/internal/apis/v1alpha1/rdp.go). */
export interface RdpProbe {
  available: boolean;
  reason: 'ok' | 'disabled' | 'not-running' | 'no-address' | 'refused' | 'timeout' | 'not-rdp';
  address?: string;
  port: number;
  protocols: string[];
  nla: boolean;
  checkedAt: string;
}

/** One rdpprobe call. */
export type RdpCheck =
  | { kind: 'answer'; probe: RdpProbe }
  /** No guest bridge in the cluster, or one without rdpprobe. */
  | { kind: 'absent' }
  /** The guest bridge is installed, but its pods do not answer. */
  | { kind: 'unavailable' }
  /** The user's role does not allow rdpprobe on the VM. */
  | { kind: 'forbidden' }
  | { kind: 'error'; message: string };

/** A failed rdpprobe call, from its status and message. */
export function probeFailure(status: number | undefined, message: string): RdpCheck {
  if (status === 403) return { kind: 'forbidden' };
  if (status === 503) return { kind: 'unavailable' };
  // No APIService for the group, or a bridge older than rdpprobe: the API's own 404.
  if (status === 404 && /could not find the requested resource/.test(message)) return { kind: 'absent' };
  return { kind: 'error', message };
}

/** Whether the VM's Actions menu offers its remote desktop: RDP is on for it. */
export function rdpOffered(vm: Obj, vmi: Obj | null | undefined): boolean {
  return rdpSettings(vm, vmi).enabled;
}

const SETTINGS = { label: 'Open the RDP settings', configure: 'rdp' } as const;
const UPDATES = 'This updates by itself.';

function off(name: string, mode: string): KindAvailability {
  return {
    state: 'unavailable',
    icon: 'mdi:toggle-switch-off-outline',
    title: `Remote desktop is off for ${name}`,
    detail:
      mode === 'off'
        ? 'It is switched off in the VM’s settings. Switch it on in Configure → Remote desktop (RDP).'
        : 'Hangar turns it on by itself for Windows guests only. If this guest runs an RDP server (gnome-remote-desktop or xrdp on Linux), switch it on in Configure → Remote desktop (RDP).',
    action: SETTINGS,
  };
}

/**
 * The remote desktop's availability for a VM: off by its settings (no
 * check needed), being checked, or what the bridge's probe said. A VM that
 * does not run is left to the console, which offers to power it on. When
 * Hangar cannot check (role, error), the console stays usable.
 */
export function rdpAvailability(vm: Obj, vmi: Obj | null | undefined, check: RdpCheck | undefined): KindAvailability {
  const name = vm.metadata.name;
  const settings = rdpSettings(vm, vmi);
  if (!settings.enabled) return off(name, settings.mode);
  if (!check) return { state: 'checking', icon: 'mdi:lan-pending', title: `Checking whether ${name} answers remote desktop` };
  switch (check.kind) {
    case 'absent':
      return {
        state: 'unavailable',
        icon: 'mdi:server-network-off',
        title: 'Remote desktop needs Hangar’s guest bridge',
        detail: 'The guest bridge is not installed in this cluster, or it is older than this Hangar. A cluster administrator installs it with Hangar.',
      };
    case 'unavailable':
      return {
        state: 'unavailable',
        icon: 'mdi:server-network-off',
        title: 'The guest bridge does not answer',
        detail: `It is installed in this cluster but not ready: it may be starting. ${UPDATES}`,
      };
    case 'forbidden':
      return { state: 'available', note: 'Your role does not let Hangar check whether the VM answers remote desktop' };
    case 'error':
      return { state: 'available', note: `Hangar could not check whether the VM answers remote desktop: ${check.message}` };
  }
  const p = check.probe;
  switch (p.reason) {
    case 'ok':
      return { state: 'available', verified: true, note: `Answers at ${p.address}:${p.port}${p.nla ? ', with Network Level Authentication' : ''}` };
    case 'not-running':
      return { state: 'available', note: 'The VM is not running' };
    case 'disabled':
      return off(name, settings.mode);
    case 'no-address':
      return {
        state: 'unavailable',
        icon: 'mdi:ip-network-outline',
        title: `${name} has no network address yet`,
        detail: `Wait until the guest has started and its network is up: Hangar learns the address from the VM’s network adapter, or from the guest agent. ${UPDATES}`,
        action: SETTINGS,
      };
    case 'refused':
      return {
        state: 'unavailable',
        icon: 'mdi:lan-disconnect',
        title: `Nothing answers on port ${p.port} of ${name}`,
        detail: `${
          settings.windows
            ? 'Remote Desktop may be off in Windows: Hangar can turn it on. Or set the port the guest uses.'
            : 'Turn on Remote Desktop in the guest and allow it through its firewall, or set the port the guest uses.'
        } ${UPDATES}`,
        action: SETTINGS,
        turnOnRemoteDesktop: settings.windows,
      };
    case 'timeout':
      return {
        state: 'unavailable',
        icon: 'mdi:timer-sand',
        title: `${name} does not answer on port ${p.port}`,
        detail: `The guest may still be starting, or a firewall drops the connection. ${
          settings.windows
            ? 'Remote Desktop may also be off in Windows: Hangar can turn it on, with its firewall rules.'
            : 'Check that Remote Desktop is on in the guest and allowed through its firewall.'
        } ${UPDATES}`,
        action: SETTINGS,
        turnOnRemoteDesktop: settings.windows,
      };
    case 'not-rdp':
      return {
        state: 'unavailable',
        icon: 'mdi:help-network-outline',
        title: `Port ${p.port} of ${name} is not a remote desktop`,
        detail: 'Something answers there, but not an RDP server Hangar can use (RDP with TLS or Network Level Authentication). Check the port in the RDP settings.',
        action: SETTINGS,
      };
  }
  return { state: 'available' };
}
