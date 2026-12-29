import { describe, expect, it } from 'vitest';
import { advertisedFromNode, copyRoom, datastoreFit, datastoreHosts, hostPools, poolLevel, worstLevel } from './hostPools';
import { placement } from './placement';

const node = (name: string, annotations: Record<string, string> = {}) => ({ metadata: { name, annotations, labels: { 'kubernetes.io/hostname': name, 'topology.topolvm.io/node': name } } }) as any;
const GiB = 2 ** 30;

const pv = (name: string, host: string) =>
  ({
    metadata: { name },
    spec: {
      nodeAffinity: { required: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'topology.topolvm.io/node', operator: 'In', values: [host] }] }] } },
    },
  }) as any;

const row = (name: string, pvName: string, size: number, vm?: string): any => ({
  key: `demo/${name}`,
  namespace: 'demo',
  name,
  kind: vm ? 'vm' : 'unattached',
  pvc: { metadata: { name, namespace: 'demo' }, spec: { volumeName: pvName, accessModes: ['ReadWriteOnce'], storageClassName: 'topolvm' } },
  uses: vm ? [{ vm: { metadata: { name: vm, namespace: 'demo' } }, slot: 'rootdisk', device: 'disk' }] : [],
  sizeBytes: size,
  datastore: 'topolvm',
  state: { label: 'Ready', tone: 'on', ready: true },
  media: 'disk',
});

describe('poolLevel', () => {
  it('rates data and metadata', () => {
    expect(poolLevel(10, 10).level).toBe('ok');
    expect(poolLevel(82, 10).level).toBe('warn');
    expect(poolLevel(95, 10).level).toBe('fault');
    expect(poolLevel(10, 72)).toEqual({ level: 'warn', reason: 'metadata 72% full' });
    expect(poolLevel(10, 90).reason).toMatch(/read-only/);
  });
});

describe('advertisedFromNode', () => {
  it('reads the class annotation, else the default one', () => {
    const n = node('a', { 'capacity.topolvm.io/00default': '100', 'capacity.topolvm.io/ssd': '50' });
    expect(advertisedFromNode(n, 'ssd')).toBe(50);
    expect(advertisedFromNode(n, undefined)).toBe(100);
    expect(advertisedFromNode(node('b'), undefined)).toBeUndefined();
  });
});

describe('hostPools', () => {
  const nodes = [node('a', { 'capacity.topolvm.io/00default': String(500 * GiB) }), node('b', { 'capacity.topolvm.io/00default': String(300 * GiB) }), node('c')];
  const pvIdx = new Map([
    ['pv1', pv('pv1', 'a')],
    ['pv2', pv('pv2', 'a')],
    ['pv3', pv('pv3', 'b')],
  ]);
  const rows = [row('d1', 'pv1', 10 * GiB, 'web-01'), row('d2', 'pv2', 20 * GiB, 'web-01'), row('d3', 'pv3', 5 * GiB)];
  const samples = [
    { node: 'a', deviceClass: 'default', thinSize: 30 * GiB, thinDataPercent: 50, thinMetaPercent: 10 },
    { node: 'b', deviceClass: 'default', thinSize: 12 * GiB, thinDataPercent: 92, thinMetaPercent: 20 },
  ];
  it('gives each host its pool, disks and VMs', () => {
    const p = hostPools({ datastore: 'topolvm', samples, nodes, rows, pvIdx, topolvm: true });
    expect(p.map(x => x.host)).toEqual(['a', 'b']);
    const a = p[0];
    expect(a.measured).toBe(true);
    expect(a.thin).toBe(true);
    expect(a.sizeBytes).toBe(30 * GiB);
    expect(a.usedBytes).toBe(15 * GiB);
    expect(a.physFreeBytes).toBe(15 * GiB);
    expect(a.advertisedBytes).toBe(500 * GiB);
    expect(a.provisionedBytes).toBe(30 * GiB);
    expect(a.disks.length).toBe(2);
    expect(a.vms).toEqual([{ namespace: 'demo', name: 'web-01' }]);
    expect(a.level).toBe('ok');
    expect(p[1].level).toBe('fault');
    expect(worstLevel(p)).toBe('fault');
  });
  it('prefers the metric over the annotation for the advertised room', () => {
    const p = hostPools({ datastore: 'topolvm', samples: [{ ...samples[0], thinOverprovisionedAvailable: 7 }], nodes, rows, pvIdx, topolvm: true });
    expect(p.find(x => x.host === 'a')?.advertisedBytes).toBe(7);
  });
  it('still lists hosts with disks when the pools cannot be read', () => {
    const p = hostPools({ datastore: 'topolvm', samples: [], nodes, rows, pvIdx });
    expect(p.map(x => [x.host, x.measured, x.disks.length])).toEqual([
      ['a', false, 2],
      ['b', false, 1],
    ]);
    expect(p[0].advertisedBytes).toBeUndefined();
  });
  it('handles thick volume groups', () => {
    const p = hostPools({ datastore: 'x', samples: [{ node: 'c', deviceClass: 'thick', vgSize: 100, vgFree: 40 }], nodes, rows: [], pvIdx });
    expect(p[0]).toMatchObject({ thin: false, sizeBytes: 100, usedBytes: 60, dataPercent: 60, physFreeBytes: 40, advertisedBytes: 40 });
  });
});

describe('copyRoom: whether a full copy of a disk fits a thin datastore', () => {
  // The pool of the ticket: 11.9 GiB, and TopoLVM accepts 10 times that.
  const pool = (node: string, size: number, used = 0, accepts = 10 * size) => ({ node, deviceClass: 'thin', thinSize: size * GiB, thinDataPercent: used, thinOverprovisionedAvailable: accepts * GiB });
  const room = (samples: any[], need: number) => copyRoom(hostPools({ datastore: 'topolvm', samples, nodes: [], rows: [], pvIdx: new Map() }), need * GiB);
  it('counts what the pools really have free', () => {
    expect(room([pool('a', 11.9)], 30)).toEqual({ fits: false, note: 'The copy takes the full 30 GiB, and no host that accepts it has that much free: a has the most, 11.9 GiB.' });
    expect(room([pool('a', 40, 50)], 30)?.fits).toBe(false);
    expect(room([pool('a', 40)], 30)).toEqual({ fits: true });
  });
  it('warns when only some hosts have room', () => {
    expect(room([pool('a', 11.9), pool('b', 100)], 30)).toEqual({ fits: true, note: 'The copy takes the full 30 GiB, and only b has that much free: on another host it fails.' });
  });
  it('counts only the hosts where TopoLVM would put it', () => {
    // The lab: the pool with room is overprovisioned already, so the copy can only go to a worker.
    const lab = (need: number) => room([pool('bootstrap', 200, 10, 0), pool('w1', 11.9, 16), pool('w2', 11.9, 20)], need);
    expect(lab(12)).toEqual({ fits: false, note: 'The copy takes the full 12 GiB, and no host that accepts it has that much free: w1 has the most, 10 GiB.' });
    expect(lab(9.8)?.note).toMatch(/only w1 has that much free/);
    expect(lab(500)).toEqual({ fits: false, note: 'No host accepts a disk of 500 GiB there.' });
  });
  it('knows nothing without the pools, and has nothing to say about a thick volume group', () => {
    expect(room([], 30)).toBeUndefined();
    expect(room([{ node: 'a', deviceClass: 'thick', vgSize: 100 * GiB, vgFree: 50 * GiB }], 30)).toEqual({ fits: true });
  });
});

describe('datastoreFit: whether a VM may run where a datastore is', () => {
  const thin = (name: string, labels: Record<string, string> = {}, spec: any = {}) =>
    ({ metadata: { name, labels: { 'kubernetes.io/hostname': name, ...labels }, annotations: { 'capacity.topolvm.io/00default': '900', 'capacity.topolvm.io/ssd': '900' } }, spec }) as any;
  const plain = (name: string, labels: Record<string, string> = {}, spec: any = {}) =>
    ({ metadata: { name, labels: { 'kubernetes.io/hostname': name, ...labels }, annotations: { 'capacity.topolvm.io/00default': '900' } }, spec }) as any;
  const ssd = { metadata: { name: 'topolvm-ssd' }, provisioner: 'topolvm.io', parameters: { 'topolvm.io/device-class': 'ssd' } } as any;
  const affinity = (operator: string, values: string[]) => ({
    affinity: { nodeAffinity: { requiredDuringSchedulingIgnoredDuringExecution: { nodeSelectorTerms: [{ matchExpressions: [{ key: 'kubernetes.io/hostname', operator, values }] }] } } },
  });
  const verdicts = (nodes: any[], spec: any = {}) =>
    placement({ vm: { metadata: { name: 'v', namespace: 'demo' }, spec: { template: { spec } } } as any, nodes, launchers: [], pvcs: new Map(), pvs: new Map() }).hosts;
  const fit = (sc: any, nodes: any[], spec: any = {}) => datastoreFit(datastoreHosts(sc, nodes), verdicts(nodes, spec));
  const WHY = 'No host that this VM may run on offers it';

  it('placement rules that exclude every host of a node-local StorageClass disable it; one host left keeps it', () => {
    const nodes = [thin('a'), plain('b'), plain('c')];
    expect(fit(ssd, nodes, affinity('NotIn', ['a']))).toEqual({ hosts: [], why: WHY });
    expect(fit(ssd, nodes, { nodeSelector: { 'kubernetes.io/hostname': 'b' } }).why).toBe(WHY);
    // A disk move keeps the host pin, unlike a cold move.
    expect(fit(ssd, nodes, affinity('In', ['b'])).why).toBe(WHY);
    expect(fit(ssd, nodes, affinity('In', ['a']))).toEqual({ hosts: ['a'] });
    expect(fit(ssd, nodes, affinity('NotIn', ['b']))).toEqual({ hosts: ['a'], note: 'Of the hosts that this VM may run on, only a offers it' });
    expect(fit(ssd, [thin('a'), thin('b'), plain('c')]).note).toBe('Of the hosts that this VM may run on, only a, b offer it');
  });
  it('a host reserved for others counts as excluded; one that is full, off or in maintenance does not', () => {
    const taint = (key: string) => ({ taints: [{ key, effect: 'NoSchedule' }] });
    expect(fit(ssd, [thin('a', {}, taint('gpu')), plain('b')]).why).toBe(WHY);
    expect(fit(ssd, [thin('a', {}, taint('gpu')), plain('b')], { tolerations: [{ key: 'gpu', operator: 'Exists' }] }).hosts).toEqual(['a']);
    expect(fit(ssd, [thin('a', {}, { unschedulable: true, ...taint('node.kubernetes.io/unschedulable') }), plain('b')]).hosts).toEqual(['a']);
  });
  it('disables nothing when the hosts are not known, nor storage that is not tied to hosts', () => {
    const nodes = [plain('a'), plain('b')];
    expect(fit(ssd, nodes, affinity('NotIn', ['a']))).toEqual({});
    expect(fit({ metadata: { name: 'ceph' }, provisioner: 'rook-ceph.rbd.csi.ceph.com' }, nodes, affinity('NotIn', ['a']))).toEqual({});
    expect(datastoreFit(['a'], [])).toEqual({});
    expect(datastoreHosts(undefined, nodes)).toBeUndefined();
  });
  it('reads the hosts of a StorageClass from allowedTopologies too, whatever its driver', () => {
    const zone = { metadata: { name: 'local' }, provisioner: 'kubernetes.io/no-provisioner', allowedTopologies: [{ matchLabelExpressions: [{ key: 'disk', values: ['ssd', 'nvme'] }] }] } as any;
    const nodes = [plain('a', { disk: 'ssd' }), plain('b', { disk: 'nvme' }), plain('c')];
    expect(datastoreHosts(zone, nodes)).toEqual(['a', 'b']);
    expect(fit(zone, nodes, affinity('In', ['c'])).why).toBe(WHY);
    expect(datastoreHosts({ ...ssd, allowedTopologies: [{ matchLabelExpressions: [{ key: 'disk', values: ['ssd'] }] }] }, [thin('a', { disk: 'ssd' }), thin('b')])).toEqual(['a']);
  });
  it('agrees with the room check on the hosts', () => {
    const nodes = [thin('a'), thin('b'), plain('c')];
    const samples = ['a', 'b'].map(node => ({ node, deviceClass: 'ssd', thinSize: 100, thinDataPercent: 0 }));
    const pools = hostPools({ datastore: 'topolvm-ssd', samples, deviceClass: 'ssd', nodes, rows: [], pvIdx: new Map(), topolvm: true });
    expect(datastoreHosts(ssd, nodes, pools)).toEqual(pools.map(p => p.host));
    // Without the annotations, the pools read say it.
    const bare = nodes.map(n => ({ ...n, metadata: { ...n.metadata, annotations: {} } }));
    expect(datastoreHosts(ssd, bare, pools)).toEqual(['a', 'b']);
  });
});
