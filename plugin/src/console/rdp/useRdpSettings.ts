/*
 * The remote desktop console's settings for one VM: the effective values
 * (built-in, then the VM's rdp-defaults, then the user's choices kept in
 * this browser), and the user's changes. Another window of this browser
 * changing them for the same VM is followed.
 */

import React from 'react';
import {
  chooseRdpOption,
  effectiveRdpSettings,
  parseRdpDefaults,
  RdpConsoleSettings,
  RdpOption,
  RdpSettingSource,
} from '../../model/rdpOptions';
import { readUserChoices, writeUserChoices } from './settings';

export interface RdpSettings {
  /** What the console uses now. */
  values: RdpConsoleSettings;
  /** Where each value comes from. */
  from: Record<RdpOption, RdpSettingSource>;
  /** The VM's defaults (built-in, then the VM's annotation): what Reset goes back to. */
  vmValues: RdpConsoleSettings;
  /** The user has choices of their own for this VM. */
  customized: boolean;
  set(key: RdpOption, on: boolean): void;
  /** Forgets the user's choices for this VM: the VM's defaults apply (and follow its later changes). */
  reset(): void;
}

/**
 * `storageKey`: settingsKey(cluster, namespace, vm); `vmDefaults`: the VM's
 * hangar.magesgate.com/rdp-defaults annotation, as it is now.
 */
export function useRdpSettings(storageKey: string, vmDefaults: string | undefined): RdpSettings {
  const [user, setUser] = React.useState(() => ({ key: storageKey, choices: readUserChoices(storageKey) }));
  // Another VM in the same console: its own choices.
  if (user.key !== storageKey) setUser({ key: storageKey, choices: readUserChoices(storageKey) });
  const choices = user.choices;

  React.useEffect(() => {
    const changed = (e: StorageEvent) => {
      if (e.key === storageKey || e.key === null) setUser({ key: storageKey, choices: readUserChoices(storageKey) });
    };
    window.addEventListener('storage', changed);
    return () => window.removeEventListener('storage', changed);
  }, [storageKey]);

  return React.useMemo(() => {
    const vm = parseRdpDefaults(vmDefaults).values;
    const { values, from } = effectiveRdpSettings(vm, choices);
    const keep = (next: Partial<RdpConsoleSettings>) => {
      writeUserChoices(storageKey, next);
      setUser({ key: storageKey, choices: next });
    };
    return {
      values,
      from,
      vmValues: effectiveRdpSettings(vm, {}).values,
      customized: Object.keys(choices).length > 0,
      set: (k, on) => keep(chooseRdpOption(choices, k, on)),
      reset: () => keep({}),
    };
  }, [storageKey, vmDefaults, choices]);
}
