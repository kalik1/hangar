/*
 * The remote desktop console's Files panel (toolbar → Files): files sent to
 * the VM and files from the VM, one row per transfer (transferRows.ts),
 * with their progress, problems and buttons. The file transfer fills it
 * (useRdpFiles.ts), and so can any other feature that brings files from
 * the VM, such as print jobs: rows from several features are listed
 * together and each row's buttons call back with the row's id.
 */

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import LinearProgress from '@mui/material/LinearProgress';
import Popover from '@mui/material/Popover';
import Typography from '@mui/material/Typography';
import React from 'react';
import { Led } from '../../ui/Led';
import { LED, LedTone } from '../../ui/tokens';
import { useTokens } from '../../ui/useTokens';
import type { TransferRow } from './transferRows';

const LED_OF: Record<TransferRow['tone'], LedTone> = { waiting: 'standby', active: 'busy', done: 'on', problem: 'fault' };

export function FilesPanel({
  anchorEl,
  onClose,
  rows,
  onAction,
  help,
  send,
  onSaveAll,
  onClear,
  container,
}: {
  anchorEl: HTMLElement | null;
  onClose: () => void;
  rows: TransferRow[];
  /** A row's button: the row's id and the button's. */
  onAction: (row: TransferRow, actionId: string) => void;
  /** What the panel is for, in a line or two. */
  help: string;
  /** Sending files to the VM: the pickers' callback, and why it cannot now (empty when it can). Absent: the panel offers none. */
  send?: { onPicked: (files: File[]) => void; whyNot: string };
  /** Saves every file the VM copied; absent when there is one or none. */
  onSaveAll?: () => void;
  /** Takes the finished transfers away; absent when there are none. */
  onClear?: () => void;
  /** Where the panel goes in the page (a fullscreen console); the page's body otherwise. */
  container?: HTMLElement | null;
}) {
  const t = useTokens();
  const filesInput = React.useRef<HTMLInputElement>(null);
  const folderInput = React.useRef<HTMLInputElement>(null);
  const fromVm = rows.filter(r => r.direction === 'from-vm');
  const toVm = rows.filter(r => r.direction === 'to-vm');

  const picked = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files ?? []);
    e.target.value = '';
    if (files.length) send?.onPicked(files);
  };

  const section = (title: string, list: TransferRow[], extra?: React.ReactNode) => (
    <Box component="section" aria-label={title}>
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mb: 0.5 }}>
        <Box component="h3" sx={{ m: 0, fontSize: 13, fontWeight: 600, flex: 1 }}>
          {title}
        </Box>
        {extra}
      </Box>
      {list.length === 0 ? (
        <Box sx={{ fontSize: 12.5, color: t.muted }}>Nothing yet</Box>
      ) : (
        <Box component="ul" sx={{ listStyle: 'none', m: 0, p: 0, display: 'grid', gap: 1 }}>
          {list.map(r => (
            <Row key={r.id} row={r} onAction={id => onAction(r, id)} />
          ))}
        </Box>
      )}
    </Box>
  );

  return (
    <Popover
      open={!!anchorEl}
      anchorEl={anchorEl}
      onClose={onClose}
      container={container ?? undefined}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{ paper: { 'aria-label': 'Files', sx: { width: 420, maxWidth: 'calc(100vw - 32px)', p: 2, display: 'grid', gap: 1.5 } } as any }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Icon icon="mdi:file-arrow-up-down-outline" width={18} />
        <Typography component="h2" sx={{ fontSize: 15, fontWeight: 600, flex: 1 }}>
          Files
        </Typography>
        {onClear && (
          <Button size="small" sx={{ textTransform: 'none' }} onClick={onClear}>
            Clear finished
          </Button>
        )}
      </Box>
      <Typography sx={{ fontSize: 12.5, color: t.muted }}>{help}</Typography>

      {section(
        'From the VM',
        fromVm,
        onSaveAll && (
          <Button size="small" variant="outlined" sx={{ textTransform: 'none' }} onClick={onSaveAll}>
            Save all
          </Button>
        )
      )}
      {send &&
        section(
          'To the VM',
          toVm,
          <Box sx={{ display: 'flex', gap: 0.75 }}>
            <Button
              size="small"
              variant="outlined"
              disabled={!!send.whyNot}
              title={send.whyNot || undefined}
              startIcon={<Icon icon="mdi:file-upload-outline" width={16} />}
              sx={{ textTransform: 'none' }}
              onClick={() => filesInput.current?.click()}
            >
              Send files
            </Button>
            <Button
              size="small"
              variant="outlined"
              disabled={!!send.whyNot}
              title={send.whyNot || undefined}
              startIcon={<Icon icon="mdi:folder-upload-outline" width={16} />}
              sx={{ textTransform: 'none' }}
              onClick={() => folderInput.current?.click()}
            >
              Send a folder
            </Button>
          </Box>
        )}
      {send?.whyNot && <Box sx={{ fontSize: 12.5, color: t.muted, mt: -1 }}>{send.whyNot}</Box>}
      {send && (
        <>
          <input ref={filesInput} type="file" multiple hidden aria-label="Files to send to the VM" onChange={picked} />
          <input
            ref={folderInput}
            type="file"
            hidden
            aria-label="Folder to send to the VM"
            onChange={picked}
            {...({ webkitdirectory: '' } as object)}
          />
        </>
      )}
    </Popover>
  );
}

function Row({ row, onAction }: { row: TransferRow; onAction: (id: string) => void }) {
  const t = useTokens();
  const problem = row.tone === 'problem';
  return (
    <Box
      component="li"
      aria-label={row.title}
      sx={{ display: 'grid', gridTemplateColumns: 'auto 1fr', columnGap: 1, rowGap: 0.25, alignItems: 'start', fontSize: 13 }}
    >
      <Box sx={{ pt: '2px', color: t.muted, display: 'inline-flex' }}>
        <Icon icon={row.icon} width={18} />
      </Box>
      <Box sx={{ minWidth: 0 }}>
        <Box sx={{ display: 'flex', alignItems: 'center', gap: 0.75, minWidth: 0 }}>
          <Led tone={LED_OF[row.tone]} size={7} />
          <Box component="span" sx={{ fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }} title={row.title}>
            {row.title}
          </Box>
        </Box>
        <Box sx={{ fontSize: 12.5, color: problem ? LED.fault : t.muted, mt: 0.25 }}>{row.detail}</Box>
        {row.progress !== undefined && (
          <LinearProgress
            variant={row.progress === null ? 'indeterminate' : 'determinate'}
            value={row.progress ?? undefined}
            aria-label={`${row.title}: progress`}
            sx={{ mt: 0.5, height: 4, borderRadius: 2 }}
          />
        )}
        {row.notes && (
          <Box component="ul" sx={{ m: 0, mt: 0.5, pl: 2, fontSize: 12, color: t.muted }}>
            {row.notes.map(n => (
              <li key={n}>{n}</li>
            ))}
          </Box>
        )}
        {row.actions.length > 0 && (
          <Box sx={{ display: 'flex', gap: 0.5, mt: 0.5, flexWrap: 'wrap' }}>
            {row.actions.map(a => (
              <Button
                key={a.id}
                size="small"
                variant={a.primary ? 'contained' : 'text'}
                disableElevation
                aria-label={`${a.label}: ${row.title}`}
                sx={{ textTransform: 'none', minWidth: 0, py: 0.25 }}
                onClick={() => onAction(a.id)}
              >
                {a.label}
              </Button>
            ))}
          </Box>
        )}
      </Box>
    </Box>
  );
}
