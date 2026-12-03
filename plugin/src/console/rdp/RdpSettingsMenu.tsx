/*
 * The remote desktop's settings menu (toolbar → Settings): one switch per
 * option the console offers (model/rdpOptions.ts RDP_OPTIONS), at its
 * effective value, kept for this VM in this browser (useRdpSettings.ts),
 * with a way back to the VM's defaults. A change the open session cannot
 * take (negotiated when it opened) says so and offers to reconnect now.
 * Last, the Diagnostics switch: off by default, it shows the technical
 * panel under the screen (DiagnosticsPanel.tsx).
 */

import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Divider from '@mui/material/Divider';
import Popover from '@mui/material/Popover';
import Switch from '@mui/material/Switch';
import Typography from '@mui/material/Typography';
import React from 'react';
import { RDP_OPTION_KEYS, RDP_OPTIONS, RdpOption } from '../../model/rdpOptions';
import { useTokens } from '../../ui/useTokens';
import type { RdpSettings } from './useRdpSettings';

const WARN = '#B7791F';

export function RdpSettingsMenu({
  anchorEl,
  onClose,
  settings,
  pending,
  onReconnect,
  diagnostics,
  onDiagnostics,
  unavailable = {},
  container,
}: {
  anchorEl: HTMLElement | null;
  onClose: () => void;
  settings: RdpSettings;
  /** Options the open session has otherwise (reconnectNeeded): they apply at the next connection. */
  pending: RdpOption[];
  /** Ends the session and leads to the sign-in, for the next connection. */
  onReconnect: () => void;
  diagnostics: boolean;
  onDiagnostics: (on: boolean) => void;
  /** Options this browser or guest cannot have, with why: shown disabled. */
  unavailable?: Partial<Record<RdpOption, string>>;
  /** Where the menu goes in the page (a fullscreen console); the page's body otherwise. */
  container?: HTMLElement | null;
}) {
  const t = useTokens();
  const shown = RDP_OPTION_KEYS.filter(k => RDP_OPTIONS[k].offered);
  const waiting = pending.filter(k => RDP_OPTIONS[k].offered);
  const caption = (k: RdpOption): string | null => {
    if (settings.from[k] === 'user') return `Your choice; this VM's default is ${settings.vmValues[k] ? 'on' : 'off'}`;
    return settings.from[k] === 'vm' ? "This VM's default" : null;
  };

  return (
    <Popover
      open={!!anchorEl}
      anchorEl={anchorEl}
      onClose={onClose}
      container={container ?? undefined}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{
        paper: {
          role: 'dialog',
          'aria-label': 'Remote desktop settings',
          sx: { width: 360, p: 2, display: 'grid', gap: 1.25 },
        } as object,
      }}
    >
      <Box>
        <Typography component="h2" sx={{ fontSize: 15, fontWeight: 600 }}>
          Remote desktop settings
        </Typography>
        <Typography sx={{ fontSize: 12.5, color: t.muted }}>For this VM, in this browser.</Typography>
      </Box>

      {shown.map(k => {
        const o = RDP_OPTIONS[k];
        const why = unavailable[k];
        const note = caption(k);
        return (
          <Box key={k} sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
            <Switch
              size="small"
              checked={settings.values[k]}
              disabled={!!why}
              onChange={e => settings.set(k, e.target.checked)}
              inputProps={{ 'aria-label': o.label }}
              sx={{ mt: 0.25, flex: 'none' }}
            />
            <Box sx={{ minWidth: 0 }}>
              <Box sx={{ fontSize: 13.5, fontWeight: 500 }}>{o.label}</Box>
              <Box sx={{ fontSize: 12.5, color: t.muted, lineHeight: 1.45 }}>{why ?? o.help}</Box>
              {note && <Box sx={{ fontSize: 12, color: t.muted, fontStyle: 'italic', mt: 0.25 }}>{note}</Box>}
              {waiting.includes(k) && <Box sx={{ fontSize: 12, color: WARN, mt: 0.25 }}>Applies at the next connection</Box>}
            </Box>
          </Box>
        );
      })}

      {waiting.length > 0 && (
        <Box
          role="status"
          sx={{ display: 'flex', alignItems: 'center', gap: 1, p: 1, border: `1px solid ${WARN}`, borderRadius: `${t.radius.small}px` }}
        >
          <Box sx={{ flex: 1, fontSize: 12.5, lineHeight: 1.45 }}>
            The session keeps what it started with. Reconnect to use the new settings: you sign in again.
          </Box>
          <Button size="small" variant="contained" disableElevation onClick={onReconnect} sx={{ textTransform: 'none', flex: 'none' }}>
            Reconnect now
          </Button>
        </Box>
      )}

      <Box>
        <Button size="small" color="inherit" disabled={!settings.customized} onClick={settings.reset} sx={{ textTransform: 'none', px: 0.5 }}>
          Reset to the VM's defaults
        </Button>
      </Box>

      <Divider />

      <Box sx={{ display: 'flex', gap: 1, alignItems: 'flex-start' }}>
        <Switch
          size="small"
          checked={diagnostics}
          onChange={e => onDiagnostics(e.target.checked)}
          inputProps={{ 'aria-label': 'Diagnostics' }}
          sx={{ mt: 0.25, flex: 'none' }}
        />
        <Box>
          <Box sx={{ fontSize: 13.5, fontWeight: 500 }}>Diagnostics</Box>
          <Box sx={{ fontSize: 12.5, color: t.muted, lineHeight: 1.45 }}>
            Connection details, the picture's codec, throughput and a log under the screen, to troubleshoot or report a problem.
          </Box>
        </Box>
      </Box>
    </Popover>
  );
}
