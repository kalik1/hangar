/*
 * The remote desktop toolbar's Share folder (useSharedFolder.ts): absent
 * where the browser cannot share a folder or the option is off; during a
 * session that has the drive, a panel to choose a folder of this computer
 * for the VM, change it or stop sharing it.
 */

import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Popover from '@mui/material/Popover';
import Typography from '@mui/material/Typography';
import React from 'react';
import { useTokens } from '../../ui/useTokens';
import { ToolTextButton } from '../parts';
import type { SharedFolder } from './useSharedFolder';
import { SHARED_FOLDER_NAME } from './useSharedFolder';

const ON = '#2FBF71';

export function SharedFolderButton({
  share,
  vmName,
  setting,
  connected,
  sessionHasDrive,
}: {
  share: SharedFolder;
  vmName: string;
  /** The Shared folder setting now. */
  setting: boolean;
  connected: boolean;
  /** The open session announced the drive (it started with the setting on). */
  sessionHasDrive: boolean;
}) {
  const t = useTokens();
  const [anchor, setAnchor] = React.useState<HTMLElement | null>(null);
  const usable = connected && sessionHasDrive && !share.refused;
  React.useEffect(() => {
    if (!usable) setAnchor(null);
  }, [usable]);
  if (share.unavailable || (!setting && !sessionHasDrive)) return null;

  const tooltip = !connected
    ? 'Available when the remote desktop is connected'
    : !sessionHasDrive
    ? 'Shared folder applies at the next connection'
    : share.refused
    ? 'The VM does not take a shared folder: drive redirection is off in the VM'
    : share.folder
    ? `Sharing “${share.folder.name}” with the VM`
    : 'Share a folder of this computer with the VM';

  return (
    <>
      <ToolTextButton
        icon="mdi:folder-network-outline"
        label="Share folder"
        dot={share.folder && usable ? ON : undefined}
        onClick={e => setAnchor(e.currentTarget)}
        disabled={!usable}
        tooltip={tooltip}
        aria-haspopup="dialog"
        aria-expanded={!!anchor}
      />
      <Popover
        open={!!anchor}
        anchorEl={anchor}
        onClose={() => setAnchor(null)}
        anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
        transformOrigin={{ vertical: 'top', horizontal: 'right' }}
        slotProps={{
          paper: {
            role: 'dialog',
            'aria-label': 'Shared folder',
            sx: { width: 360, p: 2, display: 'grid', gap: 1.25 },
          } as object,
        }}
      >
        <Typography component="h2" sx={{ fontSize: 15, fontWeight: 600 }}>
          Shared folder
        </Typography>
        <Box sx={{ fontSize: 13, lineHeight: 1.5 }}>
          {share.folder ? (
            <>
              “{share.folder.name}” is shared with {vmName} for this session: the drive “{SHARED_FOLDER_NAME}” in This PC,
              or \\tsclient\{SHARED_FOLDER_NAME}.
            </>
          ) : (
            <>
              Share a folder of this computer with {vmName} for this session. It is the drive “{SHARED_FOLDER_NAME}” in
              the VM's This PC; the VM reaches nothing outside the folder.
            </>
          )}
        </Box>
        {share.folder && (
          <Box sx={{ fontSize: 12.5, lineHeight: 1.45, color: t.muted }}>
            A file the VM writes reaches the folder when the program closes it. Explorer in the VM does not show changes
            made on this computer by itself: press F5.
          </Box>
        )}
        {share.problem && (
          <Box role="alert" sx={{ fontSize: 12.5, lineHeight: 1.45, color: '#B7791F' }}>
            {share.problem}
          </Box>
        )}
        <Box sx={{ display: 'flex', gap: 1, justifyContent: 'flex-end' }}>
          {share.folder && (
            <Button size="small" color="inherit" onClick={share.stop} sx={{ textTransform: 'none' }}>
              Stop sharing
            </Button>
          )}
          <Button
            size="small"
            variant="contained"
            disableElevation
            onClick={() => {
              share.choose();
            }}
            sx={{ textTransform: 'none' }}
          >
            {share.folder ? 'Share another folder…' : 'Choose a folder…'}
          </Button>
        </Box>
      </Popover>
    </>
  );
}
