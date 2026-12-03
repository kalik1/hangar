/*
 * The remote desktop's Diagnostics panel, under the screen while the
 * Diagnostics switch (settings menu) is on: the connection's details, the
 * picture's codec, throughput and a log, with a report to copy. Nothing of
 * it shows, and nothing is gathered, while it is off.
 */

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import IconButton from '@mui/material/IconButton';
import React from 'react';
import { RDP_OPTION_KEYS, RDP_OPTIONS, RdpConsoleSettings } from '../../model/rdpOptions';
import { useTokens } from '../../ui/useTokens';
import { writeHostClipboard } from '../ClipboardTray';
import { IRONRDP_BUILD } from '../ironrdp.generated';
import { rdpPath } from '../paths';
import { RDP_PROTOCOL } from './client';
import { formatBitRate, formatBytes, formatDuration, graphicsText, pictureCodec, videoText } from './diagnostics';
import { DIAGNOSTICS_LOG_LEVEL } from './settings';
import { Diagnostics, DiagnosticsSource, useRdpDiagnostics } from './useRdpDiagnostics';

/** The settings a session started with, in words. */
function settingsText(s: RdpConsoleSettings | null): string {
  if (!s) return 'No session';
  return RDP_OPTION_KEYS.filter(k => RDP_OPTIONS[k].offered)
    .map(k => `${RDP_OPTIONS[k].label} ${s[k] ? 'on' : 'off'}`)
    .join(', ');
}

function guestText(d: Diagnostics): string {
  const c = d.probe;
  if (!c) return 'Asking the guest bridge…';
  if (c.kind === 'answer') {
    const p = c.probe;
    const how = [p.protocols?.join(', '), p.nla ? 'NLA' : null].filter(Boolean).join(', ');
    return `${p.address ? `${p.address}:${p.port}` : `port ${p.port}`}${how ? `, ${how}` : ''} (rdpprobe: ${p.reason})`;
  }
  if (c.kind === 'absent') return 'No guest bridge';
  if (c.kind === 'unavailable') return 'The guest bridge does not answer';
  if (c.kind === 'forbidden') return 'Your role may not ask rdpprobe';
  return `rdpprobe failed: ${c.message}`;
}

/** The panel's rows, also the report's lines. */
export function diagnosticsRows(
  d: Diagnostics,
  s: { namespace: string; name: string; statusLabel: string; settings: RdpConsoleSettings | null; desktop: string | null; logLevel: string }
): [string, string][] {
  const since = d.openedAt ?? d.startedAt;
  const codec =
    d.joinedLate && !d.decoder && !d.graphics
      ? 'Not known: Diagnostics was turned on during this session (reconnect to see it)'
      : pictureCodec(s.settings ? { h264: s.settings.h264, browser: d.browserH264, decoder: d.decoder ?? undefined, graphics: d.graphics } : null);
  const rows: [string, string][] = [
    ['Session', `${s.statusLabel}${since && s.settings ? ` for ${formatDuration(d.now - since)}` : ''}`],
    ['Desktop', s.desktop ?? '—'],
    ['Settings', settingsText(s.settings)],
    ['Graphics', s.settings ? graphicsText(d.graphics) : '—'],
    ['Picture', codec],
  ];
  if (d.decoder && d.rates) {
    rows.push(['Video', `${d.rates.pictures.toFixed(0)} pictures/s, ${formatBitRate(d.rates.videoBytes)}`]);
  }
  const speed = d.video[d.video.length - 1];
  if (speed) rows.push(['Video speed', videoText(speed)]);
  rows.push([
    'Throughput',
    d.rates
      ? `from the VM ${formatBitRate(d.rates.received)}, to the VM ${formatBitRate(d.rates.sent)} (in all ${formatBytes(d.totals.received)} and ${formatBytes(d.totals.sent)})`
      : '—',
  ]);
  rows.push(['VM', guestText(d)]);
  rows.push(['Through', `${rdpPath(s.namespace, s.name)} (websocket, ${RDP_PROTOCOL})`]);
  rows.push([
    'Client',
    `IronRDP ${IRONRDP_BUILD}, log level ${s.logLevel}${
      s.logLevel === DIAGNOSTICS_LOG_LEVEL ? '' : ` (reload the page for IronRDP's ${DIAGNOSTICS_LOG_LEVEL} log)`
    }`,
  ]);
  return rows;
}

const time = (at: number) => new Date(at).toLocaleTimeString();

/** The guest bridge's rdpprobe, loaded when asked (as the console kind's check does). */
const readProbe: DiagnosticsSource['readProbe'] = (namespace, name) =>
  import('./probe').then(m => m.readRdpProbe(namespace, name));

export function DiagnosticsPanel(
  props: Omit<DiagnosticsSource, 'readProbe'> & {
    statusLabel: string;
    logLevel: string;
    onClose: () => void;
    readProbe?: DiagnosticsSource['readProbe'];
  }
) {
  const t = useTokens();
  const d = useRdpDiagnostics({ ...props, readProbe: props.readProbe ?? readProbe });
  const [copied, setCopied] = React.useState<boolean | null>(null);
  const desktop = props.resolution ? `${props.resolution.width}×${props.resolution.height}` : null;
  const rows = diagnosticsRows(d, { ...props, desktop });
  const logRef = React.useRef<HTMLDivElement>(null);

  React.useEffect(() => {
    const el = logRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [d.log.length]);

  const copy = async () => {
    const report = [
      `Remote desktop of ${props.namespace}/${props.name}, ${new Date().toISOString()}`,
      ...rows.map(([k, v]) => `${k}: ${v}`),
      ...(d.video.length ? ['', 'Video speed, the last seconds with pictures:', ...d.video.map(videoText)] : []),
      '',
      ...d.log.map(l => `${new Date(l.at).toISOString()} ${l.source} ${l.text}`),
    ].join('\n');
    setCopied(await writeHostClipboard(report));
  };

  const button = {
    color: t.chassisText,
    textTransform: 'none',
    fontSize: 12.5,
    '&:hover': { background: 'rgba(255,255,255,0.08)' },
  } as const;

  return (
    <Box
      role="region"
      aria-label="Diagnostics"
      sx={{
        // One height whatever its rows and log hold: a panel that grew with
        // each line shrank the screen, and automatic resolution then asked
        // the VM for a smaller desktop after every line (its own log line).
        flex: 'none',
        height: 220,
        maxHeight: '40%',
        display: 'flex',
        flexDirection: 'column',
        borderTop: `1px solid ${t.chassisEdge}`,
        color: t.chassisText,
        fontSize: 12.5,
        minHeight: 0,
      }}
    >
      <Box sx={{ display: 'flex', alignItems: 'center', gap: 1, px: 1.25, py: 0.5 }}>
        <Box component="span" sx={{ fontWeight: 600, fontSize: 13 }}>
          Diagnostics
        </Box>
        <Box sx={{ flex: 1 }} />
        {copied !== null && (
          <Box component="span" role="status" sx={{ color: t.chassisMuted }}>
            {copied ? 'Copied' : 'Could not copy'}
          </Box>
        )}
        <Button size="small" onClick={copy} startIcon={<Icon icon="mdi:content-copy" width={14} />} sx={button}>
          Copy report
        </Button>
        <IconButton size="small" aria-label="Turn Diagnostics off" onClick={props.onClose} sx={{ color: t.chassisMuted }}>
          <Icon icon="mdi:close" width={16} height={16} />
        </IconButton>
      </Box>
      <Box sx={{ flex: 1, overflow: 'auto', px: 1.25, pb: 1, minHeight: 0 }}>
        <Box
          component="dl"
          sx={{ m: 0, display: 'grid', gridTemplateColumns: 'max-content 1fr', columnGap: 1.5, rowGap: 0.25 }}
        >
          {rows.map(([k, v]) => (
            <React.Fragment key={k}>
              <Box component="dt" sx={{ color: t.chassisMuted }}>
                {k}
              </Box>
              <Box component="dd" sx={{ m: 0, fontFamily: t.font.mono, overflowWrap: 'anywhere' }}>
                {v}
              </Box>
            </React.Fragment>
          ))}
        </Box>
        <Box
          ref={logRef}
          role="log"
          aria-label="Diagnostics log"
          sx={{
            mt: 1,
            maxHeight: 140,
            overflow: 'auto',
            fontFamily: t.font.mono,
            fontSize: 11.5,
            lineHeight: 1.5,
            background: 'rgba(255,255,255,0.04)',
            border: `1px solid ${t.chassisEdge}`,
            borderRadius: `${t.radius.small}px`,
            p: 0.75,
          }}
        >
          {d.log.length === 0 && <Box sx={{ color: t.chassisMuted }}>Nothing yet.</Box>}
          {d.log.map((l, i) => (
            <Box key={i} sx={{ whiteSpace: 'pre-wrap', overflowWrap: 'anywhere' }}>
              <Box component="span" sx={{ color: t.chassisMuted }}>
                {time(l.at)} {l.source}
              </Box>{' '}
              {l.text}
            </Box>
          ))}
        </Box>
      </Box>
    </Box>
  );
}
