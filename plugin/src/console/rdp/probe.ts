/*
 * The guest bridge's rdpprobe: whether a VM answers remote desktop (one
 * X.224 exchange from the bridge to the guest; the bridge keeps the answer
 * 30 s). availability.ts turns the answer into what the console shows.
 */

import { kreq } from '../../api/client';
import { bridgeDiscovery, bridgeServes } from '../../api/guest';
import { BRIDGE_GROUP, BRIDGE_VERSION } from '../../model/guestinfo';
import { probeFailure, RdpCheck, RdpProbe } from './availability';

export const rdpProbePath = (namespace: string, name: string) =>
  `/apis/${BRIDGE_GROUP}/${BRIDGE_VERSION}/namespaces/${encodeURIComponent(namespace)}/virtualmachineinstances/${encodeURIComponent(name)}/rdpprobe`;

/** An API error's message without Headlamp's status text ("Service Unavailable - …"). */
const detail = (e: any) => {
  const m = String(e?.message ?? e);
  return m.includes(' - ') ? m.split(' - ').slice(1).join(' - ') : m;
};

/** Whether the cluster serves the remote desktop: its guest bridge has rdp and rdpprobe (discovery). */
export const rdpServed = () => bridgeServes(['rdp', 'rdpprobe']);

export async function readRdpProbe(namespace: string, name: string): Promise<RdpCheck> {
  const discovery = await bridgeDiscovery();
  if (discovery === 'absent') return { kind: 'absent' };
  if (discovery === 'unavailable') return { kind: 'unavailable' };
  try {
    return { kind: 'answer', probe: await kreq<RdpProbe>(rdpProbePath(namespace, name)) };
  } catch (e: any) {
    return probeFailure(e?.status, detail(e));
  }
}
