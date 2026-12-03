/*
 * What Hangar sets up in a Windows guest for the remote desktop
 * (model/guestsetup.ts): its state, and the dialog that shows exactly what
 * changes before it changes it, then how it went. Configure → Remote
 * desktop (RDP) has both actions (views/vm/RdpSetup.tsx); the console offers
 * the first where the VM does not answer (ConsoleUnavailable).
 */

import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import CircularProgress from '@mui/material/CircularProgress';
import Dialog from '@mui/material/Dialog';
import DialogActions from '@mui/material/DialogActions';
import DialogContent from '@mui/material/DialogContent';
import DialogTitle from '@mui/material/DialogTitle';
import React from 'react';
import { changeGuestSetup, readGuestSetup } from '../../api/guestsetup';
import { SETUP_ACTIONS, setupAction, setupChanges, SetupName, setupProblem, SetupState, setupStateText } from '../../model/guestsetup';

export interface SetupTarget {
  namespace: string;
  name: string;
  /** The running instance's uid; null when the VM does not run. */
  instance: string | null;
}

export interface GuestSetupHook {
  state: SetupState;
  /** Reads it again. */
  refresh: () => void;
  /** Applies or undoes an action; rejects with the reason in words. */
  change: (action: SetupName, undo: boolean) => Promise<void>;
}

/** The guest's setup, read when it is shown and when the VM starts again. */
export function useGuestSetup({ namespace, name, instance }: SetupTarget): GuestSetupHook {
  const [state, setState] = React.useState<SetupState>({ kind: 'loading' });
  const [tick, setTick] = React.useState(0);
  React.useEffect(() => {
    if (!instance) {
      setState({ kind: 'not-running' });
      return;
    }
    let alive = true;
    setState({ kind: 'loading' });
    readGuestSetup(namespace, name).then(s => alive && setState(s));
    return () => {
      alive = false;
    };
  }, [namespace, name, instance, tick]);
  const refresh = React.useCallback(() => setTick(t => t + 1), []);
  const change = React.useCallback(
    async (action: SetupName, undo: boolean) => {
      const setup = await changeGuestSetup(namespace, name, action, undo);
      setState(s => (s.kind === 'ok' ? { ...s, setup } : s));
    },
    [namespace, name]
  );
  return { state, refresh, change };
}

type Step = { at: 'ask' | 'working' | 'done' } | { at: 'failed'; message: string };

const NO_CHANGE: Record<SetupName, string> = {
  'remote-desktop':
    'Remote Desktop is on in Windows already, and Hangar has nothing more to set there. If the console still gets no answer, check the port in the RDP settings, or another firewall in the guest.',
  'frame-rate': 'Windows has this already.',
};

/** One action: what it changes, the question, then the result. */
export function SetupDialog({ guest, action: name, undo = false, onClose }: { guest: GuestSetupHook; action: SetupName; undo?: boolean; onClose: () => void }) {
  const [step, setStep] = React.useState<Step>({ at: 'ask' });
  const text = SETUP_ACTIONS[name];
  const { state } = guest;
  const action = state.kind === 'ok' ? setupAction(state.setup, name) : undefined;
  const changes = action ? setupChanges(action, undo) : [];
  const allowed = state.kind === 'ok' && (undo ? state.canUndo : state.canApply);
  const unavailable = !undo && action?.state === 'unavailable';
  const problem =
    setupProblem(state) ??
    (action && unavailable ? setupStateText(action) : undefined) ??
    (action && !changes.length ? (undo ? 'Nothing that Hangar set is left to undo.' : NO_CHANGE[name]) : undefined) ??
    (action && !allowed ? setupProblem({ kind: 'forbidden' }) : undefined);
  const asks = step.at !== 'done' && !!action && !problem;

  const go = async () => {
    setStep({ at: 'working' });
    try {
      await guest.change(name, undo);
      setStep({ at: 'done' });
    } catch (e) {
      setStep({ at: 'failed', message: (e as Error).message });
    }
  };

  return (
    <Dialog open onClose={step.at === 'working' ? undefined : onClose} maxWidth="sm" fullWidth aria-labelledby="hangar-guest-setup-title">
      <DialogTitle id="hangar-guest-setup-title" sx={{ fontSize: 18 }}>
        {undo ? text.undo : text.apply}
      </DialogTitle>
      <DialogContent sx={{ fontSize: 14, lineHeight: 1.55 }}>
        {step.at === 'done' ? (
          <Box role="status">{undo ? text.undone : text.applied}</Box>
        ) : problem ? (
          <Box>{problem}</Box>
        ) : !action ? (
          <Box role="status" sx={{ display: 'flex', alignItems: 'center', gap: 1.25 }}>
            <CircularProgress size={16} /> Reading what Windows has now…
          </Box>
        ) : (
          <>
            Hangar changes this in Windows, through the guest agent:
            <Box component="ul" sx={{ my: 1, pl: 2.5 }}>
              {changes.map(c => (
                <li key={c}>{c}</li>
              ))}
            </Box>
            {name === 'frame-rate'
              ? 'It applies after Windows restarts. Hangar does not restart it.'
              : undo
                ? 'A remote desktop session that is open now may end.'
                : 'Nothing else changes, and Undo in Configure → Remote desktop (RDP) puts it back.'}
          </>
        )}
        {step.at === 'failed' && (
          <Box role="alert" sx={{ mt: 1.5, color: 'error.main' }}>
            {step.message}
          </Box>
        )}
      </DialogContent>
      <DialogActions>
        <Button onClick={onClose} color="inherit" disabled={step.at === 'working'}>
          {asks ? 'Cancel' : 'Close'}
        </Button>
        {asks && (
          <Button onClick={go} disabled={step.at === 'working'} variant="contained" startIcon={step.at === 'working' ? <CircularProgress size={14} color="inherit" /> : undefined}>
            {undo ? 'Undo' : text.apply}
          </Button>
        )}
      </DialogActions>
    </Dialog>
  );
}

/** Turning on Remote Desktop, for the console: it reads the guest when it opens. */
export function TurnOnRemoteDesktop({ onClose, ...target }: SetupTarget & { onClose: () => void }) {
  const guest = useGuestSetup(target);
  return <SetupDialog guest={guest} action="remote-desktop" onClose={onClose} />;
}
