// Optional "background audio" keep-alive. A looping, effectively silent audio
// track makes some Android browsers treat the tab as playing media, which
// makes them less eager to freeze it when the screen turns off. It is NOT a
// guarantee, costs a little battery, and shows a media notification. Must be
// started from a user gesture.

let audio = null;

function silentWavUrl(seconds = 2, rate = 8000) {
  const n = seconds * rate;
  const buf = new ArrayBuffer(44 + n);
  const v = new DataView(buf);
  const w = (o, s) => { for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i)); };
  w(0, 'RIFF'); v.setUint32(4, 36 + n, true); w(8, 'WAVE'); w(12, 'fmt ');
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, rate, true); v.setUint32(28, rate, true); v.setUint16(32, 1, true); v.setUint16(34, 8, true);
  w(36, 'data'); v.setUint32(40, n, true);
  // 8-bit PCM centre is 128; a ±1 LSB dither keeps it from being "pure silence".
  for (let i = 0; i < n; i++) v.setUint8(44 + i, 128 + (i % 400 === 0 ? 1 : 0));
  return URL.createObjectURL(new Blob([buf], { type: 'audio/wav' }));
}

export function startSilentAudio() {
  if (audio && !audio.paused) return true;
  try {
    if (!audio) {
      audio = new Audio(silentWavUrl());
      audio.loop = true;
      audio.volume = 0.01;
      audio.setAttribute('playsinline', '');
    }
    const p = audio.play();
    if (p?.catch) p.catch(() => {});
    if ('mediaSession' in navigator) {
      try { navigator.mediaSession.metadata = new MediaMetadata({ title: 'PeriPrint', artist: 'Keeping the printer link alive' }); } catch {}
    }
    return true;
  } catch { return false; }
}

export function stopSilentAudio() { try { audio?.pause(); } catch {} }
export const silentAudioActive = () => !!audio && !audio.paused;
