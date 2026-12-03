/*
 * The notice of a print job on the remote desktop's screen: its name, Open
 * and Save, until the user acts on it. It lies over the picture at the
 * bottom right, above the guest's taskbar, away from the file transfer's
 * line and fullscreen's toolbar at the top; the screen keeps its size. It
 * never takes the keyboard from the guest: it has no focus of its own, and a
 * press of the mouse on it moves none.
 */

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import LinearProgress from '@mui/material/LinearProgress';
import React from 'react';
import { LED } from '../../ui/tokens';
import { useTokens } from '../../ui/useTokens';
import { overScreen, ScreenButton, ScreenClose } from '../parts';
import type { PrintNotice as Notice } from './printJobs';

export function PrintNotice({
  notice,
  captured,
  onAction,
  onFiles,
  onClose,
}: {
  notice: Notice | null;
  /** The mouse is captured: it cannot reach the buttons until it is released. */
  captured: boolean;
  /** A button of the job: the row's id and the button's. */
  onAction: (rowId: string, actionId: string) => void;
  /** Opens the Files panel at this element, which stays when the notice goes. */
  onFiles: (anchor: HTMLElement) => void;
  onClose: () => void;
}) {
  const t = useTokens();
  const place = React.useRef<HTMLDivElement>(null);
  const row = notice?.row;
  return (
    <Box
      ref={place}
      role="status"
      // Announced once it arrived, not at each step while it prints.
      aria-busy={row?.tone === 'active'}
      onMouseDown={(e: React.MouseEvent) => e.preventDefault()}
      sx={{ position: 'absolute', right: 12, bottom: 56, zIndex: 3, width: 360, maxWidth: 'calc(100% - 24px)' }}
    >
      {row && (
        <Box role="group" aria-label="Print job from the VM" sx={{ ...overScreen(t), display: 'flex', alignItems: 'flex-start', gap: 1, p: 0.75, pl: 1.25 }}>
          <Icon icon={row.icon} width={20} style={{ flex: 'none', marginTop: 4, opacity: 0.85 }} />
          <Box sx={{ flex: 1, minWidth: 0, pt: 0.25 }}>
            <Box title={row.title} sx={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
              {row.title}
            </Box>
            <Box sx={{ fontSize: 12.5, color: row.tone === 'problem' ? LED.fault : t.chassisMuted }}>{row.detail}</Box>
            {row.progress === null && <LinearProgress aria-label={`${row.title}: progress`} sx={{ my: 0.75, height: 3, borderRadius: 2 }} />}
            {captured && <Box sx={{ fontSize: 12.5, color: t.chassisMuted }}>Right Ctrl + Right Alt releases the mouse</Box>}
            {(row.actions.length > 0 || notice.more > 0) && (
              <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, mt: 0.75, mb: 0.5 }}>
                {row.actions.map(a => (
                  <ScreenButton key={a.id} plain={!a.primary} aria-label={`${a.label}: ${row.title}`} onClick={() => onAction(row.id, a.id)}>
                    {a.label}
                  </ScreenButton>
                ))}
                {notice.more > 0 && (
                  <ScreenButton plain sx={{ ml: 'auto' }} onClick={() => place.current && onFiles(place.current)}>
                    {notice.more} more in Files
                  </ScreenButton>
                )}
              </Box>
            )}
          </Box>
          <ScreenClose onClick={onClose} />
        </Box>
      )}
    </Box>
  );
}
