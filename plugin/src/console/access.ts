/*
 * Which console kinds the user's role allows on the VMs of a namespace,
 * one SelfSubjectAccessReview per kind (cached by api/permissions).
 */

import React from 'react';
import { can } from '../api/permissions';
import { CONSOLE_KINDS, ConsoleKind } from './kinds';

/** Kind id -> allowed. Every kind counts as allowed until its answer comes, so controls do not flicker. */
export type ConsoleAccess = Record<string, boolean>;

export function useConsoleAccess(namespace: string | undefined, kinds: readonly ConsoleKind[] = CONSOLE_KINDS): ConsoleAccess {
  // A list built on each render must not restart the checks.
  const sig = JSON.stringify(kinds.map(k => [k.id, k.access]));
  const [answers, setAnswers] = React.useState<{ key: string; allowed: ConsoleAccess }>({ key: '', allowed: {} });
  const key = `${namespace ?? ''}|${sig}`;
  React.useEffect(() => {
    let alive = true;
    for (const k of kinds) {
      const { verb = 'get', ...rest } = k.access;
      can({ verb, ...rest, namespace }).then(ok => {
        if (alive) setAnswers(a => ({ key, allowed: { ...(a.key === key ? a.allowed : {}), [k.id]: ok } }));
      });
    }
    return () => {
      alive = false;
    };
    // kinds is read through sig.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  return React.useMemo(
    () => ({ ...Object.fromEntries(kinds.map(k => [k.id, true])), ...(answers.key === key ? answers.allowed : {}) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [key, answers]
  );
}
