/*
 * Configure → Remote desktop (RDP): whether Hangar's remote desktop console
 * reaches this VM, and on which port (model/rdp.ts; the guest bridge honours
 * the same annotations), and the console's defaults for the VM
 * (hangar.magesgate.com/rdp-defaults: one switch per option the console
 * offers, model/rdpOptions.ts). Read-only for users who cannot change the VM.
 * Windows guests get what Hangar sets up inside them too (RdpSetup.tsx).
 */

import { Icon } from '@iconify/react';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Switch from '@mui/material/Switch';
import TextField from '@mui/material/TextField';
import ToggleButton from '@mui/material/ToggleButton';
import ToggleButtonGroup from '@mui/material/ToggleButtonGroup';
import Tooltip from '@mui/material/Tooltip';
import Typography from '@mui/material/Typography';
import React from 'react';
import { useLocation } from 'react-router-dom';
import * as A from '../../api/actions';
import { NOT_ALLOWED, useCan } from '../../api/permissions';
import { A_RDP, A_RDP_DEFAULTS, A_RDP_PORT, parseRdpMode, parseRdpPort, portFieldError, RDP_DEFAULT_PORT, RdpMode, rdpPatch, rdpSettings } from '../../model/rdp';
import {
  effectiveRdpSettings,
  parseRdpDefaults,
  RDP_OPTION_KEYS,
  RDP_OPTIONS,
  RdpConsoleSettings,
  rdpDefaultsText,
  RdpOption,
} from '../../model/rdpOptions';
import { Obj } from '../../model/types';
import { useK8s } from '../../shell/settings';
import { K8sName, Panel } from '../../ui/kit';
import { useTokens } from '../../ui/useTokens';
import { Help, quiet, Row } from './configParts';
import { RdpSetup } from './RdpSetup';

/** The anchor of this section: the console's "Open the RDP settings" goes to …/configure#rdp. */
export const RDP_ANCHOR = 'rdp';

const MODES: { value: RdpMode; label: string }[] = [
  { value: 'auto', label: 'Automatic' },
  { value: 'on', label: 'On' },
  { value: 'off', label: 'Off' },
];

function meaning(mode: RdpMode, windows: boolean): string {
  if (mode === 'on') return 'On: Hangar checks that the guest answers on this port, and connects only there.';
  if (mode === 'off') return 'Off: Hangar never connects to the guest’s RDP port.';
  return windows
    ? 'On: the guest runs Windows. Automatic is on for Windows guests, off for others.'
    : 'Off: Hangar turns it on by itself for Windows guests only. Switch it on if this guest runs an RDP server.';
}

const WINDOWS_TIPS =
  "A VM with its own graphics card needs the graphics card's driver in Windows: Windows Update usually installs it by itself after a while. " +
  'Windows limits remote sessions to 30 frames per second: 60 frames per second, below, lifts that.';

/** Optional settings of a Windows guest (README, "Remote desktop (RDP)"): a button, so the keyboard and a tap reach them too. */
function WindowsTips() {
  const t = useTokens();
  return (
    <Tooltip describeChild enterTouchDelay={0} title={WINDOWS_TIPS}>
      <Box
        component="button"
        type="button"
        sx={{
          display: 'inline-flex',
          alignItems: 'center',
          gap: 0.5,
          mt: 1,
          p: 0,
          border: 'none',
          background: 'none',
          font: 'inherit',
          fontSize: 12.5,
          color: t.muted,
          cursor: 'help',
        }}
      >
        <Icon icon="mdi:information-outline" width={14} /> Tips for a smoother desktop
      </Box>
    </Tooltip>
  );
}

export function RdpPanel({ vm, vmi }: { vm: Obj; vmi?: Obj | null }) {
  const t = useTokens();
  const k8s = useK8s();
  const location = useLocation();
  const ref = React.useRef<HTMLDivElement>(null);
  React.useEffect(() => {
    if (location.hash === `#${RDP_ANCHOR}`) ref.current?.scrollIntoView?.({ block: 'start' });
  }, [location.hash]);

  const canPatch = useCan({ verb: 'patch', group: 'kubevirt.io', resource: 'virtualmachines', namespace: vm.metadata.namespace, name: vm.metadata.name });
  const a = vm.metadata.annotations ?? {};
  const settings = rdpSettings(vm, vmi);
  const rawPort = a[A_RDP_PORT];
  // The field shows the VM's own port; empty when it has none (or one Hangar does not take).
  const savedPortText = (rawPort ?? '').trim() !== '' && !portFieldError(rawPort ?? '') ? String(settings.port) : '';
  // An edit holds while the VM's own values are the ones it started from.
  // The console's defaults for this VM: built-in, overridden by the annotation.
  const rawDefaults = a[A_RDP_DEFAULTS];
  const parsedDefaults = parseRdpDefaults(rawDefaults);
  const savedDefaults = effectiveRdpSettings(parsedDefaults.values, {}).values;
  const savedKey = `${settings.mode}|${savedPortText}|${rawDefaults ?? ''}`;
  const [edit, setEdit] = React.useState<{ from: string; mode: RdpMode; port: string; defaults: RdpConsoleSettings } | null>(null);
  const current = edit && edit.from === savedKey ? edit : { mode: settings.mode, port: savedPortText, defaults: savedDefaults };
  const change = (next: Partial<{ mode: RdpMode; port: string; defaults: RdpConsoleSettings }>) =>
    setEdit({ from: savedKey, mode: current.mode, port: current.port, defaults: current.defaults, ...next });
  const setDefault = (k: RdpOption, on: boolean) => change({ defaults: { ...current.defaults, [k]: on } });
  const portError = portFieldError(current.port);
  const defaultsDirty = RDP_OPTION_KEYS.some(k => current.defaults[k] !== savedDefaults[k]);
  const dirty = current.mode !== settings.mode || !!portError || parseRdpPort(current.port) !== settings.port || defaultsDirty;
  const [busy, setBusy] = React.useState(false);

  const save = async () => {
    setBusy(true);
    try {
      // The annotation is written only when the defaults changed: one written by hand stays otherwise.
      const defaults = defaultsDirty ? rdpDefaultsText(current.defaults, parsedDefaults.rest) : undefined;
      await quiet(A.patchVm(vm, 'Change remote desktop settings', rdpPatch(current.mode, parseRdpPort(current.port), defaults)));
    } finally {
      setBusy(false);
    }
  };

  // Values written by hand that Hangar does not take.
  const rawMode = a[A_RDP];
  const badMode = rawMode !== undefined && rawMode.trim() !== '' && parseRdpMode(rawMode) === 'auto' && rawMode.trim().toLowerCase() !== 'auto';
  const badPort = rawPort !== undefined && rawPort.trim() !== '' && portFieldError(rawPort) !== undefined;

  return (
    <Box ref={ref} id={RDP_ANCHOR} sx={{ scrollMarginTop: 16 }}>
      <Panel
        title="Remote desktop (RDP)"
        icon="mdi:remote-desktop"
        actions={
          canPatch && dirty ? (
            <>
              <Button size="small" color="inherit" onClick={() => setEdit(null)} sx={{ textTransform: 'none' }}>
                Undo
              </Button>
              <Button size="small" variant="contained" disableElevation disabled={!!portError || busy} onClick={save} sx={{ textTransform: 'none' }}>
                Save
              </Button>
            </>
          ) : undefined
        }
      >
        <Row label="Remote desktop">
          <ToggleButtonGroup
            size="small"
            exclusive
            value={current.mode}
            onChange={(_, v: RdpMode | null) => v && change({ mode: v })}
            disabled={!canPatch}
            aria-label="Remote desktop"
            title={canPatch ? undefined : NOT_ALLOWED}
          >
            {MODES.map(m => (
              <ToggleButton key={m.value} value={m.value} sx={{ textTransform: 'none', py: 0.25, px: 1.5 }}>
                {m.label}
              </ToggleButton>
            ))}
          </ToggleButtonGroup>
          <Help>{meaning(current.mode, settings.windows)}</Help>
          {badMode && <Help tone="warn">{`The VM’s setting “${rawMode}” is not Automatic, On or Off: Hangar uses Automatic.`}</Help>}
        </Row>
        <Row label="Port">
          <TextField
            size="small"
            value={current.port}
            onChange={e => change({ port: e.target.value })}
            placeholder={String(RDP_DEFAULT_PORT)}
            disabled={!canPatch}
            error={!!portError}
            helperText={portError}
            inputProps={{ 'aria-label': 'RDP port', inputMode: 'numeric' }}
            sx={{ width: 140 }}
            title={canPatch ? undefined : NOT_ALLOWED}
          />
          {badPort && <Help tone="warn">{`The VM’s port “${rawPort}” is not a port: Hangar uses ${RDP_DEFAULT_PORT}.`}</Help>}
        </Row>
        <Typography sx={{ fontSize: 12.5, color: t.muted, mt: 1 }}>
          The remote desktop console (Console tab) reaches the VM through the cluster: Hangar checks whether the guest answers on this
          port and connects only there. The guest needs an RDP server: Remote Desktop in Windows (Pro, Enterprise, Education, Server), or
          gnome-remote-desktop or xrdp with TLS on Linux.
          {!canPatch && ' Your role does not allow changing them.'}
        </Typography>
        {settings.windows && (
          <>
            <WindowsTips />
            <RdpSetup vm={vm} vmi={vmi} />
          </>
        )}
        <Typography sx={{ fontSize: 13, fontWeight: 600, mt: 2, mb: 0.5 }}>Console defaults</Typography>
        <Typography sx={{ fontSize: 12.5, color: t.muted, mb: 0.5 }}>
          What the remote desktop console starts with for everyone. Each user can change them for themselves in the console’s settings.
        </Typography>
        {parsedDefaults.problem && (
          <Help tone="warn">{`The VM’s console defaults “${rawDefaults}” cannot be read: the console uses the built-in defaults.`}</Help>
        )}
        {parsedDefaults.ignored.length > 0 && (
          <Help tone="warn">{`In the VM’s console defaults, ${parsedDefaults.ignored.map(k => RDP_OPTIONS[k].label).join(', ')} ${
            parsedDefaults.ignored.length > 1 ? 'are' : 'is'
          } not on or off: ignored.`}</Help>
        )}
        {RDP_OPTION_KEYS.filter(k => RDP_OPTIONS[k].offered).map(k => (
          <Row
            key={k}
            label={RDP_OPTIONS[k].label}
            align="flex-start"
            action={
              <Switch
                checked={current.defaults[k]}
                onChange={e => setDefault(k, e.target.checked)}
                disabled={!canPatch}
                inputProps={{ 'aria-label': RDP_OPTIONS[k].label }}
                title={canPatch ? undefined : NOT_ALLOWED}
              />
            }
          >
            {current.defaults[k] ? 'On' : 'Off'}
            <Help>{RDP_OPTIONS[k].help}</Help>
          </Row>
        ))}
        {k8s && (
          <Box sx={{ mt: 1, display: 'flex', gap: 0.75, flexWrap: 'wrap' }}>
            <K8sName>
              {A_RDP}: {rawMode ?? '(auto)'}
            </K8sName>
            <K8sName>
              {A_RDP_PORT}: {rawPort ?? `(${RDP_DEFAULT_PORT})`}
            </K8sName>
            <K8sName>
              {A_RDP_DEFAULTS}: {rawDefaults ?? '(built-in)'}
            </K8sName>
          </Box>
        )}
      </Panel>
    </Box>
  );
}
