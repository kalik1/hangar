/*
 * What Hangar sets up in a Windows guest for the remote desktop, through
 * the guest bridge's guestsetup subresource
 * (bridge/internal/apis/v1alpha1/guestsetup.go): two fixed actions, each
 * with its state, what applying it changes and what undoing it puts back.
 * Here: the bridge's answer, in words.
 */

import { classifyError } from './guestfiles';
import { installHint, restartLine } from './guestinfo';
import { VMI } from './types';

export const GUESTSETUP = 'guestsetup';
/** The role with get, update and delete on guestsetup (distribution/rbac.yaml). */
export const GUESTSETUP_ROLE = 'hangar-guest-admin';

export type SetupName = 'remote-desktop' | 'frame-rate';

export interface SetupSetting {
  name: 'connections' | 'nla' | 'service' | 'firewall' | 'frame-interval';
  value: string;
  /** What applying the action makes it; absent when that changes nothing. */
  apply?: string;
  /** What undoing it makes it; absent when that changes nothing. */
  undo?: string;
}

export interface SetupAction {
  name: SetupName;
  state: 'on' | 'partly' | 'off' | 'unavailable';
  /** Why it is unavailable. */
  reason?: 'edition' | 'policy';
  /** Hangar changed it, and Windows has not restarted since. */
  restartNeeded?: boolean;
  settings: SetupSetting[];
}

export interface GuestSetup {
  actions: SetupAction[];
}

/** What Hangar knows of a guest's setup. */
export type SetupState =
  | { kind: 'loading' }
  | { kind: 'ok'; setup: GuestSetup; canApply: boolean; canUndo: boolean }
  | SetupUnknown;

/** Why it cannot read it. */
export type SetupUnknown =
  | { kind: 'not-running' }
  /** No guest bridge, or one older than guestsetup. */
  | { kind: 'absent' }
  /** The user's role lacks guestsetup on this VM. */
  | { kind: 'forbidden' }
  | { kind: 'failed'; message: string };

/** Each action as Configure and the console name it. */
export const SETUP_ACTIONS: Record<SetupName, { label: string; about: string; apply: string; undo: string; applied: string; undone: string }> = {
  'remote-desktop': {
    label: 'Remote Desktop in Windows',
    about: 'What the remote desktop console needs in the guest.',
    apply: 'Turn on Remote Desktop',
    undo: 'Undo: turn off Remote Desktop',
    applied: 'Remote Desktop is on. The console notices within a minute.',
    undone: 'Remote Desktop is as it was before Hangar turned it on.',
  },
  'frame-rate': {
    label: '60 frames per second',
    about: 'Windows shows remote sessions at 30 frames per second at most.',
    apply: 'Set 60 frames per second',
    undo: 'Undo 60 frames per second',
    applied: 'Set. Restart Windows when it suits you: it applies from then on. Hangar does not restart it.',
    undone: 'Undone. Restart Windows when it suits you: it applies from then on. Hangar does not restart it.',
  },
};

const SETTINGS: Record<SetupSetting['name'], { label: string; values: Record<string, string> }> = {
  connections: { label: 'Remote Desktop connections', values: {} },
  nla: {
    label: 'Network Level Authentication (the sign-in comes before the desktop)',
    values: { off: 'not required', on: 'required' },
  },
  service: { label: 'The service Remote Desktop Services', values: {} },
  firewall: { label: 'Windows’ own firewall rules for Remote Desktop', values: { partly: 'some off' } },
  'frame-interval': {
    label: 'The registry value DWMFRAMEINTERVAL',
    values: { default: 'not set (30 frames per second)', '15': '15 (60 frames per second)' },
  },
};

/** What applying (or undoing) an action changes in Windows, one line each. */
export function setupChanges(a: SetupAction, undo: boolean): string[] {
  return a.settings.flatMap(s => {
    const next = undo ? s.undo : s.apply;
    if (!next) return [];
    const { label, values } = SETTINGS[s.name];
    const text = (v: string) => values[v] ?? v;
    // A running service goes on until Windows restarts.
    const when = s.name === 'service' && next === 'disabled' ? ', from the next start of Windows' : '';
    return [`${label}: ${text(s.value)} → ${text(next)}${when}`];
  });
}

const POLICY =
  'A policy in Windows keeps Remote Desktop off (“Allow users to connect remotely by using Remote Desktop Services”): whoever manages Windows there can change it.';

export function setupStateText(a: SetupAction): string {
  switch (a.state) {
    case 'unavailable':
      return a.reason === 'policy'
        ? POLICY
        : 'Not in this edition: Windows Home has no Remote Desktop server. Windows Pro, Enterprise, Education and Server have one.';
    case 'partly':
      return 'On, but not all of its settings are';
  }
  if (a.restartNeeded) return `${a.state === 'on' ? 'Set' : 'Undone'}. It applies after Windows restarts.`;
  return a.state === 'on' ? 'On' : 'Off';
}

/** Why a guestsetup call failed and what to do, from its status and message. */
export function setupFailure(status: number | undefined, message: string): string {
  if (/^a policy in Windows/i.test(message)) return POLICY;
  switch (classifyError(status, message).reason) {
    case 'NotConnected':
      return `The guest agent is not connected, and Hangar works in Windows through it. ${installHint('windows').text}`;
    case 'NotResponding':
      return `The guest agent does not respond. Restart its service in Windows: ${restartLine('windows')}, in an administrator PowerShell.`;
    case 'Blocked':
      return 'The guest agent’s own configuration in Windows does not let Hangar run anything there (guest-exec).';
    case 'Forbidden':
      return NO_ROLE;
    case 'Timeout':
      return 'Windows did not answer in time. What was started may still be running there: look again in a minute.';
    case 'Absent':
      return NO_BRIDGE;
    case 'Unavailable':
      return 'The guest bridge does not answer, or the VM is moving to another host. Try again in a minute.';
    case 'Network':
      return `No answer from the cluster: ${message || 'the request failed'}`;
  }
  return message || 'It failed';
}

const NO_ROLE = `Your role does not allow this on this VM: it needs ${GUESTSETUP_ROLE}, the role that also reaches the VM’s files.`;
const NO_BRIDGE = 'It needs Hangar’s guest bridge, in this version or later: a cluster administrator installs it with Hangar.';

/** Why Hangar cannot set up the guest; nothing while it can, or does not know yet. */
export function setupProblem(s: SetupState): string | undefined {
  switch (s.kind) {
    case 'not-running':
      return 'The VM is not running: Hangar works in Windows through the guest agent, while it runs.';
    case 'absent':
      return NO_BRIDGE;
    case 'forbidden':
      return NO_ROLE;
    case 'failed':
      return s.message;
  }
  return undefined;
}

/** The uid of a VM's instance while it runs on a host: there is a guest to set up. */
export function runningInstance(vmi: VMI | null | undefined): string | null {
  return vmi?.status?.phase === 'Running' && vmi.status.nodeName ? vmi.metadata.uid ?? null : null;
}

/** A guest's action by name. */
export const setupAction = (setup: GuestSetup, name: SetupName) => setup.actions.find(a => a.name === name);
