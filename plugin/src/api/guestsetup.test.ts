import { kpost, kreq } from './client';
import { changeGuestSetup, guestSetupPath, readGuestSetup } from './guestsetup';

// Each test gets its own cluster name: discovery and reviews are cached per cluster.
let cluster = 0;
vi.mock('./resources', () => ({ PATHS: {} }));
vi.mock('./client', () => ({ currentCluster: () => `c${cluster}`, kreq: vi.fn(), kpost: vi.fn() }));

const GROUP = '/apis/subresources.hangar.magesgate.com/v1alpha1';
const PATH = `${GROUP}/namespaces/vms/virtualmachineinstances/win/guestsetup`;
const fail = (status: number, message: string) => Object.assign(new Error(`Error - ${message}`), { status });
const setup = { actions: [] };

function serve(o: { subresources?: string[]; answer?: unknown; verbs?: string[] } = {}) {
  const subresources = o.subresources ?? ['guestinfo', 'guestfiles', 'guestsetup'];
  vi.mocked(kreq).mockImplementation(async (path: string) => {
    const v = path === GROUP ? { resources: subresources.map(s => ({ name: `virtualmachineinstances/${s}` })) } : o.answer ?? setup;
    if (v instanceof Error) throw v;
    return v as any;
  });
  vi.mocked(kpost).mockImplementation(async (_path: string, body: any) => ({
    status: { allowed: (o.verbs ?? ['get', 'update', 'delete']).includes(body.spec.resourceAttributes.verb) },
  }));
}
const calls = () => vi.mocked(kreq).mock.calls.filter(c => c[0] !== GROUP);

beforeEach(() => {
  cluster++;
  vi.mocked(kreq).mockReset();
  vi.mocked(kpost).mockReset();
});

describe('the guestsetup calls', () => {
  it('reads the state, with what the user may do', async () => {
    serve();
    expect(guestSetupPath('vms', 'win')).toBe(PATH);
    expect(await readGuestSetup('vms', 'win')).toEqual({ kind: 'ok', setup, canApply: true, canUndo: true });
    expect(calls()).toEqual([[PATH]]);
    expect(vi.mocked(kpost).mock.calls[0][1]).toMatchObject({
      spec: { resourceAttributes: { group: 'subresources.hangar.magesgate.com', resource: 'virtualmachineinstances', subresource: 'guestsetup', namespace: 'vms', name: 'win' } },
    });
  });

  it('asks the guest nothing without a bridge that serves it, or without the role', async () => {
    serve({ subresources: ['guestinfo', 'guestfiles'] });
    expect(await readGuestSetup('vms', 'win')).toEqual({ kind: 'absent' });
    cluster++;
    serve({ verbs: [] });
    expect(await readGuestSetup('vms', 'win')).toEqual({ kind: 'forbidden' });
    expect(calls()).toEqual([]);
  });

  it('a role that only reads', async () => {
    serve({ verbs: ['get'] });
    expect(await readGuestSetup('vms', 'win')).toEqual({ kind: 'ok', setup, canApply: false, canUndo: false });
  });

  it('a failed read says why', async () => {
    serve({ answer: fail(503, 'the guest agent is not connected') });
    expect(await readGuestSetup('vms', 'win')).toEqual({ kind: 'failed', message: expect.stringContaining('The guest agent is not connected') });
  });

  it('a change sends the action’s name, and nothing else', async () => {
    serve();
    expect(await changeGuestSetup('vms', 'win', 'remote-desktop', false)).toBe(setup);
    await changeGuestSetup('vms', 'win', 'frame-rate', true);
    expect(calls()).toEqual([
      [PATH, { method: 'PUT', query: { action: 'remote-desktop' } }],
      [PATH, { method: 'DELETE', query: { action: 'frame-rate' } }],
    ]);
  });

  it('a failed change rejects with the reason in words', async () => {
    serve({ answer: fail(504, 'the program did not end within 30s; it goes on in the guest') });
    await expect(changeGuestSetup('vms', 'win', 'remote-desktop', false)).rejects.toThrow('Windows did not answer in time');
  });
});
