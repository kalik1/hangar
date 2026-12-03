/*
 * The console's Clipboard panel: what the VM copied last (with a button that
 * puts it on this computer's clipboard), a field to send text to the VM's
 * clipboard, and typing as the fallback for VMs without clipboard sharing.
 * The graphical console (VNC) shares text; the remote desktop (RDP) shares
 * pictures too.
 */

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Popover from '@mui/material/Popover';
import TextField from '@mui/material/TextField';
import Typography from '@mui/material/Typography';
import React from 'react';
import type { ClipboardMode } from '../model/clipboard';
import { Led } from '../ui/Led';
import { useTokens } from '../ui/useTokens';
import { pngSize } from './rdp/clipboard';

/** Puts text on this computer's clipboard. On plain http only within a click or key press (a user gesture). */
export async function writeHostClipboard(text: string): Promise<boolean> {
  if (typeof window !== 'undefined' && window.isSecureContext && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through: no permission or no focus */
    }
  }
  return copyWithCommand(text);
}

/**
 * document.execCommand('copy') with a one-shot copy handler: no selection or
 * focus change needed. Text, and formatted text when given (HTML).
 */
export function copyWithCommand(text: string, html?: string): boolean {
  const onCopy = (e: ClipboardEvent) => {
    e.clipboardData?.setData('text/plain', text);
    if (html) e.clipboardData?.setData('text/html', html);
    e.preventDefault();
  };
  document.addEventListener('copy', onCopy, true);
  try {
    return document.execCommand('copy');
  } catch {
    return false;
  } finally {
    document.removeEventListener('copy', onCopy, true);
  }
}

/** What the panel says about the clipboard: a lamp, a title, a line of help; shared when the VM's clipboard is reachable. */
export interface TrayStatus {
  tone: 'on' | 'standby' | 'off';
  title: string;
  help: string;
  shared: boolean;
}

const MODE_TEXT: Record<ClipboardMode, Omit<TrayStatus, 'shared'>> = {
  shared: {
    tone: 'on',
    title: 'Clipboard shared with the VM',
    help: "Ctrl+V in the console pastes this computer's clipboard. What you copy in the VM shows up here, and on this computer's clipboard when the browser allows it.",
  },
  pending: {
    tone: 'standby',
    title: 'Clipboard shared from the next power-on',
    help: 'Clipboard sharing is on for this VM but the running instance started without it. Until then, type text into the VM.',
  },
  'off-pending': {
    tone: 'standby',
    title: 'Clipboard shared until the next power-on',
    help: "Clipboard sharing was turned off; it stops at the next power-on.",
  },
  none: {
    tone: 'off',
    title: 'Clipboard not shared',
    help: "This VM does not share its clipboard: Hangar types the text as key presses (US layout). Turn on clipboard sharing in the VM's Configure tab; the guest needs the SPICE agent.",
  },
};

/** The graphical console's clipboard (the VM's clipboard port, see model/clipboard.ts). */
export function vncTrayStatus(mode: ClipboardMode): TrayStatus {
  return { ...MODE_TEXT[mode], shared: mode === 'shared' || mode === 'off-pending' };
}

/** A picture the VM copied, for the panel. */
export interface TrayPicture {
  /** An object URL of the PNG. */
  url: string;
  /** "Picture, 1920×1080". */
  label: string;
  /** The file name Save picture suggests. */
  fileName: string;
}

export function ClipboardTray({
  anchorEl,
  onClose,
  status,
  vmText,
  vmTextAt,
  vmPicture = null,
  canType,
  onSend,
  onType,
  onCopy,
  pictureFromPaste,
  container,
}: {
  anchorEl: HTMLElement | null;
  onClose: () => void;
  status: TrayStatus;
  vmText: string | null;
  vmTextAt: number | null;
  vmPicture?: TrayPicture | null;
  canType: boolean;
  /** Sends the field's text (and a picture pasted into it, with sendPictures) to the VM's clipboard. */
  onSend: (text: string, png?: Uint8Array) => void;
  /** Types the text as key presses; without it the panel does not offer typing. */
  onType?: (text: string) => void;
  /** Puts what the VM copied on this computer's clipboard, within the click; the default copies vmText. */
  onCopy?: () => boolean | Promise<boolean>;
  /** Reads a picture pasted into the field, which then goes to the VM too; without it the field takes text only. */
  pictureFromPaste?: (data: DataTransfer) => Promise<Uint8Array | null>;
  /** Where the panel goes in the page (a fullscreen console); the page's body otherwise. */
  container?: HTMLElement | null;
}) {
  const t = useTokens();
  const [draft, setDraft] = React.useState('');
  const [draftPicture, setDraftPicture] = React.useState<{ png: Uint8Array; label: string } | null>(null);
  const [copied, setCopied] = React.useState<'ok' | 'failed' | null>(null);
  const shared = status.shared;
  const m = status;
  const hasVm = !!vmText || !!vmPicture;
  const canSend = !!draft || !!draftPicture;

  React.useEffect(() => {
    if (!anchorEl) setCopied(null);
  }, [anchorEl]);

  const copy = async () => {
    const ok = onCopy ? await onCopy() : !!vmText && copyWithCommand(vmText);
    setCopied(ok ? 'ok' : 'failed');
  };

  // A picture pasted into the field (a screenshot): kept beside the text.
  const onPaste = (e: React.ClipboardEvent) => {
    if (!pictureFromPaste || !e.clipboardData) return;
    pictureFromPaste(e.clipboardData).then(
      png => {
        if (!png) return;
        const size = pngSize(png);
        setDraftPicture({ png, label: size ? `Picture, ${size.width}×${size.height}` : 'Picture' });
      },
      () => undefined
    );
  };

  // Ctrl+V into the field works on plain http too (a paste event, not the Clipboard API).
  return (
    <Popover
      open={!!anchorEl}
      anchorEl={anchorEl}
      onClose={onClose}
      container={container ?? undefined}
      anchorOrigin={{ vertical: 'bottom', horizontal: 'right' }}
      transformOrigin={{ vertical: 'top', horizontal: 'right' }}
      slotProps={{ paper: { sx: { width: 380, p: 2, display: 'grid', gap: 1.5 } } }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1 }}>
        <Led tone={m.tone} />
        <Typography component="h2" sx={{ fontSize: 15, fontWeight: 600 }}>
          {m.title}
        </Typography>
      </Box>
      <Typography sx={{ fontSize: 12.5, color: t.muted }}>{m.help}</Typography>

      {shared && (
        <Box>
          <Box sx={{ fontSize: 13, fontWeight: 600, mb: 0.5 }}>
            Copied in the VM
            {vmTextAt && (
              <Box component="span" sx={{ fontWeight: 400, color: t.muted, ml: 0.75 }}>
                {new Date(vmTextAt).toLocaleTimeString()}
              </Box>
            )}
          </Box>
          {(vmText !== null || !vmPicture) && (
            <TextField
              fullWidth
              multiline
              minRows={2}
              maxRows={6}
              size="small"
              value={vmText ?? ''}
              placeholder="Nothing yet: copy something in the VM"
              InputProps={{ readOnly: true, sx: { fontFamily: t.font.mono, fontSize: 12.5 } }}
              inputProps={{ 'aria-label': 'Text copied in the VM' }}
            />
          )}
          {vmPicture && (
            <Box sx={{ mt: vmText !== null ? 0.75 : 0 }}>
              <Box
                component="img"
                src={vmPicture.url}
                alt="Picture copied in the VM"
                sx={{
                  display: 'block',
                  maxWidth: '100%',
                  maxHeight: 160,
                  border: `1px solid ${t.rule}`,
                  borderRadius: `${t.radius.small}px`,
                  background: t.sunken,
                }}
              />
              <Box sx={{ fontSize: 12, color: t.muted, mt: 0.5 }}>{vmPicture.label}</Box>
            </Box>
          )}
          <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 0.75, flexWrap: 'wrap' }}>
            <Button
              size="small"
              variant="outlined"
              disabled={!hasVm}
              startIcon={<Icon icon="mdi:content-copy" width={16} />}
              sx={{ textTransform: 'none' }}
              onClick={copy}
            >
              Copy to this computer
            </Button>
            {vmPicture && (
              <Button
                size="small"
                variant="outlined"
                href={vmPicture.url}
                download={vmPicture.fileName}
                startIcon={<Icon icon="mdi:download" width={16} />}
                sx={{ textTransform: 'none' }}
              >
                Save picture
              </Button>
            )}
            {copied && (
              <Box sx={{ fontSize: 12.5, color: copied === 'ok' ? t.muted : '#E5484D' }}>
                {copied === 'ok'
                  ? 'Copied'
                  : vmText
                  ? 'The browser refused: select the text and press Ctrl+C'
                  : 'The browser refused: Save picture keeps it'}
              </Box>
            )}
          </Box>
        </Box>
      )}

      {(shared || onType) && (
        <Box>
          <Box sx={{ fontSize: 13, fontWeight: 600, mb: 0.5 }}>{shared ? 'Send to the VM' : 'Type into the VM'}</Box>
          <TextField
            fullWidth
            multiline
            minRows={2}
            maxRows={6}
            size="small"
            value={draft}
            onChange={e => setDraft(e.target.value)}
            onPaste={onPaste}
            placeholder={pictureFromPaste && shared ? 'Paste text or a picture here' : 'Paste text here'}
            InputProps={{ sx: { fontFamily: t.font.mono, fontSize: 12.5 } }}
            inputProps={{ 'aria-label': shared ? 'Text for the VM clipboard' : 'Text to type into the VM' }}
          />
          {draftPicture && shared && (
            <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, mt: 0.5, fontSize: 12.5, color: t.muted }}>
              <Icon icon="mdi:image-outline" width={16} />
              {draftPicture.label}
              <Button size="small" sx={{ textTransform: 'none', minWidth: 0 }} onClick={() => setDraftPicture(null)}>
                Remove
              </Button>
            </Box>
          )}
          <Box sx={{ display: 'flex', gap: 1, mt: 0.75, flexWrap: 'wrap' }}>
            {shared && (
              <Button
                size="small"
                variant="contained"
                disableElevation
                disabled={!canSend || !canType}
                sx={{ textTransform: 'none' }}
                onClick={() => {
                  onSend(draft, draftPicture?.png);
                  setDraftPicture(null);
                  onClose();
                }}
              >
                Put on the VM&apos;s clipboard
              </Button>
            )}
            {onType && (
              <Button
                size="small"
                variant={shared ? 'outlined' : 'contained'}
                disableElevation
                disabled={!draft || !canType}
                sx={{ textTransform: 'none' }}
                onClick={() => {
                  onType(draft);
                  onClose();
                }}
              >
                Type it
              </Button>
            )}
          </Box>
        </Box>
      )}
    </Popover>
  );
}
