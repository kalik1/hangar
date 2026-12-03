/*
 * The remote desktop console's sound: one player per console (one audio
 * output, made at the first Connect and closed with the console), and the
 * toolbar's Mute, which applies at once and lasts while the console is open.
 */

import React from 'react';
import { SoundPlayer, soundPlayer } from './soundPlayer';

export interface RdpSound {
  player: SoundPlayer;
  muted: boolean;
  setMuted(on: boolean): void;
}

export function useRdpSound(): RdpSound {
  const [player] = React.useState(() => soundPlayer());
  const [muted, setMutedState] = React.useState(false);
  React.useEffect(() => () => player.close(), [player]);
  const setMuted = React.useCallback(
    (on: boolean) => {
      setMutedState(on);
      player.setMuted(on);
    },
    [player]
  );
  return { player, muted, setMuted };
}
