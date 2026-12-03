/*
 * IronRDP's web client for the RDP console, built by Hangar
 * (third_party/ironrdp/) and shipped in the plugin folder as
 * ironrdp/<IRONRDP_BUILD>/. Headlamp runs a plugin's main.js as a function,
 * so the plugin has no URL of its own: it finds its folder from the page.
 */

import { IRONRDP_BUILD } from './ironrdp.generated';

/** What the page tells about where Headlamp serves this plugin. */
export interface PageFacts {
  /** window.location.origin. */
  origin: string;
  /** window.headlampBaseUrl, Headlamp's base path ('/headlamp'; '', '/' or undefined at the root). */
  baseUrl?: string;
  /** The URLs the page fetched (Resource Timing), Headlamp's fetch of main.js among them. */
  resources: readonly string[];
}

/** '' or '/path' without a trailing slash. */
function basePath(baseUrl: string | undefined): string {
  const trimmed = (baseUrl ?? '').replace(/^\.?\/*/, '').replace(/\/+$/, '');
  return trimmed ? `/${trimmed}` : '';
}

/** The plugin's folder name: package.json's name, as Headlamp's installers and the image use it. */
export const PLUGIN_FOLDER = 'hangar-headlamp-plugin';

/**
 * Headlamp's plugin folders, in the order it picks a plugin found in several:
 * development (its plugins directory, where Hangar's image and tarball go),
 * catalog installs (Headlamp desktop), shipped plugins.
 */
const PLUGIN_DIRS = ['plugins', 'user-plugins', 'static-plugins'];

/**
 * The URL of the plugin folder, ending with a slash: where Headlamp fetched
 * main.js from, or else the plugins folder under Headlamp's base path.
 */
export function pluginBaseUrl(page: PageFacts, folder = PLUGIN_FOLDER): string {
  const found: string[] = [];
  for (const resource of page.resources) {
    let url: URL;
    try {
      url = new URL(resource);
    } catch {
      continue;
    }
    const dir = PLUGIN_DIRS.findIndex(d => url.pathname.endsWith(`/${d}/${folder}/main.js`));
    if (dir >= 0 && found[dir] === undefined) {
      found[dir] = url.origin + url.pathname.slice(0, -'main.js'.length);
    }
  }
  return (
    found.find(u => u !== undefined) ?? `${page.origin}${basePath(page.baseUrl)}/plugins/${folder}/`
  );
}

/**
 * The RDP backend module, iron-remote-desktop-rdp.js: `Backend` goes to the
 * <iron-remote-desktop> element's `module`; the extension factories
 * (gfxH264, displayControl, audioPlayback, ...) configure a session.
 */
export interface IronRdpBackend {
  init(logLevel: string): Promise<void>;
  Backend: unknown;
  [extension: string]: unknown;
}

/** IronRDP, loaded: <iron-remote-desktop> is defined and the WASM is running. */
export interface IronRdp {
  backend: IronRdpBackend;
  /** The level IronRDP logs at (to the browser's console) for the page's lifetime; WARN when not said. */
  logLevel?: string;
}

/** IronRDP could not be loaded: the RDP console is unavailable in this Headlamp. */
export class IronRdpUnavailableError extends Error {
  constructor(message: string, readonly cause?: unknown) {
    super(message);
    this.name = 'IronRdpUnavailableError';
  }
}

export interface IronRdpLoaderDeps {
  /** Read when a console asks for IronRDP, not before. */
  page: () => PageFacts;
  importModule: (url: string) => Promise<unknown>;
}

/** The URLs of this build's two modules, given the plugin folder's URL. */
export function ironRdpModuleUrls(base: string): { component: string; backend: string } {
  const dir = `${base}ironrdp/${IRONRDP_BUILD}/`;
  return { component: `${dir}iron-remote-desktop.js`, backend: `${dir}iron-remote-desktop-rdp.js` };
}

function isBackend(m: unknown): m is IronRdpBackend {
  const b = m as Partial<IronRdpBackend> | null;
  return typeof b?.init === 'function' && typeof b.Backend === 'object' && b.Backend !== null;
}

async function loadOnce(deps: IronRdpLoaderDeps, logLevel: string): Promise<IronRdp> {
  const urls = ironRdpModuleUrls(pluginBaseUrl(deps.page()));
  let backend: unknown;
  try {
    // The web component first: importing it defines <iron-remote-desktop>.
    [, backend] = await Promise.all([
      deps.importModule(urls.component),
      deps.importModule(urls.backend),
    ]);
  } catch (e) {
    throw new IronRdpUnavailableError(`IronRDP did not load from ${urls.backend}`, e);
  }
  if (!isBackend(backend)) {
    throw new IronRdpUnavailableError(`${urls.backend} is not IronRDP's RDP backend`);
  }
  try {
    await backend.init(logLevel);
  } catch (e) {
    throw new IronRdpUnavailableError('IronRDP did not start (WebAssembly)', e);
  }
  return { backend, logLevel };
}

/**
 * A loader that downloads IronRDP the first time it is called and returns the
 * same IronRdp afterwards; after a failure the next call tries again. The log
 * level of the first successful call applies to the page's lifetime (the
 * WASM sets its logger up once).
 */
export function createIronRdpLoader(
  deps: IronRdpLoaderDeps
): (logLevel?: string) => Promise<IronRdp> {
  let loading: Promise<IronRdp> | undefined;
  return (logLevel = 'WARN') => {
    if (!loading) {
      const attempt = loadOnce(deps, logLevel);
      loading = attempt;
      attempt.catch(() => {
        if (loading === attempt) loading = undefined;
      });
    }
    return loading;
  };
}

/** The facts of the browser page running Headlamp. */
function browserPage(): PageFacts {
  return {
    origin: window.location.origin,
    baseUrl: (window as { headlampBaseUrl?: string }).headlampBaseUrl,
    resources: performance.getEntriesByType('resource').map(e => e.name),
  };
}

/** IronRDP for this page, downloaded when an RDP console first asks for it. */
export const loadIronRdp = createIronRdpLoader({
  page: browserPage,
  importModule: url => import(/* @vite-ignore */ url),
});
