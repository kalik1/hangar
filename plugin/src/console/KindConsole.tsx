/*
 * The console of one kind: loads the kind's component the first time it
 * is shown (an empty console unit meanwhile) and draws it. A kind whose
 * component cannot load says so in the console instead of breaking the page.
 */

import React from 'react';
import { ConsoleKind, ConsoleKindRef, ConsoleProps, resolveKind } from './kinds';
import { ConsoleShell, ScreenNotice } from './parts';

export interface KindConsoleProps extends ConsoleProps {
  kind: ConsoleKindRef;
}

type Loaded = React.LazyExoticComponent<React.ComponentType<ConsoleProps>>;

/** One lazy component per kind, for the life of the page. */
const loaded = new WeakMap<ConsoleKind, Loaded>();

function componentOf(kind: ConsoleKind): Loaded {
  let c = loaded.get(kind);
  if (!c) {
    c = React.lazy<React.ComponentType<ConsoleProps>>(() =>
      kind.load().then(
        C => ({ default: C }),
        (err: unknown) => ({ default: (p: ConsoleProps) => <LoadFailed kind={kind} error={err} minHeight={p.minHeight} /> })
      )
    );
    loaded.set(kind, c);
  }
  return c;
}

function LoadFailed({ kind, error, minHeight }: { kind: ConsoleKind; error: unknown; minHeight?: number }) {
  const why = String((error as Error)?.message ?? error ?? '').trim();
  return (
    <ConsoleShell label={`${kind.label} console`} minHeight={minHeight}>
      <div style={{ position: 'relative', flex: 1 }}>
        <ScreenNotice
          message={{
            tone: 'fault',
            title: 'This console could not be loaded',
            detail: `${why ? `${why}. ` : ''}Reload the page to try again.`,
          }}
          actions={{}}
        />
      </div>
    </ConsoleShell>
  );
}

export function KindConsole({ kind: ref, ...props }: KindConsoleProps) {
  const kind = resolveKind(ref);
  const C = componentOf(kind);
  const fallback = (
    <ConsoleShell label={`${kind.label} console`} minHeight={props.minHeight}>
      {kind.loading ? (
        <div style={{ position: 'relative', flex: 1 }}>
          <ScreenNotice message={{ tone: 'busy', title: kind.loading }} actions={{}} />
        </div>
      ) : null}
    </ConsoleShell>
  );
  return (
    <React.Suspense fallback={fallback}>
      <C {...props} />
    </React.Suspense>
  );
}
