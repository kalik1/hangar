/*
 * Hangar's console module: the console kinds (graphical with noVNC, serial
 * with xterm.js; kinds.ts), live screen thumbnails and console windows.
 */

export { CONSOLE_KINDS, consoleKind, consoleKindOfTab, kindAvailability, resolveKind } from './kinds';
export type { ConsoleKind, ConsoleKindId, ConsoleKindRef, ConsoleProps, KindAction, KindAvailability } from './kinds';
export { useConsoleAvailability, useServedKinds, useShownAvailability } from './useAvailability';
export { useConsoleAccess } from './access';
export type { ConsoleAccess } from './access';
export { ConsoleKindToggle } from './ConsoleKindToggle';
export { ConsoleUnavailable } from './ConsoleUnavailable';
export { KindConsole } from './KindConsole';
export type { KindConsoleProps } from './KindConsole';
export { ConsoleThumbnail, fetchScreenshot } from './ConsoleThumbnail';
export type { ConsoleThumbnailProps } from './ConsoleThumbnail';
export { closeConsoleWindow, openConsoleWindow } from './openConsoleWindow';
export type { OpenConsoleWindowOptions } from './openConsoleWindow';
export { ConsolePopupPage } from './ConsolePopupPage';
export { consolePopupFeatures, consolePopupKey, consolePopupName, openOrFocusPopup, POPUP_ROUTE_NAME, POPUP_ROUTE_PATH } from './popup';
export { closePopup, notePopupOpening, useConsolePopupOpen } from './popupPresence';
export { resolveCluster } from './cluster';
