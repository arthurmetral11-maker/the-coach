// Sons du mode séance (Web Audio) : bips de décompte, signal de départ, alarme.
let actx = null;
export function ensureAudio() {
  try {
    if (navigator.audioSession) navigator.audioSession.type = 'playback'; // iPhone : son même en mode silencieux (si supporté)
  } catch { /* ignore */ }
  if (!actx) {
    const AC = window.AudioContext || window.webkitAudioContext;
    if (!AC) return;
    actx = new AC();
  }
  if (actx.state === 'suspended') actx.resume();
  // "Déverrouille" l'audio sur iOS avec un son muet.
  const b = actx.createBuffer(1, 1, 22050);
  const s = actx.createBufferSource();
  s.buffer = b;
  s.connect(actx.destination);
  s.start(0);
}
export function beep(freq = 880, dur = 0.15, delay = 0, vol = 0.5) {
  if (!actx) return;
  const t = actx.currentTime + delay;
  const o = actx.createOscillator();
  const g = actx.createGain();
  o.type = 'square';
  o.frequency.value = freq;
  g.gain.setValueAtTime(0.0001, t);
  g.gain.exponentialRampToValueAtTime(vol, t + 0.01);
  g.gain.exponentialRampToValueAtTime(0.0001, t + dur);
  o.connect(g);
  g.connect(actx.destination);
  o.start(t);
  o.stop(t + dur + 0.02);
}
export const tick = () => beep(660, 0.12, 0, 0.35);
export function goBeep() {
  beep(1320, 0.55, 0, 0.55);
  try { navigator.vibrate?.(400); } catch { /* ignore */ }
}
export function alarm() {
  beep(880, 0.18, 0);
  beep(880, 0.18, 0.25);
  beep(880, 0.18, 0.5);
  beep(1320, 0.7, 0.8);
  try { navigator.vibrate?.([300, 120, 300, 120, 600]); } catch { /* ignore */ }
}
export const BEEP_SECONDS = 5;
