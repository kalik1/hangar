/*
 * A console's toolbar in fullscreen: out of the way above the screen, it
 * slides in when the pointer reaches the top edge (or the keyboard reaches
 * a button) and slides out when the pointer leaves it. Outside fullscreen
 * it is the ordinary toolbar (the same elements: nothing is mounted again).
 */

import Box from '@mui/material/Box';
import React from 'react';
import { useTokens } from '../ui/useTokens';

/** How long it shows when fullscreen starts, so the user sees where it went. */
const INTRO_MS = 2000;
/** How long it stays after the pointer left it. */
const LEAVE_MS = 600;

export function FullscreenToolbar({
  fullscreen,
  keepShown,
  hidden,
  children,
}: {
  fullscreen: boolean;
  /** Something of the toolbar is open (a menu, a panel): it stays. */
  keepShown?: boolean;
  /** It stays away (the mouse is captured: the pointer cannot reach it anyway). */
  hidden?: boolean;
  children: React.ReactNode;
}) {
  const t = useTokens();
  const [hover, setHover] = React.useState(false);
  const [focusIn, setFocusIn] = React.useState(false);
  const [intro, setIntro] = React.useState(false);
  const leave = React.useRef<number>();

  React.useEffect(() => {
    setHover(false);
    if (!fullscreen) return;
    setIntro(true);
    const id = window.setTimeout(() => setIntro(false), INTRO_MS);
    return () => window.clearTimeout(id);
  }, [fullscreen]);
  React.useEffect(() => () => window.clearTimeout(leave.current), []);

  const shown = !fullscreen || (!hidden && (hover || focusIn || !!keepShown || intro));
  return (
    <>
      {fullscreen && !shown && !hidden && (
        <Box
          aria-hidden
          data-testid="toolbar-edge"
          onMouseEnter={() => setHover(true)}
          sx={{ position: 'absolute', top: 0, left: 0, right: 0, height: 6, zIndex: 6 }}
        />
      )}
      <Box
        data-fullscreen-toolbar={fullscreen ? (shown ? 'shown' : 'hidden') : undefined}
        onMouseEnter={() => {
          window.clearTimeout(leave.current);
          setHover(true);
        }}
        onMouseLeave={() => {
          window.clearTimeout(leave.current);
          leave.current = window.setTimeout(() => setHover(false), LEAVE_MS);
        }}
        onFocus={() => setFocusIn(true)}
        onBlur={e => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusIn(false);
        }}
        sx={
          fullscreen
            ? {
                position: 'absolute',
                top: 0,
                left: 0,
                right: 0,
                zIndex: 5,
                background: t.chassis,
                boxShadow: shown ? '0 2px 12px rgba(0,0,0,0.45)' : 'none',
                transform: shown ? 'none' : 'translateY(-100%)',
                transition: 'transform 160ms ease-out',
              }
            : { flex: 'none' }
        }
      >
        {children}
      </Box>
    </>
  );
}
