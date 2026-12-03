import { describe, expect, it } from 'vitest';
import { sharedFolderUnavailable } from './useSharedFolder';

const ironrdp = { drives: () => undefined, driveRequestCallback: () => undefined, driveReply: () => undefined };
const chrome = { showDirectoryPicker: () => undefined, isSecureContext: true };

describe('where a folder can be shared', () => {
  it('in browsers with the File System Access API (Chrome, Edge), on https', () => {
    expect(sharedFolderUnavailable(chrome, ironrdp)).toBeNull();
  });

  it('nowhere else, saying why', () => {
    // Firefox, Safari.
    expect(sharedFolderUnavailable({ isSecureContext: true }, ironrdp)).toBe('Chrome and Edge only');
    // Chrome on plain http has no picker either.
    expect(sharedFolderUnavailable({ isSecureContext: false }, ironrdp)).toBe('Chrome and Edge only, with Hangar on https');
    // A remote desktop client built without drive redirection.
    expect(sharedFolderUnavailable(chrome, { driveReply: () => undefined })).toBe('Not in this build of the remote desktop client');
  });
});
