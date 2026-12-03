/*
 * In place of a console the VM does not offer (kinds.ts, availability):
 * why, and a button to the kind that works instead.
 */

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import React from 'react';
import { useTokens } from '../ui/useTokens';
import type { KindAvailability } from './kinds';

export function ConsoleUnavailable({
  reason,
  onAction,
  minHeight = 180,
}: {
  reason: Extract<KindAvailability, { state: 'unavailable' }>;
  /** Switch to the console kind with that id. */
  onAction: (kind: string) => void;
  minHeight?: number;
}) {
  const t = useTokens();
  return (
    <Box sx={{ flex: 1, minHeight, display: 'grid', placeItems: 'center', background: t.chassis, color: t.chassisText, p: 3 }}>
      <Box sx={{ textAlign: 'center', maxWidth: 460 }}>
        <Icon icon={reason.icon} width={28} style={{ opacity: 0.8 }} />
        <Box sx={{ fontSize: 16, fontWeight: 600, mt: 1 }}>{reason.title}</Box>
        <Box sx={{ fontSize: 13.5, color: t.chassisMuted, mt: 0.75 }}>{reason.detail}</Box>
        {reason.action && (
          <Button
            variant="contained"
            disableElevation
            size="small"
            sx={{ textTransform: 'none', mt: 2 }}
            onClick={() => reason.action && onAction(reason.action.kind)}
          >
            {reason.action.label}
          </Button>
        )}
      </Box>
    </Box>
  );
}
