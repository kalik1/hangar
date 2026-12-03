/*
 * The guest bridge's guestsetup subresource: what Hangar sets up in a
 * Windows guest for the remote desktop (model/guestsetup.ts). A call
 * carries the action's name only; the bridge has the rest.
 */

import { BRIDGE_GROUP, BRIDGE_VERSION } from '../model/guestinfo';
import { GUESTSETUP, GuestSetup, setupFailure, SetupName, SetupState } from '../model/guestsetup';
import { kreq } from './client';
import { bridgeServes } from './guest';
import { can } from './permissions';

export const guestSetupPath = (namespace: string, name: string) =>
  `/apis/${BRIDGE_GROUP}/${BRIDGE_VERSION}/namespaces/${encodeURIComponent(namespace)}/virtualmachineinstances/${encodeURIComponent(name)}/${GUESTSETUP}`;

/** A failed call in words, from its status and its message without Headlamp's status text ("Service Unavailable - …"). */
function failure(e: any): string {
  const m = String(e?.message ?? e);
  return setupFailure(e?.status, m.includes(' - ') ? m.split(' - ').slice(1).join(' - ') : m);
}

/**
 * What the guest of a running VM has, and what the user may do about it.
 * The bridge runs a PowerShell script in the guest for it (a second or
 * two): read it when it is shown, do not poll it.
 */
export async function readGuestSetup(namespace: string, name: string): Promise<SetupState> {
  if ((await bridgeServes([GUESTSETUP])) === false) return { kind: 'absent' };
  const may = (verb: string) => can({ verb, group: BRIDGE_GROUP, resource: 'virtualmachineinstances', subresource: GUESTSETUP, namespace, name });
  const [canRead, canApply, canUndo] = await Promise.all(['get', 'update', 'delete'].map(may));
  if (!canRead) return { kind: 'forbidden' };
  try {
    return { kind: 'ok', setup: await kreq<GuestSetup>(guestSetupPath(namespace, name)), canApply, canUndo };
  } catch (e) {
    return { kind: 'failed', message: failure(e) };
  }
}

/** Applies an action, or undoes it: the setup afterwards. Rejects with the reason in words. */
export async function changeGuestSetup(namespace: string, name: string, action: SetupName, undo: boolean): Promise<GuestSetup> {
  try {
    return await kreq<GuestSetup>(guestSetupPath(namespace, name), { method: undo ? 'DELETE' : 'PUT', query: { action } });
  } catch (e) {
    throw new Error(failure(e));
  }
}
