/*
 * The remote desktop's printer in the console: each session with the
 * Printer setting on gets a spooler (printJobs.ts) for the jobs IronRDP
 * streams from the VM's "Hangar (browser)" printer; finished jobs are rows
 * of the Files panel, to open in a new tab (PDFs only) or save on this
 * computer.
 */

import React from 'react';
import { handleSink, pickSaveFile, readBlob, saveBlob, savePickerSupported } from '../../api/localfs';
import { PRINTER_EXTENSIONS } from './client';
import { PRINT_START, PrintEvent, printFileName, PrintJob, PrintJobStreamCallbacks, printReducer, printRows, printSpooler, PrintState, Spooler } from './printJobs';
import type { TransferRow } from './transferRows';

/** How long a note stays in the status readout. */
const NOTE_MS = 5000;

/** The Files panel's rows of print jobs ("print-3"). */
export const isPrintRow = (rowId: string) => rowId.startsWith('print-');

/** Why this build of IronRDP's client cannot have the printer, or null when it can. */
export function printerUnavailable(backend: Record<string, unknown>): string | null {
  return PRINTER_EXTENSIONS.every(name => typeof backend[name] === 'function') ? null : 'Not in this build of the remote desktop client';
}

export interface RdpPrinter {
  state: PrintState;
  /** The Files panel's rows. */
  rows: TransferRow[];
  /** For the status readout: a job arrived, or did not. */
  note: string | null;
  /** A connection opens with the printer on: IronRDP's callbacks for its jobs. */
  session(): PrintJobStreamCallbacks;
  /** The connection ended: the jobs still printing are lost. */
  ended(): void;
  /** A row's button. */
  action(rowId: string, actionId: string): void;
  seen(): void;
  /** Takes the finished jobs away. */
  clear(): void;
}

export function useRdpPrinter({ vmName }: { vmName: string }): RdpPrinter {
  const [state, setState] = React.useState<PrintState>(PRINT_START);
  const stateRef = React.useRef(state);

  const [note, setNote] = React.useState<string | null>(null);
  const noteTimer = React.useRef(0);
  const flash = React.useCallback((text: string) => {
    window.clearTimeout(noteTimer.current);
    setNote(text);
    noteTimer.current = window.setTimeout(() => setNote(null), NOTE_MS);
  }, []);
  React.useEffect(() => () => window.clearTimeout(noteTimer.current), []);

  const dispatch = React.useCallback(
    (e: PrintEvent) => {
      stateRef.current = printReducer(stateRef.current, e);
      setState(stateRef.current);
      if (e.type === 'printed') flash(e.format === 'pdf' ? 'Printed: open Files for the PDF' : 'Printed: open Files to save it');
      else if (e.type === 'failed') flash('A print job did not arrive: see Files');
    },
    [flash]
  );

  const vmRef = React.useRef(vmName);
  vmRef.current = vmName;
  const spooler = React.useRef<Spooler | null>(null);

  /** Each opened PDF's address, kept while its row is there (the tab can reload it). */
  const urls = React.useRef(new Map<number, string>());
  React.useEffect(() => {
    for (const [id, url] of urls.current) {
      if (state.jobs.some(j => j.id === id)) continue;
      URL.revokeObjectURL(url);
      urls.current.delete(id);
    }
  }, [state.jobs]);
  React.useEffect(
    () => () => {
      urls.current.forEach(url => URL.revokeObjectURL(url));
      urls.current.clear();
    },
    []
  );

  /** Within the click: the browser opens a tab only for one. */
  const open = (j: PrintJob) => {
    if (!j.file || j.format !== 'pdf') return;
    let url = urls.current.get(j.id);
    if (!url) {
      url = URL.createObjectURL(j.file);
      urls.current.set(j.id, url);
    }
    const tab = window.open(url, '_blank');
    if (tab) tab.opener = null;
    else flash('The browser did not open a tab: use Save');
  };

  /** Into a file the user picks where the browser lets Hangar write (Chrome, Edge), else the browser's downloads. */
  const save = async (j: PrintJob) => {
    if (!j.file) return;
    const name = printFileName(j);
    if (savePickerSupported() && window.isSecureContext) {
      const handle = await pickSaveFile(name);
      if (!handle) return;
      try {
        const sink = await handleSink(handle);
        await sink.write(new Uint8Array(await readBlob(j.file)));
        await sink.close();
        dispatch({ type: 'saved', id: j.id, where: 'file' });
      } catch {
        flash(`${name} was not saved`);
      }
      return;
    }
    saveBlob(j.file, name);
    dispatch({ type: 'saved', id: j.id, where: 'downloads' });
  };

  const rows = React.useMemo(() => printRows(state), [state]);

  return {
    state,
    rows,
    note,
    session() {
      spooler.current?.end();
      spooler.current = printSpooler({ vmName: vmRef.current, state: () => stateRef.current, dispatch, now: Date.now });
      return spooler.current.callbacks;
    },
    ended() {
      spooler.current?.end();
      spooler.current = null;
    },
    action(rowId, actionId) {
      const j = stateRef.current.jobs.find(x => `print-${x.id}` === rowId);
      if (!j) return;
      if (actionId === 'open') open(j);
      else if (actionId === 'save') void save(j);
      else if (actionId === 'remove') dispatch({ type: 'remove', id: j.id });
    },
    seen: () => dispatch({ type: 'seen' }),
    clear: () => dispatch({ type: 'clear' }),
  };
}
