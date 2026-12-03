/*
 * In place of a console the VM does not offer (kinds.ts, availability):
 * why, and a button to the kind that works instead or to the settings
 * that would make it work; or what is being checked. Where a Windows guest
 * does not answer, Hangar offers to turn on its Remote Desktop, here.
 */

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import React from 'react';
import { runningInstance } from '../model/guestsetup';
import type { Obj } from '../model/types';
import { useTokens } from '../ui/useTokens';
import type { KindAction, KindAvailability } from './kinds';

// Loaded on use: it needs Headlamp's API client.
const TurnOnRemoteDesktop = React.lazy(() => import('./rdp/GuestSetup').then(m => ({ default: m.TurnOnRemoteDesktop })));

export function ConsoleUnavailable({
  reason,
  onAction,
  vm,
  vmi,
  minHeight = 180,
}: {
  reason: Exclude<KindAvailability, { state: 'available' }>;
  /** Switch to another kind, or go to the VM's settings. */
  onAction: (action: KindAction) => void;
  /** The VM and its running instance, to set up its guest. */
  vm?: Obj | null;
  vmi?: Obj | null;
  minHeight?: number;
}) {
  const t = useTokens();
  const [turnOn, setTurnOn] = React.useState(false);
  const action = reason.state === 'unavailable' ? reason.action : undefined;
  const offersTurnOn = reason.state === 'unavailable' && !!reason.turnOnRemoteDesktop && !!vm;
  return (
    <Box sx={{ flex: 1, minHeight, display: 'grid', placeItems: 'center', background: t.chassis, color: t.chassisText, p: 3 }}>
      <Box sx={{ textAlign: 'center', maxWidth: 460 }} role={reason.state === 'checking' ? 'status' : undefined}>
        <Icon icon={reason.icon} width={28} style={{ opacity: 0.8 }} />
        <Box sx={{ fontSize: 16, fontWeight: 600, mt: 1 }}>{reason.title}</Box>
        {reason.detail && <Box sx={{ fontSize: 13.5, color: t.chassisMuted, mt: 0.75 }}>{reason.detail}</Box>}
        {(action || offersTurnOn) && (
          <Box sx={{ display: 'flex', gap: 1, justifyContent: 'center', flexWrap: 'wrap', mt: 2 }}>
            {offersTurnOn && (
              <Button variant="contained" disableElevation size="small" sx={{ textTransform: 'none' }} onClick={() => setTurnOn(true)}>
                Turn on Remote Desktop
              </Button>
            )}
            {action && (
              <Button
                variant={offersTurnOn ? 'text' : 'contained'}
                disableElevation
                size="small"
                sx={{ textTransform: 'none', ...(offersTurnOn && { color: t.chassisText }) }}
                onClick={() => onAction(action)}
              >
                {action.label}
              </Button>
            )}
          </Box>
        )}
      </Box>
      {turnOn && vm && (
        <React.Suspense fallback={null}>
          <TurnOnRemoteDesktop
            namespace={vm.metadata.namespace as string}
            name={vm.metadata.name}
            instance={runningInstance(vmi)}
            onClose={() => setTurnOn(false)}
          />
        </React.Suspense>
      )}
    </Box>
  );
}
