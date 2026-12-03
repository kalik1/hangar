/*
 * The remote desktop's printer: one printer, "Hangar (browser)", announced
 * to the VM with the "Microsoft Print to PDF" driver (client.ts). The VM
 * renders each print job to a PDF and IronRDP streams its bytes to the
 * page (its printJobStreamCallbacks); the spooler here collects them, and
 * the console offers each finished job in the Files panel to open or save
 * (useRdpPrinter.ts).
 */

import { formatBytes } from '../../model/units';
import { freeName } from './fileTransfer';
import type { TransferRow } from './transferRows';

/** The printer's name in the VM (Windows adds "(redirected N)"). */
export const PRINTER_NAME = 'Hangar (browser)';

/** The VM's driver for it: Windows turns each job into a PDF. */
export const PRINTER_DRIVER = 'Microsoft Print to PDF';

/** The largest print job the console takes (IronRDP's limit too). */
export const PRINT_JOB_LIMIT = 128 * 1024 * 1024;

/** IronRDP's callbacks for the printer's jobs (iron-remote-desktop-rdp's PrintJobStreamCallbacks). */
export interface PrintJobStreamCallbacks {
  /** A job starts on printer deviceId; fileId names it until it completes. */
  onJobStart?: (fileId: number, deviceId: number) => void;
  onJobData: (fileId: number, chunk: Uint8Array) => void;
  onJobComplete: (fileId: number) => void;
  onJobError?: (fileId: number) => void;
  /** The VM's answer to the printer's announcement. */
  onPrinterAnnounced?: (deviceId: number, accepted: boolean, resultCode: number) => void;
}

/** What a finished job is: a PDF, or what another driver of the VM made. */
export type PrintFormat = 'pdf' | 'other';

const PDF_MAGIC = '%PDF-';

/** A PDF starts with "%PDF-" (ISO 32000); the parts are the job's first chunks. */
function formatOf(parts: Uint8Array[]): PrintFormat {
  let head = '';
  for (const p of parts) {
    for (let i = 0; i < p.byteLength && head.length < PDF_MAGIC.length; i++) head += String.fromCharCode(p[i]);
    if (head.length >= PDF_MAGIC.length) break;
  }
  return head === PDF_MAGIC ? 'pdf' : 'other';
}

const FILE_TYPE: Record<PrintFormat, { ext: string; type: string }> = {
  pdf: { ext: 'pdf', type: 'application/pdf' },
  // Only what Hangar knows is a PDF opens in the browser.
  other: { ext: 'prn', type: 'application/octet-stream' },
};

/** The job's file name: "<vm> print <date> <time>.pdf". */
export const printFileName = (j: PrintJob) => `${j.name}.${FILE_TYPE[j.format ?? 'pdf'].ext}`;

/** Why a job did not arrive. */
export type PrintProblem = 'too-large' | 'ended' | 'empty';

export interface PrintJob {
  id: number;
  /** The file's name without its extension: "<vm> print <date> <time>". */
  name: string;
  phase: 'printing' | 'done' | 'failed';
  bytes: number;
  /** The finished job. */
  file?: Blob;
  format?: PrintFormat;
  problem?: PrintProblem;
  /** Where the user saved it last. */
  saved?: SavedTo;
  trouble?: PrintTrouble;
  /** The user has not acted on it yet, nor looked at the Files panel: the notice on the screen tells of it. */
  unseen: boolean;
}

/** What went wrong with a job the user opened (a blocked pop-up) or saved. */
export type PrintTrouble = 'no-tab' | 'not-saved';

/** A file the user picked (Chrome, Edge), or the browser's downloads. */
export type SavedTo = 'file' | 'downloads';

export interface PrintState {
  /** Newest first. */
  jobs: PrintJob[];
  nextId: number;
  /** The VM did not take the printer in this session. */
  refused: boolean;
}

export const PRINT_START: PrintState = { jobs: [], nextId: 1, refused: false };

export type PrintEvent =
  | { type: 'started'; at: number; vm: string }
  | { type: 'progress'; id: number; bytes: number }
  | { type: 'printed'; id: number; file: Blob; format: PrintFormat }
  | { type: 'failed'; id: number; problem: PrintProblem }
  /** The session ended: the jobs still printing will not arrive. */
  | { type: 'ended' }
  /** The VM answered the printer's announcement. */
  | { type: 'announced'; accepted: boolean }
  | { type: 'opened'; id: number }
  | { type: 'saved'; id: number; where: SavedTo }
  | { type: 'trouble'; id: number; trouble: PrintTrouble }
  | { type: 'remove'; id: number }
  /** Takes the finished and failed jobs away. */
  | { type: 'clear' }
  | { type: 'seen' };

/** The panel shows what has arrived of a job this often at most. */
export const PROGRESS_MS = 250;

const pad = (n: number) => String(n).padStart(2, '0');

/** "<vm> print 2026-12-03 101542": when it was printed, in this computer's time (as Windows names screenshots). */
function jobName(vm: string, at: number): string {
  const d = new Date(at);
  const date = `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
  return `${vm} print ${date} ${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

const patch = (s: PrintState, id: number, f: (j: PrintJob) => PrintJob): PrintJob[] => s.jobs.map(j => (j.id === id ? f(j) : j));

export function printReducer(s: PrintState, e: PrintEvent): PrintState {
  switch (e.type) {
    case 'started': {
      // Unique as a file name: "<name> (2).pdf".
      const name = freeName(`${jobName(e.vm, e.at)}.pdf`, new Set(s.jobs.map(j => `${j.name}.pdf`))).slice(0, -4);
      return { ...s, jobs: [{ id: s.nextId, name, phase: 'printing', bytes: 0, unseen: true }, ...s.jobs], nextId: s.nextId + 1 };
    }
    case 'progress':
      return { ...s, jobs: patch(s, e.id, j => (j.phase === 'printing' ? { ...j, bytes: e.bytes } : j)) };
    case 'printed':
      return { ...s, jobs: patch(s, e.id, j => ({ ...j, phase: 'done', bytes: e.file.size, file: e.file, format: e.format, unseen: true })) };
    case 'failed':
      return { ...s, jobs: patch(s, e.id, j => ({ ...j, phase: 'failed', problem: e.problem, unseen: true })) };
    case 'ended': {
      const lost = s.jobs.some(j => j.phase === 'printing');
      if (!lost && !s.refused) return s;
      const jobs = lost
        ? s.jobs.map(j => (j.phase === 'printing' ? { ...j, phase: 'failed' as const, problem: 'ended' as const, unseen: true } : j))
        : s.jobs;
      return { ...s, jobs, refused: false };
    }
    case 'announced':
      return s.refused === !e.accepted ? s : { ...s, refused: !e.accepted };
    case 'saved':
      return { ...s, jobs: patch(s, e.id, j => ({ ...j, saved: e.where, trouble: undefined, unseen: false })) };
    case 'opened':
      return { ...s, jobs: patch(s, e.id, j => ({ ...j, trouble: undefined, unseen: false })) };
    case 'trouble':
      return { ...s, jobs: patch(s, e.id, j => ({ ...j, trouble: e.trouble })) };
    case 'remove':
      return { ...s, jobs: s.jobs.filter(j => j.id !== e.id) };
    case 'clear':
      return { ...s, jobs: s.jobs.filter(j => j.phase === 'printing') };
    case 'seen':
      return s.jobs.some(j => j.unseen) ? { ...s, jobs: s.jobs.map(j => ({ ...j, unseen: false })) } : s;
  }
}

/** A job finished, or failed, since the user last acted on it or looked at the Files panel. */
export const printUnseen = (s: PrintState) => s.jobs.some(j => j.unseen && j.phase !== 'printing');

/** The notice on the console's screen about the jobs the user has not acted on. */
export interface PrintNotice {
  /** The newest that arrived (or failed), else the newest on its way: its row of the Files panel, without Remove. */
  row: TransferRow;
  /** How many others wait in the Files panel. */
  more: number;
}

export function printNotice(s: PrintState): PrintNotice | null {
  const jobs = s.jobs.filter(j => j.unseen);
  if (!jobs.length) return null;
  const row = printRow(jobs.find(j => j.phase !== 'printing') ?? jobs[0]);
  return { row: { ...row, actions: row.actions.filter(a => a.id !== remove.id) }, more: jobs.length - 1 };
}

/** The Files panel's rows of the print jobs, newest first. */
export function printRows(s: PrintState): TransferRow[] {
  return s.jobs.map(printRow);
}

const PROBLEM_TEXT: Record<PrintProblem, string> = {
  'too-large': 'Larger than 128 MiB, the limit per print job',
  ended: 'The session ended before the print job arrived',
  empty: 'The VM sent an empty print job',
};

const remove = { id: 'remove', label: 'Remove' };

const SAVED_TEXT: Record<SavedTo, string> = { file: 'Saved', downloads: "Saved in the browser's downloads" };

const TROUBLE_TEXT: Record<PrintTrouble, string> = {
  'no-tab': 'The browser did not open a tab: use Save',
  'not-saved': 'Not saved: the browser could not write the file',
};

function printRow(j: PrintJob): TransferRow {
  const base = { id: `print-${j.id}`, source: 'printer' as const, direction: 'from-vm' as const, title: printFileName(j) };
  if (j.phase === 'failed') {
    return { ...base, icon: 'mdi:printer-alert', detail: PROBLEM_TEXT[j.problem ?? 'too-large'], tone: 'problem', actions: [remove] };
  }
  if (j.phase === 'printing') {
    // Windows does not say how large the job will be.
    return { ...base, icon: 'mdi:printer-outline', detail: `Printing in the VM · ${formatBytes(j.bytes)}`, tone: 'active', progress: null, actions: [] };
  }
  const detail = (arrived: string) => (j.trouble ? TROUBLE_TEXT[j.trouble] : `${j.saved ? SAVED_TEXT[j.saved] : arrived} · ${formatBytes(j.bytes)}`);
  const tone = j.trouble ? ('problem' as const) : ('done' as const);
  if (j.format === 'other') {
    return {
      ...base,
      icon: 'mdi:file-outline',
      detail: detail("Not a PDF: the VM's printer driver made another format"),
      tone,
      actions: [{ id: 'save', label: 'Save', primary: true }, remove],
    };
  }
  return {
    ...base,
    icon: 'mdi:file-pdf-box',
    detail: detail('Printed in the VM'),
    tone,
    actions: [{ id: 'open', label: 'Open', primary: true }, { id: 'save', label: 'Save' }, remove],
  };
}

export interface Spooler {
  /** For IronRDP (printJobStreamCallbacks). */
  callbacks: PrintJobStreamCallbacks;
  /** The session ended: the jobs still printing are lost, and later calls ignored. */
  end(): void;
}

/**
 * One session's print jobs: IronRDP's callbacks collect each job's bytes
 * and tell the console (dispatch, which applies each event at once: state
 * reads it back) when it starts, progresses and finishes.
 */
export function printSpooler(o: {
  vmName: string;
  state: () => PrintState;
  dispatch: (e: PrintEvent) => void;
  now: () => number;
  limit?: number;
}): Spooler {
  const limit = o.limit ?? PRINT_JOB_LIMIT;
  /** The jobs printing, by IronRDP's file id; a job over the limit stays, without its bytes, until IronRDP ends it. */
  const open = new Map<number, { id: number; parts: Uint8Array[]; bytes: number; over: boolean; shown: number }>();
  const tooLarge = (job: { id: number; parts: Uint8Array[]; over: boolean }) => {
    job.parts = [];
    job.over = true;
    o.dispatch({ type: 'failed', id: job.id, problem: 'too-large' });
  };
  let ended = false;
  const job = (fileId: number) => (ended ? undefined : open.get(fileId));
  return {
    end() {
      if (ended) return;
      ended = true;
      open.clear();
      o.dispatch({ type: 'ended' });
    },
    callbacks: {
      onJobStart(fileId) {
        if (ended) return;
        open.set(fileId, { id: o.state().nextId, parts: [], bytes: 0, over: false, shown: -Infinity });
        o.dispatch({ type: 'started', at: o.now(), vm: o.vmName });
      },
      onJobData(fileId, chunk) {
        const j = job(fileId);
        if (!j || j.over) return;
        // A fresh copy from IronRDP (js_sys::Uint8Array::from), kept as it is.
        j.bytes += chunk.byteLength;
        if (j.bytes > limit) {
          tooLarge(j);
          return;
        }
        j.parts.push(chunk);
        const now = o.now();
        if (now - j.shown < PROGRESS_MS) return;
        j.shown = now;
        o.dispatch({ type: 'progress', id: j.id, bytes: j.bytes });
      },
      onJobComplete(fileId) {
        const j = job(fileId);
        open.delete(fileId);
        if (!j || j.over) return;
        if (!j.bytes) o.dispatch({ type: 'failed', id: j.id, problem: 'empty' });
        else {
          const format = formatOf(j.parts);
          o.dispatch({ type: 'printed', id: j.id, file: new Blob(j.parts as BlobPart[], { type: FILE_TYPE[format].type }), format });
        }
      },
      onPrinterAnnounced(_deviceId, accepted) {
        if (!ended) o.dispatch({ type: 'announced', accepted });
      },
      // IronRDP drops a job only for its size: over 128 MiB, a single write
      // over 16 MiB, or more than 128 MiB of print data waiting in the page.
      onJobError(fileId) {
        const j = job(fileId);
        open.delete(fileId);
        if (j && !j.over) tooLarge(j);
      },
    },
  };
}
