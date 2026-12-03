/*
 * Whether a VM offers each console kind (kinds.ts, `availability`), with
 * the kinds' checks run while a console of the VM is shown: the remote
 * desktop asks the guest bridge whether the VM answers RDP. And which
 * kinds the cluster serves at all (`served`): without the guest bridge the
 * remote desktop is left out.
 */

import React from 'react';
import type { Obj } from '../model/types';
import { AVAILABLE, CHECK_EVERY_MS, CONSOLE_KINDS, ConsoleKind, KindAvailability, kindAvailability } from './kinds';

/**
 * Each kind's availability for the VM, by kind id. A kind's check runs at
 * once, every CHECK_EVERY_MS, and again at once when its key changes; an
 * answer for an older key is not used.
 */
export function useConsoleAvailability(
  vm: Obj | null | undefined,
  vmi: Obj | null | undefined,
  kinds: readonly ConsoleKind[] = CONSOLE_KINDS
): Record<string, KindAvailability> {
  const keys = kinds.map(k => (vm && k.check ? k.check.key(vm, vmi ?? null) : null));
  const sig = JSON.stringify([kinds.map(k => k.id), keys]);
  const [answers, setAnswers] = React.useState<Record<string, { key: string; value: unknown }>>({});
  // The checks read the latest copy of the VM, without restarting on each watch event.
  const latest = React.useRef(vm);
  latest.current = vm;

  React.useEffect(() => {
    let alive = true;
    const run = () =>
      kinds.forEach((k, i) => {
        const key = keys[i];
        const current = latest.current;
        if (!k.check || key === null || !current) return;
        k.check.run(current).then(
          value => alive && setAnswers(a => ({ ...a, [k.id]: { key, value } })),
          () => undefined
        );
      });
    if (keys.every(k => k === null)) return;
    run();
    const id = window.setInterval(run, CHECK_EVERY_MS);
    return () => {
      alive = false;
      window.clearInterval(id);
    };
    // kinds and keys are read through sig.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);

  return React.useMemo(
    () =>
      Object.fromEntries(
        kinds.map((k, i) => {
          const a = answers[k.id];
          const check = a && a.key === keys[i] ? a.value : undefined;
          return [k.id, vm ? kindAvailability(k, vm, { vmi, check }) : AVAILABLE];
        })
      ),
    // kinds and keys are read through sig.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [vm, vmi, answers, sig]
  );
}

/**
 * The kinds the cluster serves (`served`), in their order: a kind whose
 * answer is false is left out; one still being asked, one the cluster
 * cannot tell about and one without `served` stay.
 */
export function useServedKinds(kinds: readonly ConsoleKind[] = CONSOLE_KINDS): readonly ConsoleKind[] {
  const sig = kinds.map(k => k.id).join('|');
  const [refused, setRefused] = React.useState<{ sig: string; ids: string[] }>({ sig, ids: [] });
  React.useEffect(() => {
    let alive = true;
    for (const k of kinds) {
      k.served?.().then(
        ok => alive && ok === false && setRefused(r => ({ sig, ids: [...(r.sig === sig ? r.ids : []), k.id] })),
        () => undefined
      );
    }
    return () => {
      alive = false;
    };
    // kinds is read through sig.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sig]);
  return React.useMemo(
    () => (refused.sig === sig && refused.ids.length ? kinds.filter(k => !refused.ids.includes(k.id)) : kinds),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [sig, refused]
  );
}

/**
 * The availability that decides whether a console is drawn: once a kind
 * has been available for `key` (the kind, the VM and its instance), it
 * stays so, and a later check that fails (a probe that times out once, RDP
 * switched off in another window) never takes a live session away. A new
 * key (another kind, a restart) is checked again.
 */
export function useShownAvailability(key: string, availability: KindAvailability): KindAvailability {
  const shown = React.useRef<string | null>(null);
  if (availability.state === 'available') {
    shown.current = key;
    return availability;
  }
  return shown.current === key ? AVAILABLE : availability;
}
