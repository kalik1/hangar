import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import React from 'react';
import { describe, expect, it, vi } from 'vitest';
import { ClipboardTray, vncTrayStatus } from './ClipboardTray';
import { clipboardStatus } from './rdp/clipboard';
import { pastedPicture } from './rdp/hostClipboard';

const PNG = Uint8Array.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 3]);

function anchor() {
  const el = document.createElement('button');
  document.body.appendChild(el);
  return el;
}

const tray = (props: Partial<React.ComponentProps<typeof ClipboardTray>> = {}) => (
  <ClipboardTray
    anchorEl={anchor()}
    onClose={() => undefined}
    status={clipboardStatus('open', { secure: true, richWrite: true, read: 'granted' })}
    vmText={null}
    vmTextAt={null}
    canType
    onSend={() => undefined}
    {...props}
  />
);

describe("the remote desktop's Clipboard panel", () => {
  it('says what works when the browser does not let Hangar see the clipboard', () => {
    render(tray({ status: clipboardStatus('open', { secure: true, richWrite: true, read: 'denied' }) }));
    const panel = screen.getByRole('presentation');
    expect(panel.textContent).toContain('Clipboard shared with the VM');
    expect(panel.textContent).toContain("Ctrl+V in the console pastes this computer's clipboard in the VM");
    expect(panel.textContent).toContain('The browser does not let Hangar see your clipboard (site settings, Clipboard)');
    expect(panel.textContent).toContain("not the VM's own Paste menu");
    // The remote desktop has no typing fallback: its clipboard needs no agent.
    expect(screen.queryByRole('button', { name: 'Type it' })).toBeNull();
  });

  it('shows a picture the VM copied, to copy or save', async () => {
    const onCopy = vi.fn(() => Promise.resolve(false));
    render(
      tray({
        vmPicture: { url: 'blob:picture', label: 'Picture, 1920×1080', fileName: 'win11-clipboard.png' },
        vmTextAt: Date.now(),
        onCopy,
      })
    );
    expect((screen.getByRole('img', { name: 'Picture copied in the VM' }) as HTMLImageElement).src).toBe('blob:picture');
    expect(screen.getByText('Picture, 1920×1080')).toBeTruthy();
    const save = screen.getByRole('link', { name: 'Save picture' });
    expect(save.getAttribute('href')).toBe('blob:picture');
    expect(save.getAttribute('download')).toBe('win11-clipboard.png');
    fireEvent.click(screen.getByRole('button', { name: 'Copy to this computer' }));
    await waitFor(() => expect(screen.getByText('The browser refused: Save picture keeps it')).toBeTruthy());
    expect(onCopy).toHaveBeenCalled();
  });

  it("puts text and a picture pasted into the field on the VM's clipboard", async () => {
    const onSend = vi.fn();
    render(tray({ onSend, pictureFromPaste: pastedPicture }));
    const field = screen.getByLabelText('Text for the VM clipboard');
    const shot = new File([PNG], 'image.png', { type: 'image/png' });
    await act(async () => {
      fireEvent.paste(field, { clipboardData: { files: [shot], getData: () => '' } });
      await new Promise(r => setTimeout(r, 20));
    });
    expect(screen.getByText(/^Picture/)).toBeTruthy();
    fireEvent.change(field, { target: { value: 'caption' } });
    fireEvent.click(screen.getByRole('button', { name: "Put on the VM's clipboard" }));
    expect(onSend).toHaveBeenCalledWith('caption', PNG);
  });
});

describe("the graphical console's Clipboard panel", () => {
  it('offers typing for VMs that do not share their clipboard', () => {
    const onType = vi.fn();
    render(tray({ status: vncTrayStatus('none'), onType }));
    expect(screen.getByRole('presentation').textContent).toContain('Clipboard not shared');
    expect(screen.queryByRole('button', { name: "Put on the VM's clipboard" })).toBeNull();
    fireEvent.change(screen.getByLabelText('Text to type into the VM'), { target: { value: 'hello' } });
    fireEvent.click(screen.getByRole('button', { name: 'Type it' }));
    expect(onType).toHaveBeenCalledWith('hello');
  });
});
