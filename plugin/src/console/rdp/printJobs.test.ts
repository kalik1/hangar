import { describe, expect, it } from 'vitest';
import { readBlob } from '../../api/localfs';
import { PRINT_START, PrintEvent, printNotice, printReducer, printRows, printSpooler, PrintState, printUnseen } from './printJobs';

const MiB = 1024 * 1024;
/** 3 December 2026, 10:15:42 in this computer's time zone. */
const AT = new Date(2026, 11, 3, 10, 15, 42).getTime();
const bytes = (text: string) => new TextEncoder().encode(text);
const pdf = (body = 'page') => bytes(`%PDF-1.7\n${body}\n%%EOF\n`);

/** A session's printer: IronRDP's callbacks in, the console's state and Files rows out. */
function session(o: { limit?: number; now?: () => number; vm?: string; start?: PrintState } = {}) {
  let state = o.start ?? PRINT_START;
  const events: PrintEvent[] = [];
  const spooler = printSpooler({
    vmName: o.vm ?? 'win11',
    state: () => state,
    dispatch: e => {
      events.push(e);
      state = printReducer(state, e);
    },
    now: o.now ?? (() => AT),
    limit: o.limit,
  });
  return { ...spooler, cb: spooler.callbacks, state: () => state, rows: () => printRows(state), events };
}

describe('print jobs from the VM', () => {
  it('a job arrives as a PDF to open or save, named after the VM and when it was printed', async () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, pdf().subarray(0, 6));
    s.cb.onJobData(1, pdf().subarray(6));
    s.cb.onJobComplete(1);

    expect(s.rows()).toEqual([
      {
        id: 'print-1',
        source: 'printer',
        direction: 'from-vm',
        icon: 'mdi:file-pdf-box',
        title: 'win11 print 2026-12-03 101542.pdf',
        detail: `Printed in the VM · ${pdf().length} B`,
        tone: 'done',
        actions: [
          { id: 'open', label: 'Open', primary: true },
          { id: 'save', label: 'Save' },
          { id: 'remove', label: 'Remove' },
        ],
      },
    ]);
    const job = s.state().jobs[0];
    expect(job.file?.type).toBe('application/pdf');
    expect(new TextDecoder().decode(await readBlob(job.file!))).toBe(new TextDecoder().decode(pdf()));
    expect(printUnseen(s.state())).toBe(true);
  });
});

describe('a job printing', () => {
  it('shows while the VM prints it, with what has arrived, at most every quarter second', () => {
    let now = AT;
    const s = session({ now: () => now });
    s.cb.onJobStart?.(1, 2);
    expect(s.rows()).toEqual([
      {
        id: 'print-1',
        source: 'printer',
        direction: 'from-vm',
        icon: 'mdi:printer-outline',
        title: 'win11 print 2026-12-03 101542.pdf',
        detail: 'Printing in the VM · 0 B',
        tone: 'active',
        progress: null,
        actions: [],
      },
    ]);
    s.cb.onJobData(1, new Uint8Array(1024));
    expect(s.rows()[0].detail).toBe('Printing in the VM · 1 KiB');
    now += 100;
    s.cb.onJobData(1, new Uint8Array(1024));
    expect(s.rows()[0].detail).toBe('Printing in the VM · 1 KiB');
    now += 250;
    s.cb.onJobData(1, new Uint8Array(1024));
    expect(s.rows()[0].detail).toBe('Printing in the VM · 3 KiB');
    expect(printUnseen(s.state())).toBe(false);
  });

  it('two jobs printed in the same second get their own names; the newest is listed first', () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobStart?.(2, 2);
    s.cb.onJobData(2, pdf('second'));
    s.cb.onJobData(1, pdf('first'));
    s.cb.onJobComplete(1);
    s.cb.onJobComplete(2);
    expect(s.rows().map(r => [r.id, r.title, r.tone])).toEqual([
      ['print-2', 'win11 print 2026-12-03 101542 (2).pdf', 'done'],
      ['print-1', 'win11 print 2026-12-03 101542.pdf', 'done'],
    ]);
  });
});

describe('a job over the limit', () => {
  const tooLarge = {
    id: 'print-1',
    source: 'printer',
    direction: 'from-vm',
    icon: 'mdi:printer-alert',
    title: 'win11 print 2026-12-03 101542.pdf',
    detail: 'Larger than 128 MiB, the limit per print job',
    tone: 'problem',
    actions: [{ id: 'remove', label: 'Remove' }],
  };

  it('IronRDP rejects it (128 MiB per job): the panel says it was too large', () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, pdf());
    s.cb.onJobError?.(1);
    expect(s.rows()).toEqual([tooLarge]);
    expect(s.state().jobs[0].file).toBeUndefined();
    expect(printUnseen(s.state())).toBe(true);
  });

  it('the console stops collecting past 128 MiB itself, and ignores the rest of the job', () => {
    const s = session();
    const half = new Uint8Array(64 * MiB);
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, half);
    s.cb.onJobData(1, half);
    expect(s.state().jobs[0].phase).toBe('printing');
    s.cb.onJobData(1, bytes('x'));
    s.cb.onJobData(1, bytes('y'));
    s.cb.onJobComplete(1);
    s.cb.onJobError?.(1);
    expect(s.rows()).toEqual([tooLarge]);
  });

  it('a job of exactly the limit arrives', () => {
    const s = session({ limit: pdf().length });
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, pdf());
    s.cb.onJobComplete(1);
    expect(s.state().jobs[0]).toMatchObject({ phase: 'done', bytes: pdf().length });
  });
});

describe('a job that does not arrive', () => {
  it('the session ends while the VM prints it: the panel says so, and nothing more comes of it', () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, pdf());
    s.end();
    s.cb.onJobData(1, pdf());
    s.cb.onJobComplete(1);
    s.cb.onJobStart?.(2, 2);
    expect(s.rows()).toEqual([
      {
        id: 'print-1',
        source: 'printer',
        direction: 'from-vm',
        icon: 'mdi:printer-alert',
        title: 'win11 print 2026-12-03 101542.pdf',
        detail: 'The session ended before the print job arrived',
        tone: 'problem',
        actions: [{ id: 'remove', label: 'Remove' }],
      },
    ]);
  });

  it('the jobs that arrived stay when the session ends', () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, pdf());
    s.cb.onJobComplete(1);
    s.end();
    expect(s.rows().map(r => r.tone)).toEqual(['done']);
  });

  it('an empty job (cancelled in the VM) says so', () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobComplete(1);
    expect(s.rows()[0]).toMatchObject({ detail: 'The VM sent an empty print job', tone: 'problem', actions: [{ id: 'remove', label: 'Remove' }] });
  });
});

describe('what the VM printed', () => {
  it('bytes that are not a PDF (another driver in the VM) can be saved, not opened, and are not called a PDF', async () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, bytes('%!PS-Adobe-3.0\nshowpage\n'));
    s.cb.onJobComplete(1);
    expect(s.rows()[0]).toEqual({
      id: 'print-1',
      source: 'printer',
      direction: 'from-vm',
      icon: 'mdi:file-outline',
      title: 'win11 print 2026-12-03 101542.prn',
      detail: "Not a PDF: the VM's printer driver made another format · 24 B",
      tone: 'done',
      actions: [
        { id: 'save', label: 'Save', primary: true },
        { id: 'remove', label: 'Remove' },
      ],
    });
    expect(s.state().jobs[0].file?.type).toBe('application/octet-stream');
  });

  it('a PDF is known by its first bytes, wherever the chunks split them', () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, bytes('%P'));
    s.cb.onJobData(1, bytes('DF-1.7 ...'));
    s.cb.onJobComplete(1);
    expect(s.rows()[0].title).toBe('win11 print 2026-12-03 101542.pdf');
    expect(s.state().jobs[0].file?.type).toBe('application/pdf');
  });
});

describe('the jobs in the panel', () => {
  /** Two jobs printed and one printing. */
  function three() {
    const s = session();
    for (const id of [1, 2, 3]) s.cb.onJobStart?.(id, 2);
    s.cb.onJobData(1, pdf());
    s.cb.onJobComplete(1);
    s.cb.onJobError?.(2);
    return s;
  }
  const fold = (s: PrintState, ...events: PrintEvent[]) => events.reduce(printReducer, s);

  it('a saved job says where it went', () => {
    const s = three();
    expect(printRows(fold(s.state(), { type: 'saved', id: 1, where: 'file' })).find(r => r.id === 'print-1')?.detail).toBe(`Saved · ${pdf().length} B`);
    expect(printRows(fold(s.state(), { type: 'saved', id: 1, where: 'downloads' })).find(r => r.id === 'print-1')?.detail).toBe(
      `Saved in the browser's downloads · ${pdf().length} B`
    );
  });

  it('Remove takes a job away; Clear finished takes the finished ones, not the one printing', () => {
    const s = three();
    expect(printRows(fold(s.state(), { type: 'remove', id: 1 })).map(r => r.id)).toEqual(['print-3', 'print-2']);
    expect(printRows(fold(s.state(), { type: 'clear' })).map(r => r.id)).toEqual(['print-3']);
  });

  it('a finished or failed job is new until the user looks at the panel', () => {
    const s = three();
    expect(printUnseen(s.state())).toBe(true);
    expect(printUnseen(fold(s.state(), { type: 'seen' }))).toBe(false);
  });

  it('remembers whether the VM took the printer, for the session', () => {
    const s = session();
    expect(s.state().refused).toBe(false);
    s.cb.onPrinterAnnounced?.(2, false, 0xc0000001);
    expect(s.state().refused).toBe(true);
    s.cb.onPrinterAnnounced?.(2, true, 0);
    expect(s.state().refused).toBe(false);
    s.cb.onPrinterAnnounced?.(2, false, 0xc0000001);
    s.end();
    expect(s.state().refused).toBe(false);
  });
});

describe("the notice on the console's screen", () => {
  const print = (s: ReturnType<typeof session>, fileId: number, body = pdf()) => {
    s.cb.onJobStart?.(fileId, 2);
    s.cb.onJobData(fileId, body);
    s.cb.onJobComplete(fileId);
  };

  it('a job that arrived is offered to open or save', () => {
    const s = session();
    expect(printNotice(s.state())).toBeNull();
    print(s, 1);
    expect(printNotice(s.state())).toMatchObject({
      row: {
        id: 'print-1',
        title: 'win11 print 2026-12-03 101542.pdf',
        detail: `Printed in the VM · ${pdf().length} B`,
        actions: [
          { id: 'open', label: 'Open', primary: true },
          { id: 'save', label: 'Save' },
        ],
      },
      more: 0,
    });
  });

  it('a job on its way shows while the VM prints it, also one closed before it arrives', () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, pdf());
    expect(printNotice(s.state())).toMatchObject({ row: { tone: 'active', title: 'win11 print 2026-12-03 101542.pdf', actions: [] } });
    const closed = session({ start: printReducer(s.state(), { type: 'seen' }) });
    expect(printNotice(closed.state())).toBeNull();
    const arrived = printReducer(closed.state(), { type: 'printed', id: 1, file: new Blob([pdf()]), format: 'pdf' });
    expect(printNotice(arrived)?.row.tone).toBe('done');
  });

  it('several jobs: the newest that arrived, and how many more wait in Files', () => {
    const s = session();
    print(s, 1);
    print(s, 2);
    s.cb.onJobStart?.(3, 2);
    expect(printNotice(s.state())).toMatchObject({ row: { id: 'print-2', tone: 'done' }, more: 2 });
  });

  it('a job that did not arrive says why', () => {
    const s = session();
    s.cb.onJobStart?.(1, 2);
    s.cb.onJobData(1, pdf());
    s.end();
    expect(printNotice(s.state())?.row).toMatchObject({ tone: 'problem', detail: 'The session ended before the print job arrived', actions: [] });
  });

  it('a job opened or saved makes room for the one before it; closing it, or looking at Files, for none', () => {
    const s = session();
    for (const id of [1, 2, 3]) print(s, id);
    const opened = printReducer(s.state(), { type: 'opened', id: 3 });
    expect(printNotice(opened)).toMatchObject({ row: { id: 'print-2' }, more: 1 });
    const saved = printReducer(opened, { type: 'saved', id: 2, where: 'file' });
    expect(printNotice(saved)).toMatchObject({ row: { id: 'print-1' }, more: 0 });
    expect(printNotice(printReducer(s.state(), { type: 'seen' }))).toBeNull();
  });

  it('a job the browser did not open, or could not save, stays with the reason', () => {
    const s = session();
    print(s, 1);
    const blocked = printReducer(s.state(), { type: 'trouble', id: 1, trouble: 'no-tab' });
    expect(printNotice(blocked)?.row).toMatchObject({ tone: 'problem', detail: 'The browser did not open a tab: use Save' });
    expect(printNotice(blocked)?.row.actions.map(a => a.id)).toEqual(['open', 'save']);
    const unsaved = printReducer(blocked, { type: 'trouble', id: 1, trouble: 'not-saved' });
    expect(printNotice(unsaved)?.row.detail).toBe('Not saved: the browser could not write the file');
    const saved = printReducer(unsaved, { type: 'saved', id: 1, where: 'file' });
    expect(printNotice(saved)).toBeNull();
    expect(printRows(saved)[0]).toMatchObject({ tone: 'done', detail: `Saved · ${pdf().length} B` });
  });
});
