import { execFileSync } from 'child_process';
import { describe, expect, it, vi } from 'vitest';
import { createIronRdpLoader, IronRdpUnavailableError, pluginBaseUrl } from './ironrdp';
import { IRONRDP_BUILD, IRONRDP_COMMIT } from './ironrdp.generated';

describe('the plugin base URL', () => {
  it('is the folder Headlamp fetched main.js from', () => {
    expect(
      pluginBaseUrl({
        origin: 'https://headlamp.example.com',
        resources: [
          'https://headlamp.example.com/static/js/main.4f1c.js',
          'https://headlamp.example.com/plugins',
          'https://headlamp.example.com/plugins/hangar-headlamp-plugin/main.js',
          'https://headlamp.example.com/plugins/hangar-headlamp-plugin/package.json',
        ],
      })
    ).toBe('https://headlamp.example.com/plugins/hangar-headlamp-plugin/');
  });

  it('keeps a Headlamp base path', () => {
    expect(
      pluginBaseUrl({
        origin: 'https://example.com',
        baseUrl: '/headlamp',
        resources: ['https://example.com/headlamp/plugins/hangar-headlamp-plugin/main.js'],
      })
    ).toBe('https://example.com/headlamp/plugins/hangar-headlamp-plugin/');
  });

  it("without Headlamp's fetch in the page's records, is the plugins folder under the base path", () => {
    expect(
      pluginBaseUrl({ origin: 'https://example.com', baseUrl: '/headlamp', resources: [] })
    ).toBe('https://example.com/headlamp/plugins/hangar-headlamp-plugin/');
    for (const baseUrl of [undefined, '', '/', './', '.']) {
      expect(pluginBaseUrl({ origin: 'https://example.com', baseUrl, resources: [] })).toBe(
        'https://example.com/plugins/hangar-headlamp-plugin/'
      );
    }
    expect(pluginBaseUrl({ origin: 'https://example.com', baseUrl: '/a/b/', resources: [] })).toBe(
      'https://example.com/a/b/plugins/hangar-headlamp-plugin/'
    );
  });

  it("finds Headlamp desktop's catalog and shipped plugin folders", () => {
    // Headlamp desktop: the page is a file:// URL, the backend another origin.
    expect(
      pluginBaseUrl({
        origin: 'null',
        resources: ['http://127.0.0.1:4467/user-plugins/hangar-headlamp-plugin/main.js'],
      })
    ).toBe('http://127.0.0.1:4467/user-plugins/hangar-headlamp-plugin/');
    expect(
      pluginBaseUrl({
        origin: 'http://localhost:4466',
        resources: ['http://localhost:4466/static-plugins/hangar-headlamp-plugin/main.js?x=1'],
      })
    ).toBe('http://localhost:4466/static-plugins/hangar-headlamp-plugin/');
  });

  it('prefers the copy Headlamp runs when it finds several: development, then catalog, then shipped', () => {
    const at = (...kinds: string[]) => ({
      origin: 'https://example.com',
      resources: kinds.map(k => `https://example.com/${k}/hangar-headlamp-plugin/main.js`),
    });
    expect(pluginBaseUrl(at('static-plugins', 'user-plugins', 'plugins'))).toBe(
      'https://example.com/plugins/hangar-headlamp-plugin/'
    );
    expect(pluginBaseUrl(at('static-plugins', 'user-plugins'))).toBe(
      'https://example.com/user-plugins/hangar-headlamp-plugin/'
    );
  });

  it("ignores other plugins' files", () => {
    expect(
      pluginBaseUrl({
        origin: 'https://example.com',
        resources: [
          'https://example.com/plugins/not-hangar-headlamp-plugin/main.js',
          'https://example.com/plugins/hangar-headlamp-plugin/ironrdp/main.js',
          'https://example.com/plugins/other/main.js',
        ],
      })
    ).toBe('https://example.com/plugins/hangar-headlamp-plugin/');
  });
});

describe('loading IronRDP', () => {
  const base = 'https://example.com/headlamp/plugins/hangar-headlamp-plugin/';
  const page = () => ({
    origin: 'https://example.com',
    baseUrl: '/headlamp',
    resources: [`${base}main.js`],
  });
  /** An importer serving the two modules of a build, counting what it was asked for. */
  function fakeImporter() {
    const init = vi.fn<(level: string) => Promise<void>>(async () => {});
    const backend = { init, Backend: { SessionBuilder: class {} } };
    const urls: string[] = [];
    const importModule = vi.fn(async (url: string) => {
      urls.push(url);
      return url.endsWith('/iron-remote-desktop-rdp.js') ? backend : {};
    });
    return { importModule, urls, init, backend };
  }

  it('imports the web component and the RDP backend from the plugin folder and starts the WASM', async () => {
    const fake = fakeImporter();
    const load = createIronRdpLoader({ page, importModule: fake.importModule });
    const ironrdp = await load('INFO');
    expect(fake.urls.sort()).toEqual([
      `${base}ironrdp/${IRONRDP_BUILD}/iron-remote-desktop-rdp.js`,
      `${base}ironrdp/${IRONRDP_BUILD}/iron-remote-desktop.js`,
    ]);
    expect(fake.init).toHaveBeenCalledWith('INFO');
    expect(ironrdp.backend).toBe(fake.backend);
  });

  it('downloads nothing until a console asks, then only once', async () => {
    const fake = fakeImporter();
    const pageRead = vi.fn(page);
    const load = createIronRdpLoader({ page: pageRead, importModule: fake.importModule });
    expect(pageRead).not.toHaveBeenCalled();
    expect(fake.importModule).not.toHaveBeenCalled();

    const [a, b] = await Promise.all([load(), load()]);
    const c = await load('DEBUG');
    expect(a).toBe(b);
    expect(c).toBe(a);
    expect(fake.importModule).toHaveBeenCalledTimes(2);
    expect(fake.init).toHaveBeenCalledTimes(1);
    expect(fake.init).toHaveBeenCalledWith('WARN');
    // The first call's level stays for the page: IronRDP says which it logs at.
    expect(c.logLevel).toBe('WARN');
  });

  it('says IronRDP is unavailable when the files do not load, and tries again on the next call', async () => {
    const fake = fakeImporter();
    let failures = 1;
    const importModule = vi.fn(async (url: string) => {
      if (failures > 0) {
        failures--;
        throw new TypeError('Failed to fetch dynamically imported module: ' + url);
      }
      return fake.importModule(url);
    });
    const load = createIronRdpLoader({ page, importModule });
    await expect(load()).rejects.toBeInstanceOf(IronRdpUnavailableError);
    await expect(load()).resolves.toEqual({ backend: fake.backend, logLevel: 'WARN' });
  });

  it('refuses files that are not this IronRDP build', async () => {
    const load = createIronRdpLoader({ page, importModule: async () => ({ default: {} }) });
    await expect(load()).rejects.toThrow(/not IronRDP/);
  });
});

// The generated name must be current (`node scripts/gen-ironrdp.mjs`, also run
// by build and start): third_party/ironrdp/build.sh names its output the same way.
describe('the IronRDP build name', () => {
  it('follows the pin, the patch queue and the build script', () => {
    const name = execFileSync('node', ['scripts/gen-ironrdp.mjs', '--print'], {
      encoding: 'utf8',
    }).trim();
    expect(IRONRDP_BUILD).toBe(name);
    expect(IRONRDP_BUILD.startsWith(IRONRDP_COMMIT.slice(0, 12) + '-')).toBe(true);
  });
});
