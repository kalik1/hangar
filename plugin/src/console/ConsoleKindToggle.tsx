/*
 * The console type switch (Graphical / Serial / …) of the Console tab and
 * the console window, one button per console kind. A kind the user's role
 * does not allow stays visible, disabled, with the reason. A kind with a
 * check (the remote desktop) carries a light: lit when the check confirms
 * the VM answers, with what it found, for every user who may see it.
 */

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import React from 'react';
import { NOT_ALLOWED } from '../api/permissions';
import { Led } from '../ui/Led';
import { useTokens } from '../ui/useTokens';
import type { ConsoleAccess } from './access';
import { CONSOLE_KINDS, ConsoleKind, KindAvailability } from './kinds';

/** The light of a kind with a check, and what it says. */
function light(a: KindAvailability | undefined): { tone: 'on' | 'busy' | 'off'; text: string } | undefined {
  if (!a) return undefined;
  if (a.state === 'available') return a.note ? { tone: a.verified ? 'on' : 'off', text: a.note } : undefined;
  return { tone: a.state === 'checking' ? 'busy' : 'off', text: a.title };
}

export interface ConsoleKindToggleProps {
  /** The id of the kind shown. */
  value: string;
  onChange: (kind: ConsoleKind) => void;
  /** From useConsoleAccess; a kind missing from it is allowed. */
  allowed?: ConsoleAccess;
  /** From useConsoleAvailability: the light of the kinds with a check. */
  availability?: Record<string, KindAvailability>;
  kinds?: readonly ConsoleKind[];
  /** On the dark chassis of the console window. */
  chassis?: boolean;
}

export function ConsoleKindToggle({ value, onChange, allowed, availability, kinds = CONSOLE_KINDS, chassis }: ConsoleKindToggleProps) {
  const t = useTokens();
  return (
    <ToggleButtonGroup
      size="small"
      exclusive
      value={value}
      onChange={(_, id: string | null) => {
        const kind = id ? kinds.find(k => k.id === id) : undefined;
        if (kind) onChange(kind);
      }}
      aria-label="Console type"
      sx={
        chassis
          ? {
              '& .MuiToggleButton-root': { color: t.chassisMuted, borderColor: 'rgba(255,255,255,0.16)' },
              '& .Mui-selected': { color: `${t.chassisText} !important`, background: 'rgba(255,255,255,0.10) !important' },
              '& .Mui-disabled': { color: `${t.chassisMuted} !important`, opacity: 0.45 },
            }
          : undefined
      }
    >
      {kinds.map(k => {
        const ok = allowed?.[k.id] !== false;
        const lamp = k.check ? light(availability?.[k.id]) : undefined;
        const button = (
          <ToggleButton key={k.id} value={k.id} disabled={!ok} sx={{ textTransform: 'none', py: 0.25, px: chassis ? 1.25 : 1.5 }}>
            <Icon icon={k.icon} width={16} style={{ marginRight: 6 }} /> {k.label}
            {lamp && (
              <Box component="span" sx={{ display: 'inline-flex', ml: 0.75 }}>
                <Led tone={lamp.tone} size={7} title={lamp.text} />
              </Box>
            )}
          </ToggleButton>
        );
        return ok ? (
          button
        ) : (
          <Tooltip key={k.id} title={lamp ? `${NOT_ALLOWED}. ${lamp.text}.` : NOT_ALLOWED}>
            {/* A span so the tooltip still works on a disabled button. */}
            <span style={{ display: 'inline-flex' }}>{button}</span>
          </Tooltip>
        );
      })}
    </ToggleButtonGroup>
  );
}
