/*
 * In place of a console the VM does not offer (kinds.ts, availability):
 * why, and a button to the kind that works instead or to the settings
 * that would make it work; or what is being checked.
 */

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import React from 'react';
import { useTokens } from '../ui/useTokens';
import type { KindAction, KindAvailability } from './kinds';

export function ConsoleUnavailable({
  reason,
  onAction,
  minHeight = 180,
}: {
  reason: Exclude<KindAvailability, { state: 'available' }>;
  /** Switch to another kind, or go to the VM's settings. */
  onAction: (action: KindAction) => void;
  minHeight?: number;
}) {
  const t = useTokens();
  const action = reason.state === 'unavailable' ? reason.action : undefined;
  return (
    <Box sx={{ flex: 1, minHeight, display: 'grid', placeItems: 'center', background: t.chassis, color: t.chassisText, p: 3 }}>
      <Box sx={{ textAlign: 'center', maxWidth: 460 }} role={reason.state === 'checking' ? 'status' : undefined}>
        <Icon icon={reason.icon} width={28} style={{ opacity: 0.8 }} />
        <Box sx={{ fontSize: 16, fontWeight: 600, mt: 1 }}>{reason.title}</Box>
        {reason.detail && <Box sx={{ fontSize: 13.5, color: t.chassisMuted, mt: 0.75 }}>{reason.detail}</Box>}
        {action && (
          <Button variant="contained" disableElevation size="small" sx={{ textTransform: 'none', mt: 2 }} onClick={() => onAction(action)}>
            {action.label}
          </Button>
        )}
      </Box>
    </Box>
  );
}
