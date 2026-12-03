/*
 * Configure → Remote desktop (RDP), for Windows guests: what Hangar sets up
 * in Windows itself (console/rdp/GuestSetup.tsx), each with its state and
 * the buttons that apply or undo it.
 */

import Button from '@mui/material/Button';
import Typography from '@mui/material/Typography';
import React from 'react';
import { SetupDialog, useGuestSetup } from '../../console/rdp/GuestSetup';
import { runningInstance, SETUP_ACTIONS, setupChanges, SetupName, setupProblem, setupStateText } from '../../model/guestsetup';
import { Obj } from '../../model/types';
import { useTokens } from '../../ui/useTokens';
import { Help, Row } from './configParts';

export function RdpSetup({ vm, vmi }: { vm: Obj; vmi?: Obj | null }) {
  const t = useTokens();
  const guest = useGuestSetup({ namespace: vm.metadata.namespace as string, name: vm.metadata.name, instance: runningInstance(vmi) });
  const [asked, setAsked] = React.useState<{ action: SetupName; undo: boolean } | null>(null);
  const { state } = guest;
  const actions = state.kind === 'ok' ? state.setup.actions : [];
  // Windows Home: neither action is for it, said once.
  const home = actions.find(a => a.reason === 'edition');
  const problem = setupProblem(state) ?? (home && setupStateText(home));
  const button = (action: SetupName, undo: boolean) => (
    <Button
      size="small"
      color={undo ? 'inherit' : 'primary'}
      variant={undo ? 'text' : 'outlined'}
      onClick={() => setAsked({ action, undo })}
      aria-label={undo ? SETUP_ACTIONS[action].undo : undefined}
      sx={{ textTransform: 'none' }}
    >
      {undo ? 'Undo' : SETUP_ACTIONS[action].apply}
    </Button>
  );
  return (
    <>
      <Typography sx={{ fontSize: 13, fontWeight: 600, mt: 2, mb: 0.5 }}>In Windows</Typography>
      <Typography sx={{ fontSize: 12.5, color: t.muted, mb: 0.5 }}>
        Hangar can set these up in the guest, through its guest agent. Each one says what it changes first, and can be undone.
      </Typography>
      {state.kind === 'loading' && <Help>Reading what Windows has now…</Help>}
      {problem && <Help>{problem}</Help>}
      {state.kind === 'failed' && (
        <Button size="small" color="inherit" onClick={guest.refresh} sx={{ textTransform: 'none', px: 0 }}>
          Try again
        </Button>
      )}
      {state.kind === 'ok' &&
        !home &&
        actions.map(a => (
          <div key={a.name} role="group" aria-label={SETUP_ACTIONS[a.name].label} style={{ borderTop: `1px solid ${t.rule}` }}>
            <Row
              label={SETUP_ACTIONS[a.name].label}
              align="flex-start"
              action={
                <>
                  {state.canUndo && setupChanges(a, true).length > 0 && button(a.name, true)}
                  {state.canApply && a.state !== 'unavailable' && setupChanges(a, false).length > 0 && button(a.name, false)}
                </>
              }
            >
              {setupStateText(a)}
              <Help>{SETUP_ACTIONS[a.name].about}</Help>
            </Row>
          </div>
        ))}
      {state.kind === 'ok' && !home && !state.canApply && <Help>{setupProblem({ kind: 'forbidden' })}</Help>}
      {asked && <SetupDialog guest={guest} action={asked.action} undo={asked.undo} onClose={() => setAsked(null)} />}
    </>
  );
}
