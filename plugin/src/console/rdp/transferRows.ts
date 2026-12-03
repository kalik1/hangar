/*
 * The rows of the remote desktop console's Files panel (FilesPanel.tsx):
 * one per transfer, whatever moves it. Each feature maps its own state to
 * rows and handles their actions: the file transfer (fileTransfer.ts),
 * and print jobs offered as PDFs.
 */

/** A button on a row; the panel calls back with its id. */
export interface RowAction {
  id: string;
  label: string;
  /** The row's main button (Save). */
  primary?: boolean;
}

export interface TransferRow {
  /** Unique in the panel, with the feature's prefix ("file-3", "print-1"). */
  id: string;
  /** The feature it belongs to, which handles its actions: the file transfer or the printer. */
  source: 'files' | 'printer';
  /** Which way it goes: the panel's two lists. */
  direction: 'to-vm' | 'from-vm';
  /** An Iconify icon ("mdi:file-outline"). */
  icon: string;
  title: string;
  /** One line: where it stands, or what went wrong. */
  detail: string;
  /** waiting (for the user or another transfer), active, done, problem (failed, cancelled, left out). */
  tone: 'waiting' | 'active' | 'done' | 'problem';
  /** A bar: 0 to 100; null while running without a known size; absent for none. */
  progress?: number | null;
  actions: RowAction[];
  /** More lines under it: what was left out and why. */
  notes?: string[];
}
