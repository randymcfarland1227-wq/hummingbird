import {
  detectPitch, freqToMidi, makeGate, harmonize, buildMidi, analyzeClip, segmentNotes, estimateKey, estimateTempo, keyChords, chordsForNote,
  scalePcs, keyName, noteName, pcName, analyzeTrack, midiToFreq,
} from './analysis.js?v=5';

// ---------------------------------------------------------------- setup

const HUB = ((() => { try { return localStorage.getItem('hummingbird-hub'); } catch { return null; } })() || 'https://my-music-hub.randymcfarland1227.workers.dev').replace(/\/$/, '');
const API = HUB + '/api/hum-clips';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
const embedded = new URLSearchParams(location.search).has('embed') || window.self !== window.top;
if (embedded) document.body.classList.add('embed');

const CONF = { strong: 'Sure', likely: 'Pretty sure', unsure: 'Best guess so far' };
const TEMPO_CONF = { steady: 'Steady beat', rough: 'Rough guess', loose: 'No clear beat yet' };
// Demo mode plays a recorded hum instead of the mic. Only for previews: ?demo in the address.
const demo = new URLSearchParams(location.search).has('demo') || window.HB_DEMO === true;
const relativeOf = (k) => (k.mode === 'minor' ? { tonic: (k.tonic + 3) % 12, mode: 'major' } : { tonic: (k.tonic + 9) % 12, mode: 'minor' });
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const sameKey = (a, b) => a && b && a.tonic === b.tonic && a.mode === b.mode;
const pcOf = (m) => ((Math.round(m) % 12) + 12) % 12;

let toastTimer = 0;
function toast(text, action, stay = false) {
  const el = $('toast');
  el.innerHTML = esc(text) + (action ? ` <button>${esc(action.label)}</button>` : '');
  if (action) el.querySelector('button').onclick = () => { el.hidden = true; action.run(); };
  el.hidden = false;
  clearTimeout(toastTimer);
  if (!stay) toastTimer = setTimeout(() => { el.hidden = true; }, action ? 6000 : 3500);
}

// ---------------------------------------------------------------- views

let view = 'listen';
function show(next) {
  if (rec && next !== 'listen') { toast('Stop the recording first.'); return; }
  if (next !== 'listen' && live.on) stopListening();
  view = next;
  $('view-listen').hidden = next !== 'listen';
  $('view-clips').hidden = next !== 'clips';
  $('view-clip').hidden = next !== 'clip';
  $('tab-listen').setAttribute('aria-selected', String(next === 'listen'));
  $('tab-clips').setAttribute('aria-selected', String(next !== 'listen'));
  if (next !== 'clip') { const a = $('audio'); a.pause(); }
  if (next === 'clips') { renderClips(); syncAll(); }
  window.scrollTo(0, 0);
}
document.querySelectorAll('.tabs button').forEach((b) => { b.onclick = () => show(b.dataset.view); });

// ---------------------------------------------------------------- sound

let ctx = null;
const AC = window.AudioContext || window.webkitAudioContext;
function audioCtx() {
  if (!ctx || ctx.state === 'closed') ctx = new AC();
  if (ctx.state !== 'running') ctx.resume().catch(() => {});
  return ctx;
}
// A fresh audio engine. iPhone can leave an older one paused or silent after the mic opens,
// a call comes in, or another app uses the mic.
function freshCtx(rate) {
  const old = ctx;
  try { ctx = rate ? new AC({ sampleRate: rate }) : new AC(); } catch { ctx = new AC(); }
  ctx.resume().catch(() => {});
  if (old && old.state !== 'closed') old.close().catch(() => {});
  return ctx;
}

function playChord(chord) {
  const ac = audioCtx();
  const t = ac.currentTime + 0.02;
  const root = 48 + chord.root;
  const tones = [root - 12, ...chord.pcs.map((pc) => { let m = 48 + pc; while (m < root) m += 12; return m; })];
  const master = ac.createGain();
  master.gain.setValueAtTime(0.0001, t);
  master.gain.exponentialRampToValueAtTime(0.22, t + 0.03);
  master.gain.exponentialRampToValueAtTime(0.0001, t + 1.6);
  master.connect(ac.destination);
  tones.forEach((m, i) => {
    const o = ac.createOscillator();
    o.type = 'triangle';
    o.frequency.value = midiToFreq(m);
    const g = ac.createGain();
    g.gain.value = i === 0 ? 0.5 : 0.35;
    o.connect(g).connect(master);
    o.start(t + i * 0.015);
    o.stop(t + 1.7);
  });
}

// ---------------------------------------------------------------- chords UI (shared)

function chordGrid(key, currentPc) {
  const fits = currentPc == null ? [] : chordsForNote(currentPc, key).map((c) => c.roman);
  return '<div class="chords">' + keyChords(key).map((c, i) =>
    `<button class="chord${i === 0 ? ' home' : ''}${fits.includes(c.roman) ? ' fit' : ''}" data-roman="${esc(c.roman)}" title="${esc(c.notes.join(' '))}"><strong>${esc(c.name)}</strong><small>${i === 0 ? 'home' : esc(c.roman)}</small></button>`,
  ).join('') + '</div>';
}

function wireChordButtons(container, key) {
  const chords = keyChords(key);
  container.querySelectorAll('.chord').forEach((b) => {
    b.onclick = () => {
      const c = chords.find((x) => x.roman === b.dataset.roman);
      if (!c) return;
      playChord(c);
      b.classList.add('playing');
      setTimeout(() => b.classList.remove('playing'), 160);
    };
  });
}

function fitsLine(pc, key) {
  if (pc == null) return '<p class="hint">Tap any chord to hear it. While you sing, the chords that contain your note light up.</p>';
  const name = pcName(pc, key);
  if (!scalePcs(key).includes(pc)) return `<p class="hint"><b>${esc(name)}</b> sits outside ${esc(keyName(key))}, so it's a passing note. Tap a chord to hear it.</p>`;
  return `<p class="hint">The glowing chords contain <b>${esc(name)}</b>, the note you're on. Tap one to hear it.</p>`;
}

const KEY_WAIT = 8; // notes before a key shows (matches analysis.js)

const pctText = (p) => (p < 0.01 ? '<1%' : `${Math.round(p * 100)}%`);

function keyHtml(info, pinned, needLabel) {
  if (!info.ready && !pinned) {
    const heard = Math.min(info.heard ?? 0, KEY_WAIT);
    const msg = needLabel || 'Listening for the key…';
    const more = info.needed ? `Keep going: about ${info.needed} more note${info.needed === 1 ? '' : 's'}.` : 'Keep going.';
    return `<div class="key-wait">${esc(msg)}</div><div class="key-bar"><i style="width:${Math.round((heard / KEY_WAIT) * 100)}%"></i></div><p class="tempo-note">${needLabel ? '' : esc(more)}</p>`;
  }
  const key = pinned || info.best;
  const top = info.top || [];
  const lead = top.find((k) => sameKey(k, key));
  const rel = relativeOf(key);
  let html = '<div class="key-head">';
  html += `<div class="key-name">${esc(keyName(key))}</div>`;
  html += pinned
    ? '<div class="key-pct pick">Your pick</div>'
    : lead ? `<div class="key-pct">${pctText(lead.p)}<small>likely</small></div>` : '';
  html += '</div>';
  if (top.length) {
    html += '<ol class="key-top">';
    for (const k of top) {
      const on = sameKey(k, key) ? ' on' : '';
      const tag = sameKey(k, rel) ? '<em>same notes</em>' : '';
      html += `<li><button class="kt${on}" data-tonic="${k.tonic}" data-mode="${k.mode}"><span class="kt-name">${esc(keyName(k))}${tag}</span><span class="kt-bar"><i style="width:${Math.max(2, Math.round(k.p * 100))}%"></i></span><span class="kt-pct">${pctText(k.p)}</span></button></li>`;
    }
    html += '</ol>';
    const n = info.heard;
    html += `<p class="tempo-note">${pinned ? 'Tap your pick again to go back to my read.' : n ? `From all ${n} notes ${needLabel ? 'in this clip' : 'since you started'}. Tap a key to try its chords.` : 'Tap a key to try its chords.'}</p>`;
    return html;
  }
  // Clips saved before the likelihoods existed.
  html += `<p class="key-alt">Same notes as <button data-tonic="${rel.tonic}" data-mode="${rel.mode}">${esc(keyName(rel))}</button></p>`;
  return html;
}

function tempoHtml(t, tapped) {
  if (tapped) return `<div class="bpm">${Math.round(tapped)}<small>BPM</small></div><p class="tempo-note">From your taps</p>`;
  if (!t || !t.bpm) return `<div class="bpm" style="color:var(--faint)">–</div><p class="tempo-note">${t && t.needed ? 'Needs a few more notes' : 'Sing with a beat'}</p>`;
  const alt = t.alt ? `, or ${t.alt}` : '';
  return `<div class="bpm">${t.bpm}<small>BPM</small></div><p class="tempo-note">${TEMPO_CONF[t.confidence]}${alt}</p>`;
}

// The ring of 12 notes: brighter for notes you've sung more, coloured once the key is known.
const WHEEL_NAMES = (key) => Array.from({ length: 12 }, (_, pc) => pcName(pc, key));
function drawWheel(el, hist, key, currentPc) {
  const max = Math.max(...hist, 1e-6);
  const scale = key ? scalePcs(key) : null;
  const cx = 110, cy = 110, r0 = 60, r1 = 106;
  const pt = (r, a) => [cx + r * Math.sin(a), cy - r * Math.cos(a)];
  let out = '<defs><linearGradient id="homeGrad" x1="0" y1="0" x2="1" y2="1"><stop offset="0" stop-color="#c4b5fd"/><stop offset="1" stop-color="#5eead4"/></linearGradient></defs>';
  const names = WHEEL_NAMES(key);
  for (let pc = 0; pc < 12; pc++) {
    const a0 = ((pc - 0.5) / 12) * 2 * Math.PI + 0.02, a1 = ((pc + 0.5) / 12) * 2 * Math.PI - 0.02;
    const [x0, y0] = pt(r1, a0), [x1, y1] = pt(r1, a1), [x2, y2] = pt(r0, a1), [x3, y3] = pt(r0, a0);
    const amt = hist[pc] / max;
    const inKey = scale && scale.includes(pc);
    const home = key && pc === key.tonic;
    let fill;
    if (home) fill = 'url(#homeGrad)';
    else if (inKey) fill = `rgba(167,139,250,${(0.28 + 0.5 * amt).toFixed(2)})`;
    else if (key) fill = `rgba(255,255,255,${(0.04 + 0.1 * amt).toFixed(2)})`;
    else fill = `rgba(167,139,250,${(0.07 + 0.7 * amt).toFixed(2)})`;
    const stroke = pc === currentPc ? ' stroke="#fff" stroke-width="2.5"' : '';
    out += `<path class="seg" d="M${x0.toFixed(1)} ${y0.toFixed(1)} A${r1} ${r1} 0 0 1 ${x1.toFixed(1)} ${y1.toFixed(1)} L${x2.toFixed(1)} ${y2.toFixed(1)} A${r0} ${r0} 0 0 0 ${x3.toFixed(1)} ${y3.toFixed(1)}Z" fill="${fill}"${stroke}/>`;
    const [lx, ly] = pt((r0 + r1) / 2, (pc / 12) * 2 * Math.PI);
    out += `<text x="${lx.toFixed(1)}" y="${ly.toFixed(1)}" class="${home ? 'home' : inKey || (!key && amt > 0.3) ? 'in' : ''}">${esc(names[pc])}</text>`;
  }
  const label = key ? `${pcName(key.tonic, key)}${key.mode === 'minor' ? 'm' : ''}` : '';
  out += key
    ? `<text x="${cx}" y="${cy - 2}" style="font-size:30px;font-weight:800;fill:#fff">${esc(label)}</text><text class="center" x="${cx}" y="${cy + 24}">home</text>`
    : `<text class="center" x="${cx}" y="${cy}">your notes</text>`;
  el.innerHTML = out;
}
function histOf(notes) {
  const h = new Array(12).fill(0);
  for (const n of notes) h[pcOf(n.midi ?? n.m)] += Math.min((n.end ?? n.e) - (n.start ?? n.s), 1.2) + 0.05;
  return h;
}

// ---------------------------------------------------------------- live listening

const WINDOW = 8; // seconds shown in the pitch roll
const live = {
  on: false, stream: null, source: null, analyser: null, sink: null, buf: null, raf: 0, wake: null,
  w0: 0, gate: null, health: null, t: [], midi: [], rms: [], archive: [], notes: [],
  keyInfo: { ready: false, needed: 6, heard: 0 }, key: null, pinned: null, tempo: null,
  tapped: 0, taps: [], lastRun: 0, curPc: null, lastVoiced: -1, center: 52, shownNote: '', everVoiced: false, level: 0,
};

async function startListening(sample = false) {
  $('mic-err').hidden = true;
  if (!sample && !(navigator.mediaDevices && navigator.mediaDevices.getUserMedia)) {
    micError('This browser can\'t use the microphone here.');
    return false;
  }
  const ac = audioCtx(); // created inside the tap, which iPhone Safari needs
  if (sample) {
    // Plays a recorded hum through the same pipeline as the mic, out loud.
    try {
      if (!sampleBuf) {
        const res = await fetch('sample.mp3');
        sampleBuf = await ac.decodeAudioData(await res.arrayBuffer());
      }
    } catch {
      micError('Couldn\'t load the sample.');
      return false;
    }
    if (ac.state !== 'running') await ac.resume().catch(() => {});
    const src = ac.createBufferSource();
    src.buffer = sampleBuf;
    src.loop = true;
    const dest = ac.createMediaStreamDestination();
    src.connect(ac.destination);
    src.connect(dest);
    src.start();
    live.source = src;
    live.stream = dest.stream;
    live.sample = true;
  } else {
    try {
      live.stream = await openMic(false);
    } catch (err) {
      micError(micErrorText(err));
      return false;
    }
    live.sample = false;
    // The mic is open now. If its sample rate differs from the audio engine's, start a fresh
    // engine at the mic's rate: on iPhone a mismatch can leave the input silent.
    const rate = live.stream.getAudioTracks()[0]?.getSettings?.().sampleRate;
    if (rate && rate !== ac.sampleRate) freshCtx(rate);
    else if (ac.state !== 'running') await ac.resume().catch(() => {});
    live.source = null;
  }
  buildGraph();
  live.on = true;
  live.w0 = performance.now() / 1000;
  live.gate = makeGate();
  live.health = newHealth();
  resetNotes();
  $('start').hidden = true;
  $('live').hidden = false;
  $('dock').hidden = false;
  $('demo-tag').hidden = !live.sample;
  try { live.wake = await navigator.wakeLock?.request('screen'); } catch { live.wake = null; }
  live.raf = requestAnimationFrame(tick);
  return true;
}

let sampleBuf = null;

function openMic(plain) {
  // Plain asks for the phone's normal voice processing, a fallback if raw input comes back silent.
  return navigator.mediaDevices.getUserMedia({
    audio: plain ? true : { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
  });
}

function micErrorText(err) {
  const name = err && err.name;
  if (name === 'NotAllowedError' || name === 'SecurityError') {
    return 'Hummingbird isn\'t allowed to use the microphone. On iPhone: Settings > Apps > Safari > Microphone, set it to Ask or Allow, then tap the bird again. If you added it to your Home Screen, also try opening it in Safari.';
  }
  if (name === 'NotFoundError' || name === 'OverconstrainedError') return 'No microphone was found on this device.';
  if (name === 'NotReadableError' || name === 'AbortError') return 'Another app is using the microphone (a call, Voice Memos or Siri). Close it, then tap the bird again.';
  return 'Couldn\'t start the microphone. Tap the bird to try again.';
}

// Connect the mic (or demo hum) to the pitch reader on the current audio engine.
function buildGraph() {
  const ac = ctx;
  live.analyser?.disconnect();
  live.sink?.disconnect();
  if (!live.sample) {
    live.source?.disconnect();
    live.source = ac.createMediaStreamSource(live.stream);
  }
  live.analyser = ac.createAnalyser();
  live.analyser.fftSize = 2048;
  live.sink = ac.createGain();
  live.sink.gain.value = 0;
  live.source.connect(live.analyser);
  live.analyser.connect(live.sink).connect(ac.destination); // keeps Safari pulling audio through
  live.buf = new Float32Array(live.analyser.fftSize);
}

// ---- telling apart "no permission", "another app has the mic", "the phone paused audio",
// "pure silence" and "just quiet", and fixing what can be fixed without a tap.
function newHealth() {
  const w = performance.now() / 1000;
  return { lastCt: -1, ctMovedAt: w, soundAt: w, startAt: w, pitchedAt: -1, mutedAt: -1, resumeAt: 0, fixes: 0, fixing: false, checkAt: 0, level: 0 };
}

async function autoFix(step) {
  const h = live.health;
  h.fixing = true;
  try {
    if (step === 'engine') {
      freshCtx();
      buildGraph();
    } else if (step === 'plain') {
      live.stream?.getTracks().forEach((tr) => tr.stop());
      live.stream = await openMic(true);
      buildGraph();
    }
  } catch { /* the banner will offer Try again */ }
  const w = performance.now() / 1000;
  Object.assign(h, { fixing: false, ctMovedAt: w, soundAt: w, lastCt: -1 });
}

// Try again: runs inside the tap, so iPhone lets a new audio engine start.
async function restartMic() {
  const h = live.health;
  freshCtx();
  live.stream?.getTracks().forEach((tr) => tr.stop());
  h.fixing = true;
  try {
    live.stream = await openMic(h.fixes >= 2);
  } catch (err) {
    h.fixing = false;
    showHelp(micErrorText(err), 'bad', true);
    return;
  }
  if (ctx.state !== 'running') await ctx.resume().catch(() => {});
  buildGraph();
  Object.assign(live.health, newHealth(), { fixes: h.fixes });
  live.everVoiced = false;
}
$('mic-fix').onclick = () => restartMic();

let helpSig = '';
function showHelp(text, tone, button) {
  const sig = text ? text + tone + button : '';
  if (sig === helpSig) return;
  helpSig = sig;
  $('mic-help').hidden = !text;
  if (!text) return;
  $('mic-help').classList.toggle('bad', tone === 'bad');
  $('mic-help-text').textContent = text;
  $('mic-fix').hidden = !button;
}

function checkMic(w, rms, pitched) {
  const h = live.health;
  if (live.sample || h.fixing) return;
  h.level += (rms - h.level) * 0.2;
  $('mic-meter').style.width = `${Math.min(100, Math.round(Math.sqrt(h.level / 0.05) * 100))}%`;
  if (w - h.checkAt < 0.25) return;
  h.checkAt = w;
  const track = live.stream?.getAudioTracks()[0];
  const stalled = w - h.ctMovedAt;
  const silent = w - h.soundAt;
  const started = w - h.startAt;

  if (!track || track.readyState === 'ended') {
    return showHelp('The microphone turned off. A call, Siri or another app can take it. Tap Try again to turn it back on.', 'bad', true);
  }
  if (track.muted) {
    if (h.mutedAt < 0) h.mutedAt = w;
    if (w - h.mutedAt > 1) return showHelp('Another app is using the microphone right now, like a call, Voice Memos or Siri. Close it, then tap Try again.', 'bad', true);
  } else h.mutedAt = -1;

  if (stalled > 0.6) {
    // The phone paused the audio engine (it does this after calls, Siri, or switching apps).
    if (w - h.resumeAt > 1) { h.resumeAt = w; ctx.resume().catch(() => {}); }
    if (stalled > 2.5 && h.fixes < 1) { h.fixes++; autoFix('engine'); return; }
    if (stalled > 2.5) return showHelp('Your phone paused the audio. Tap Try again to wake the microphone.', 'bad', true);
    return;
  }
  if (silent > 2 && started > 2) {
    // The mic is on but sending pure digital silence: try a fresh engine, then normal voice processing.
    if (h.fixes < 1) { h.fixes++; autoFix('engine'); return; }
    if (h.fixes < 2) { h.fixes++; autoFix('plain'); return; }
    return showHelp('The microphone is on but sending only silence. Make sure no other app (a call, Voice Memos, Siri) is using it, then tap Try again.', 'bad', true);
  }
  if (!live.everVoiced && started > 4) {
    if (h.level < 0.003) return showHelp('The microphone hears almost nothing. Hold the phone closer or sing a little louder.', 'warn', false);
    return showHelp('I can hear sound, but not a clear note yet. Hum or sing one steady note.', 'warn', false);
  }
  showHelp('');
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible' && live.on && ctx && ctx.state !== 'running') ctx.resume().catch(() => {});
});

function micError(text) {
  const el = $('mic-err');
  el.hidden = false;
  el.textContent = text;
  if (embedded) {
    el.append(' ');
    const a = document.createElement('a');
    a.href = location.href.replace(/[?&]embed(=1)?/, '');
    a.target = '_blank';
    a.rel = 'noopener';
    a.textContent = 'Open it full screen';
    el.append(a);
  }
}

function stopListening() {
  cancelAnimationFrame(live.raf);
  live.on = false;
  live.stream?.getTracks().forEach((tr) => tr.stop());
  if (live.sample) { try { live.source.stop(); } catch { /* already stopped */ } }
  live.source?.disconnect();
  live.analyser?.disconnect();
  live.sink?.disconnect();
  live.stream = null;
  live.analyser = null;
  showHelp('');
  live.wake?.release?.().catch(() => {});
  live.wake = null;
  $('live').hidden = true;
  $('dock').hidden = true;
  $('start').hidden = false;
}

function resetNotes() {
  Object.assign(live, {
    t: [], midi: [], rms: [], archive: [], notes: [], keyInfo: { ready: false, needed: 6, heard: 0 }, key: null,
    pinned: null, tempo: null, tapped: 0, taps: [], curPc: null, lastVoiced: -1, shownNote: '', everVoiced: false,
  });
  $('tap-btn').classList.remove('on');
  $('now-note').textContent = '–';
  renderKey();
  renderTempo();
  renderChords(true);
  renderWheel();
}

function tick() {
  live.raf = requestAnimationFrame(tick);
  const ac = ctx;
  if (!live.analyser || !ac) return;
  const w = performance.now() / 1000;
  const h = live.health;
  // The note clock runs on the page's own timer, so it keeps going even if the phone pauses audio.
  const now = w - live.w0;
  if (h && ac.currentTime !== h.lastCt) { h.lastCt = ac.currentTime; h.ctMovedAt = w; }
  live.analyser.getFloatTimeDomainData(live.buf);
  let peak = 0;
  for (let i = 0; i < live.buf.length; i += 4) { const v = Math.abs(live.buf[i]); if (v > peak) peak = v; }
  if (h && peak > 1e-7) h.soundAt = w;
  const r = detectPitch(live.buf, ac.sampleRate);
  const fresh = !h || w - h.ctMovedAt < 0.3; // ignore a frozen buffer while audio is paused
  const g = live.gate(r);
  const voiced = fresh && g.voiced;
  if (h) checkMic(w, fresh ? r.rms : 0, g.pitched);
  const m = voiced ? freqToMidi(r.freq) : NaN;
  if (now > (live.t[live.t.length - 1] ?? -1) + 0.004) {
    live.t.push(now); live.midi.push(m); live.rms.push(r.rms);
    if (rec) { rec.t.push(now - rec.start); rec.midi.push(m); rec.rms.push(r.rms); }
  }
  if (voiced) { live.lastVoiced = now; live.everVoiced = true; }
  // Inner circle breathes with how loud you are, so you can see it hears you.
  live.level += (Math.min(1, Math.sqrt((fresh ? r.rms : 0) / 0.08)) - live.level) * 0.3;
  $('dial-level').style.transform = `scale(${(0.8 + live.level * 0.22).toFixed(3)})`;
  updateNow(now);
  if (now - live.lastRun > 0.2) { live.lastRun = now; analyzeLive(now); }
  drawRoll(now);
  if (rec) $('rec-label').textContent = fmtTime(now - rec.start);
  if (rec && now - rec.start > 300) stopRecording();
}

function tuneWords(cents) {
  const a = Math.abs(cents);
  if (a <= 10) return 'Right on the note';
  if (a <= 25) return cents < 0 ? 'A touch flat' : 'A touch sharp';
  return cents < 0 ? 'Flat: aim a little higher' : 'Sharp: aim a little lower';
}

function updateNow(now) {
  const recent = [];
  for (let i = live.t.length - 1; i >= 0 && now - live.t[i] < 0.12; i--) if (!Number.isNaN(live.midi[i])) recent.push(live.midi[i]);
  const el = $('now-note');
  const hero = el.closest('.hero');
  const shownKey = live.pinned || live.key;
  if (recent.length >= 2) {
    recent.sort((a, b) => a - b);
    const m = recent[recent.length >> 1];
    const n = Math.round(m);
    const cents = Math.round((m - n) * 100);
    const name = noteName(n, shownKey);
    const label = name.replace(/(-?\d+)$/, '<sub>$1</sub>');
    if (label !== live.shownNote) { el.innerHTML = label; live.shownNote = label; }
    el.classList.remove('faded');
    hero.classList.remove('quiet');
    hero.classList.toggle('intune', Math.abs(cents) <= 10);
    $('dial-needle').style.transform = `rotate(${Math.max(-50, Math.min(50, cents)) * 1.2}deg)`;
    $('now-sub').textContent = tuneWords(cents);
    const pc = pcOf(n);
    if (pc !== live.curPc) { live.curPc = pc; renderChords(); renderWheel(); }
  } else if (now - live.lastVoiced > 0.4) {
    el.classList.add('faded');
    hero.classList.add('quiet');
    hero.classList.remove('intune');
    $('now-sub').textContent = 'Listening…';
  }
}

function analyzeLive(now) {
  // Keep about a minute of frames; older notes are kept as finished notes.
  if (live.t.length && now - live.t[0] > 90) {
    const cutT = now - 60;
    const old = segmentNotes({ t: live.t, midi: live.midi, rms: live.rms });
    for (const n of old) if (n.end < cutT) live.archive.push(n);
    if (live.archive.length > 5000) live.archive = live.archive.slice(-5000);
    let i = 0;
    while (i < live.t.length && live.t[i] < cutT) i++;
    live.t = live.t.slice(i); live.midi = live.midi.slice(i); live.rms = live.rms.slice(i);
  }
  const lastArchived = live.archive.length ? live.archive[live.archive.length - 1].end : -1;
  const fresh = segmentNotes({ t: live.t, midi: live.midi, rms: live.rms }).filter((n) => n.start > lastArchived);
  live.notes = live.archive.concat(fresh);

  // Every note since Start over (or since the recording began) counts toward the key.
  const info = estimateKey(live.notes);
  const keyChanged = info.ready && !sameKey(info.best, live.key);
  const readyChanged = info.ready !== live.keyInfo.ready || info.heard !== live.keyInfo.heard || info.confidence !== live.keyInfo.confidence;
  live.keyInfo = info;
  if (info.ready) live.key = { tonic: info.best.tonic, mode: info.best.mode };
  if (keyChanged || readyChanged) { renderKey(); renderChords(); }

  const tempo = estimateTempo(live.notes.filter((n) => n.start > now - 20));
  if (!live.tempo || tempo.bpm !== live.tempo.bpm || tempo.confidence !== live.tempo.confidence) { live.tempo = tempo; renderTempo(); }
  renderWheel();
}

let wheelSig = '';
function renderWheel() {
  const key = live.pinned || live.key;
  const hist = histOf(live.notes);
  const sig = hist.map((v) => v.toFixed(1)).join() + (key ? key.tonic + key.mode : '') + live.curPc;
  if (sig === wheelSig) return;
  wheelSig = sig;
  drawWheel($('wheel'), hist, key, live.curPc);
}

function renderKey() {
  $('key-body').innerHTML = keyHtml(live.keyInfo, live.pinned);
  $('key-body').querySelectorAll('.key-top button').forEach((b) => {
    b.onclick = () => {
      const k = { tonic: Number(b.dataset.tonic), mode: b.dataset.mode };
      live.pinned = live.pinned && sameKey(live.pinned, k) ? null : k;
      if (live.pinned && live.key && sameKey(live.pinned, live.key)) live.pinned = null;
      renderKey(); renderChords(); renderWheel();
    };
  });
}

function renderTempo() {
  $('tempo-body').innerHTML = tempoHtml(live.tempo, live.tapped);
  const bpm = live.tapped || (live.tempo && live.tempo.bpm);
  const beat = $('beat');
  beat.classList.toggle('go', !!bpm);
  if (bpm) beat.style.setProperty('--period', `${(60 / bpm).toFixed(3)}s`);
}

function renderChords(clear) {
  const key = live.pinned || live.key;
  if (clear || !key) {
    $('chord-title').textContent = 'Chords that fit';
    $('chord-body').innerHTML = '<p class="waiting">These show up as soon as the key does.</p>';
    return;
  }
  $('chord-title').textContent = `Chords in ${keyName(key)}`;
  $('chord-body').innerHTML = chordGrid(key, live.curPc) + fitsLine(live.curPc, key);
  wireChordButtons($('chord-body'), key);
}

$('tap-btn').onclick = () => {
  const t = performance.now();
  if (live.taps.length && t - live.taps[live.taps.length - 1] > 2500) live.taps = [];
  live.taps.push(t);
  live.taps = live.taps.slice(-8);
  if (live.taps.length >= 4) {
    const gaps = live.taps.slice(1).map((x, i) => x - live.taps[i]);
    live.tapped = 60000 / (gaps.reduce((a, b) => a + b, 0) / gaps.length);
    $('tap-btn').classList.add('on');
  }
  renderTempo();
};

// ---------------------------------------------------------------- pitch roll

function sizeCanvas(c) {
  const dpr = window.devicePixelRatio || 1;
  const w = c.clientWidth, h = c.clientHeight;
  if (c.width !== Math.round(w * dpr) || c.height !== Math.round(h * dpr)) { c.width = Math.round(w * dpr); c.height = Math.round(h * dpr); }
  const g = c.getContext('2d');
  g.setTransform(dpr, 0, 0, dpr, 0, 0);
  return { g, w, h };
}

// Lanes, one per semitone, with the key's notes shaded and the home note marked.
function drawLanes(g, w, h, lo, span, key, labelW) {
  const row = h / span;
  const scale = key ? scalePcs(key) : null;
  g.font = '600 10px Outfit, system-ui, sans-serif';
  g.textBaseline = 'middle';
  for (let m = Math.floor(lo); m <= Math.ceil(lo + span); m++) {
    const y = h - (m - lo + 0.5) * row;
    const pc = pcOf(m);
    if (key && scale.includes(pc)) {
      g.fillStyle = pc === key.tonic ? 'rgba(94,234,212,0.13)' : 'rgba(167,139,250,0.06)';
      g.fillRect(labelW, y - row / 2, w - labelW, row);
    }
    g.fillStyle = pc === 0 ? 'rgba(255,255,255,0.09)' : 'rgba(255,255,255,0.035)';
    g.fillRect(labelW, y + row / 2 - 0.5, w - labelW, 1);
    if (row >= 11 || pc === 0 || (key && pc === key.tonic)) {
      g.fillStyle = key && pc === key.tonic ? '#5eead4' : key && !scale.includes(pc) ? '#4b4863' : '#a3a0bc';
      g.fillText(noteName(m, key), 8, y);
    }
  }
}

function drawRoll(now) {
  const { g, w, h } = sizeCanvas($('roll'));
  g.clearRect(0, 0, w, h);
  const key = live.pinned || live.key;
  // Follow the voice: centre on the recent pitches.
  const recent = [];
  for (let i = live.t.length - 1; i >= 0 && now - live.t[i] < 4; i -= 2) if (!Number.isNaN(live.midi[i])) recent.push(live.midi[i]);
  if (recent.length > 4) { recent.sort((a, b) => a - b); live.center += (recent[recent.length >> 1] - live.center) * 0.04; }
  const span = 15;
  const lo = live.center - span / 2;
  const labelW = 34, right = 26;
  drawLanes(g, w, h, lo, span, key, labelW);
  const x = (t) => labelW + (w - labelW - right) * (1 - (now - t) / WINDOW);
  const y = (m) => h - (m - lo + 0.5) * (h / span);

  // Notes it settled on
  g.fillStyle = 'rgba(167,139,250,0.22)';
  for (const n of live.notes) {
    if (n.end < now - WINDOW) continue;
    const x0 = Math.max(labelW, x(n.start)), x1 = x(n.end);
    const yy = y(n.midi), hh = Math.max(6, (h / span) * 0.7);
    g.beginPath();
    g.roundRect ? g.roundRect(x0, yy - hh / 2, Math.max(3, x1 - x0), hh, 4) : g.rect(x0, yy - hh / 2, Math.max(3, x1 - x0), hh);
    g.fill();
  }
  // Raw pitch line, glowing
  const grad = g.createLinearGradient(labelW, 0, w, 0);
  grad.addColorStop(0, 'rgba(167,139,250,0.15)');
  grad.addColorStop(0.6, '#a78bfa');
  grad.addColorStop(1, '#5eead4');
  g.strokeStyle = grad;
  g.shadowColor = 'rgba(167,139,250,0.8)';
  g.shadowBlur = 10;
  g.lineWidth = 3;
  g.lineJoin = g.lineCap = 'round';
  g.beginPath();
  let pen = false, lastT = -1, lastX = 0, lastY = 0;
  let i = live.t.length - 1;
  while (i > 0 && live.t[i] > now - WINDOW) i--;
  for (; i < live.t.length; i++) {
    const m = live.midi[i];
    if (Number.isNaN(m) || (pen && live.t[i] - lastT > 0.06)) { pen = false; if (Number.isNaN(m)) continue; }
    const px = x(live.t[i]), py = y(m);
    if (px < labelW) continue;
    if (!pen) { g.moveTo(px, py); pen = true; } else g.lineTo(px, py);
    lastT = live.t[i]; lastX = px; lastY = py;
  }
  g.stroke();
  g.shadowBlur = 0;
  if (now - live.lastVoiced < 0.15 && lastT > 0) {
    g.fillStyle = 'rgba(94,234,212,0.22)';
    g.beginPath(); g.arc(lastX, lastY, 13, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#5eead4';
    g.beginPath(); g.arc(lastX, lastY, 6, 0, Math.PI * 2); g.fill();
  }
}

// ---------------------------------------------------------------- recording

let rec = null;
function pickMime() {
  if (!window.MediaRecorder) return null;
  for (const m of ['audio/mp4', 'audio/webm;codecs=opus', 'audio/webm', 'audio/ogg;codecs=opus']) {
    if (MediaRecorder.isTypeSupported?.(m)) return m;
  }
  return '';
}

async function startRecording() {
  if (!live.on && !(await startListening())) return;
  const mime = pickMime();
  if (mime === null) { toast('This browser can\'t record audio.'); return; }
  let mr;
  try { mr = new MediaRecorder(live.stream, mime ? { mimeType: mime } : undefined); } catch { mr = new MediaRecorder(live.stream); }
  const chunks = [];
  mr.ondataavailable = (e) => { if (e.data && e.data.size) chunks.push(e.data); };
  // A new recording starts a fresh read of the key, like Start over.
  live.archive = []; live.t = []; live.midi = []; live.rms = [];
  resetNotes();
  rec = { mr, chunks, mime: mr.mimeType || mime || 'audio/webm', start: performance.now() / 1000 - live.w0, t: [], midi: [], rms: [] };
  mr.start();
  $('rec-btn').classList.add('on');
  $('rec-label').textContent = '0:00';
  toast('Recording. Tap the red button again to save it.');
}

function stopRecording() {
  if (!rec) return;
  const r = rec;
  rec = null;
  $('rec-btn').classList.remove('on');
  $('rec-label').textContent = 'Record';
  r.mr.onstop = () => finishClip(r);
  r.mr.stop();
}

$('rec-btn').onclick = () => (rec ? stopRecording() : startRecording());

async function finishClip(r) {
  const type = (r.mime || 'audio/webm').split(';')[0];
  const blob = new Blob(r.chunks, { type });
  const seconds = r.t.length ? r.t[r.t.length - 1] : 0;
  toast('Working out the key and tempo…');
  let analysis = null;
  try {
    const data = await blob.arrayBuffer();
    const audio = await decode(data);
    analysis = await analyzeInWorker(audio.getChannelData(0), audio.sampleRate);
  } catch {
    analysis = analyzeTrack({ t: r.t, midi: r.midi, rms: r.rms }, seconds); // what live mode heard
  }
  const when = new Date();
  const clip = {
    id: uid(),
    title: 'Hum · ' + when.toLocaleString(undefined, { weekday: 'short', hour: 'numeric', minute: '2-digit' }),
    recordedAt: when.toISOString(),
    seconds: +(analysis.duration || seconds).toFixed(1),
    mime: type,
    analysis,
    blob,
    synced: false,
  };
  await db.put(clip);
  updateCount();
  const parts = [analysis.key.tonic != null ? keyName(analysis.key) : null, analysis.tempo.bpm ? analysis.tempo.bpm + ' BPM' : null].filter(Boolean);
  toast(`Saved${parts.length ? ': ' + parts.join(', ') : ''}`, { label: 'Open', run: () => openClip(clip.id) });
  upload(clip).then(() => { if (view === 'clips') renderClips(); });
}

function decode(data) {
  const ac = audioCtx();
  return new Promise((resolve, reject) => {
    const p = ac.decodeAudioData(data, resolve, reject);
    if (p && p.then) p.then(resolve, reject);
  });
}

let worker = null;
function analyzeInWorker(samples, sampleRate) {
  return new Promise((resolve, reject) => {
    try {
      worker = worker || new Worker(new URL('./worker.js?v=5', import.meta.url), { type: 'module' });
    } catch (err) { reject(err); return; }
    const id = uid();
    const copy = new Float32Array(samples);
    const done = (e) => {
      if (e.data.id !== id) return;
      worker.removeEventListener('message', done);
      e.data.error ? reject(new Error(e.data.error)) : resolve(e.data.result);
    };
    worker.addEventListener('message', done);
    worker.onerror = (e) => reject(e);
    worker.postMessage({ id, samples: copy, sampleRate }, [copy.buffer]);
  });
}

$('start-btn').onclick = () => startListening(demo);
if (demo) {
  $('start-title').textContent = 'Tap to hear a demo';
  $('start-sub').textContent = 'This preview plays a recorded hum so you can see how it works. The real app listens to your mic.';
}
$('stop-btn').onclick = () => { if (rec) stopRecording(); stopListening(); };
$('reset-btn').onclick = () => { if (live.on) { live.archive = []; live.t = []; live.midi = []; live.rms = []; } resetNotes(); };
document.addEventListener('visibilitychange', () => { if (document.hidden && live.on && !rec) stopListening(); else if (!document.hidden) syncAll(); });

// ---------------------------------------------------------------- local storage (IndexedDB)

const db = (() => {
  // IndexedDB keeps clips on this device; if the browser blocks it, clips live in memory for this visit.
  const mem = new Map();
  let opening = null;
  const open = () => opening || (opening = new Promise((resolve) => {
    try {
      const req = indexedDB.open('hummingbird', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('clips', { keyPath: 'id' });
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
      req.onblocked = () => resolve(null);
    } catch { resolve(null); }
  }));
  const run = async (mode, fn, fallback) => {
    const d = await open();
    if (!d) return fallback();
    return new Promise((resolve, reject) => {
      const tx = d.transaction('clips', mode);
      const out = fn(tx.objectStore('clips'));
      tx.oncomplete = () => resolve(out && 'result' in out ? out.result : undefined);
      tx.onerror = () => reject(tx.error);
    });
  };
  return {
    all: () => run('readonly', (s) => s.getAll(), () => [...mem.values()]),
    get: (id) => run('readonly', (s) => s.get(id), () => mem.get(id)),
    put: (clip) => run('readwrite', (s) => s.put(clip), () => { mem.set(clip.id, clip); }),
    del: (id) => run('readwrite', (s) => s.delete(id), () => { mem.delete(id); }),
  };
})();

const store = {
  get(k) { try { return localStorage.getItem(k); } catch { return null; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { /* storage blocked */ } },
};
const pendingDeletes = () => { try { return JSON.parse(store.get('hummingbird-deletes') || '[]'); } catch { return []; } };
const setPendingDeletes = (ids) => store.set('hummingbird-deletes', JSON.stringify(ids));

// ---------------------------------------------------------------- sync with the Music Hub

let syncing = null;
function setSync(state, text) {
  const el = $('sync-line');
  el.className = 'sync ' + state;
  el.textContent = text;
}

function extForMime(m = '') {
  return m.includes('mp4') || m.includes('m4a') ? 'm4a' : m.includes('mpeg') || m.includes('mp3') ? 'mp3' : m.includes('wav') ? 'wav'
    : m.includes('aif') ? 'aiff' : m.includes('flac') ? 'flac' : m.includes('caf') ? 'caf' : m.includes('quicktime') ? 'mov' : m.includes('ogg') ? 'ogg' : 'webm';
}

async function upload(clip) {
  const form = new FormData();
  form.append('meta', JSON.stringify({ id: clip.id, title: clip.title, recordedAt: clip.recordedAt, seconds: clip.seconds, analysis: clip.analysis }));
  const ext = extForMime(clip.mime);
  if (clip.blob) form.append('audio', clip.blob, `clip.${ext}`);
  try {
    const r = await fetch(API, { method: 'POST', body: form });
    if (!r.ok) throw new Error(String(r.status));
    clip.synced = true;
    clip.dirty = false;
    await db.put(clip);
    return true;
  } catch {
    return false;
  }
}

function syncAll() {
  if (syncing) return syncing;
  syncing = (async () => {
    if (!$('sync-line').textContent) setSync('', 'Checking your Music Hub…');
    try {
      for (const id of pendingDeletes()) {
        const r = await fetch(`${API}/${encodeURIComponent(id)}`, { method: 'DELETE' });
        if (r.ok || r.status === 404) setPendingDeletes(pendingDeletes().filter((x) => x !== id));
      }
      const r = await fetch(API, { cache: 'no-store' });
      if (!r.ok) throw new Error(String(r.status));
      const remote = (await r.json()).clips || [];
      const gone = new Set(pendingDeletes());
      const local = new Map((await db.all()).map((c) => [c.id, c]));
      const remoteIds = new Set(remote.map((c) => c.id));
      for (const c of remote) {
        if (gone.has(c.id)) continue;
        const mine = local.get(c.id);
        if (!mine) await db.put({ id: c.id, title: c.title, recordedAt: c.recordedAt, seconds: c.seconds, mime: c.audioType, analysis: c.analysis, blob: null, synced: true });
        else if (mine.synced && !mine.dirty && mine.title !== c.title) { mine.title = c.title; await db.put(mine); }
      }
      let failed = 0;
      for (const c of local.values()) {
        if (!remoteIds.has(c.id)) {
          if (c.synced) await db.del(c.id); // deleted on another device
          else if (!(await upload(c))) failed++;
        } else if (c.dirty) {
          const p = await fetch(`${API}/${encodeURIComponent(c.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title: c.title }) });
          if (p.ok) { c.dirty = false; await db.put(c); } else failed++;
        }
      }
      setSync(failed ? 'off' : 'ok', failed ? 'Some clips haven\'t uploaded yet. I\'ll try again.' : 'Clips sync with your Music Hub, so they open on any device.');
    } catch {
      setSync('off', 'Can\'t reach your Music Hub right now. New clips stay on this device and upload when it\'s back.');
    }
    updateCount();
    if (view === 'clips') renderClips();
  })().finally(() => { syncing = null; });
  return syncing;
}
window.addEventListener('online', () => syncAll());

// ---------------------------------------------------------------- clips list

const shortKey = (k) => (k && k.tonic != null ? `${pcName(k.tonic, k)}${k.mode === 'minor' ? 'm' : ''}` : '');

async function updateCount() {
  const n = (await db.all()).length;
  $('clip-count').textContent = n ? String(n) : '';
}

function thumb(a) {
  const v = a?.line?.v || [];
  const vals = v.filter((x) => x != null);
  if (vals.length < 2) return '<svg viewBox="0 0 300 84" preserveAspectRatio="none"></svg>';
  const lo = Math.min(...vals) - 1, hi = Math.max(...vals) + 1;
  const runs = [];
  let cur = [];
  v.forEach((x, i) => {
    if (x == null) { if (cur.length > 1) runs.push(cur); cur = []; return; }
    cur.push(`${((i / (v.length - 1)) * 300).toFixed(1)},${(78 - ((x - lo) / (hi - lo)) * 72).toFixed(1)}`);
  });
  if (cur.length > 1) runs.push(cur);
  return `<svg viewBox="0 0 300 84" preserveAspectRatio="none">${runs.map((r) => `<polyline points="${r.join(' ')}" vector-effect="non-scaling-stroke"/>`).join('')}</svg>`;
}

async function renderClips() {
  const clips = (await db.all()).sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  $('clip-empty').hidden = clips.length > 0;
  $('clip-list').innerHTML = clips.map((c) => {
    const k = c.analysis?.key;
    const when = new Date(c.recordedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const tags = [k && k.tonic != null ? `<span class="tag key">${esc(keyName(k))}</span>` : '', c.analysis?.tempo?.bpm ? `<span class="tag">${c.analysis.tempo.bpm} BPM</span>` : ''].join('');
    return `<li><button class="clip" data-id="${esc(c.id)}">${thumb(c.analysis)}<div class="clip-info"><div class="clip-name">${esc(c.title)}</div>
      <div class="clip-sub">${when} · ${fmtTime(c.seconds || 0)}${c.synced ? '' : ' · <span class="local">On this device only</span>'}</div>
      <div class="clip-tags">${tags}</div></div></button></li>`;
  }).join('');
  $('clip-list').querySelectorAll('.clip').forEach((b) => { b.onclick = () => openClip(b.dataset.id); });
}

// ---------------------------------------------------------------- one clip

let open = null;
let objectUrl = null;

// ---------------------------------------------------------------- upload a file

const MAX_SECONDS = 600;
const EXT_TYPES = { m4a: 'audio/mp4', mp4: 'audio/mp4', mp3: 'audio/mpeg', wav: 'audio/wav', aif: 'audio/aiff', aiff: 'audio/aiff', caf: 'audio/x-caf', flac: 'audio/flac', ogg: 'audio/ogg', webm: 'audio/webm', mov: 'video/quicktime' };
const extOf = (name) => (name.match(/\.([a-z0-9]+)$/i)?.[1] || '').toLowerCase();

async function importFile(file) {
  if (!file) return;
  if (file.size > 150e6) { toast('That file is over 150 MB. Try a shorter one.'); return; }
  toast('Reading your file…', null, true);
  let audio;
  try {
    audio = await decode(await file.arrayBuffer());
  } catch {
    toast("I couldn't read that file. Try an audio file like M4A, MP3 or WAV.");
    return;
  }
  // Mix to one channel, and keep at most the first 10 minutes.
  const sr = audio.sampleRate;
  const len = Math.min(audio.length, MAX_SECONDS * sr);
  const mono = new Float32Array(len);
  for (let c = 0; c < audio.numberOfChannels; c++) {
    const d = audio.getChannelData(c);
    for (let i = 0; i < len; i++) mono[i] += d[i] / audio.numberOfChannels;
  }
  toast('Working out the key, tempo and chords…', null, true);
  let analysis;
  try { analysis = await analyzeInWorker(mono, sr); } catch { analysis = analyzeClip(mono, sr); }
  const when = new Date();
  const type = file.type || EXT_TYPES[extOf(file.name)] || 'audio/mp4';
  const clip = {
    id: uid(),
    title: file.name.replace(/\.[^.]+$/, '').slice(0, 80) || 'Upload',
    recordedAt: when.toISOString(),
    seconds: +(audio.length / sr).toFixed(1),
    mime: type,
    analysis,
    blob: new Blob([file], { type }),
    synced: false,
  };
  await db.put(clip);
  updateCount();
  await openClip(clip.id);
  $('toast').hidden = true;
  if (audio.length > len) toast('I read the first 10 minutes of that file.');
  else if (!analysis.notes?.length) toast("I couldn't find a clear melody in that file.");
  upload(clip).then(() => { if (view === 'clips') renderClips(); });
}

$('file-in').onchange = (e) => {
  const file = e.target.files && e.target.files[0];
  e.target.value = '';
  if (live.on) stopListening();
  importFile(file);
};
for (const id of ['upload-btn', 'upload-btn-2']) $(id).onclick = () => { audioCtx(); $('file-in').click(); };

// ---------------------------------------------------------------- MIDI for Ableton

async function saveFile(bytes, name, type) {
  const file = new File([bytes], name, { type });
  const touch = window.matchMedia?.('(pointer: coarse)').matches;
  if (touch && navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file], title: name }); return true; } catch (err) { if (err && err.name === 'AbortError') return false; }
  }
  const url = URL.createObjectURL(file);
  const a = document.createElement('a');
  a.href = url; a.download = name;
  document.body.append(a); a.click(); a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return true;
}

function clipFileName(clip, key) {
  const a = clip.analysis || {};
  const bits = [clip.title || 'Hummingbird', key ? keyName(key) : null, a.tempo?.bpm ? `${a.tempo.bpm} BPM` : null].filter(Boolean);
  return bits.join(' - ').replace(/[\\/:*?"<>|]+/g, '').replace(/\s+/g, ' ').trim();
}

// 16-bit WAV, which every audio app (Ableton included) can open.
function wavBytes(buf) {
  const ch = buf.numberOfChannels, sr = buf.sampleRate, n = buf.length;
  const out = new DataView(new ArrayBuffer(44 + n * ch * 2));
  const str = (o, t) => { for (let i = 0; i < t.length; i++) out.setUint8(o + i, t.charCodeAt(i)); };
  str(0, 'RIFF'); out.setUint32(4, 36 + n * ch * 2, true); str(8, 'WAVE'); str(12, 'fmt ');
  out.setUint32(16, 16, true); out.setUint16(20, 1, true); out.setUint16(22, ch, true); out.setUint32(24, sr, true);
  out.setUint32(28, sr * ch * 2, true); out.setUint16(32, ch * 2, true); out.setUint16(34, 16, true);
  str(36, 'data'); out.setUint32(40, n * ch * 2, true);
  const data = [];
  for (let c = 0; c < ch; c++) data.push(buf.getChannelData(c));
  let o = 44;
  for (let i = 0; i < n; i++) for (let c = 0; c < ch; c++) { const v = Math.max(-1, Math.min(1, data[c][i])); out.setInt16(o, v < 0 ? v * 0x8000 : v * 0x7fff, true); o += 2; }
  return new Uint8Array(out.buffer);
}

$('save-audio-btn').onclick = async () => {
  const clip = open;
  if (!clip) return;
  let blob = clip.blob;
  if (!blob) {
    toast('Getting the recording…', null, true);
    try {
      const r = await fetch(`${API}/${encodeURIComponent(clip.id)}/audio`);
      if (!r.ok) throw new Error(String(r.status));
      blob = await r.blob();
    } catch {
      toast("I couldn't get this recording. Check your connection and try again.");
      return;
    }
  }
  const a = clip.analysis || {};
  const key = clip.viewKey || (a.key && a.key.tonic != null ? { tonic: a.key.tonic, mode: a.key.mode } : null);
  const base = clipFileName(clip, key);
  const mime = blob.type || clip.mime || '';
  let ext = extForMime(mime);
  let bytes = blob, type = mime || 'audio/mp4';
  // Browser recordings in WebM or Ogg don't open in Ableton, so turn those into WAV.
  if (ext === 'webm' || ext === 'ogg') {
    try {
      toast('Getting the recording ready…', null, true);
      bytes = wavBytes(await decode(await blob.arrayBuffer()));
      ext = 'wav'; type = 'audio/wav';
    } catch { /* keep the original file */ }
  }
  if (await saveFile(bytes, `${base}.${ext}`, type)) toast('Recording saved.');
  else $('toast').hidden = true;
};

$('export-btn').onclick = async () => {
  if (!open) return;
  const a = open.analysis || {};
  const key = open.viewKey || (a.key && a.key.tonic != null ? { tonic: a.key.tonic, mode: a.key.mode } : null);
  const sketch = sketchFor(a, key);
  const bytes = buildMidi({ ...a, sketch }, key, { title: open.title });
  const name = clipFileName(open, key) + '.mid';
  if (await saveFile(bytes, name, 'audio/midi')) toast('MIDI saved. Drag it into Ableton: you get a Melody track and a Chords track.');
};

async function openClip(id) {
  const clip = await db.get(id);
  if (!clip) return;
  show('clip');
  open = clip;
  const a = clip.analysis || {};
  $('clip-title').value = clip.title;
  const when = new Date(clip.recordedAt).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
  $('clip-meta').textContent = `${when} · ${fmtTime(clip.seconds || 0)}${a.tuning ? ` · you sat ${Math.abs(a.tuning)}¢ ${a.tuning > 0 ? 'sharp' : 'flat'} of standard tuning` : ''}`;

  const audio = $('audio');
  if (objectUrl) URL.revokeObjectURL(objectUrl);
  objectUrl = clip.blob ? URL.createObjectURL(clip.blob) : null;
  audio.src = objectUrl || `${API}/${encodeURIComponent(clip.id)}/audio`;

  const key = a.key && a.key.tonic != null ? { tonic: a.key.tonic, mode: a.key.mode } : null;
  const info = key ? { ready: true, best: key, confidence: a.key.confidence, alts: a.key.alts, top: a.key.top, heard: a.notes?.length ?? 0 } : { ready: false, needed: a.key?.needed ?? 6, heard: a.notes?.length ?? 0 };
  let shown = key;
  const showKey = (k) => {
    shown = k;
    const pinned = k && key && !sameKey(k, key) ? k : null;
    $('clip-key').innerHTML = keyHtml(info, pinned, 'Not enough notes for a key');
    drawWheel($('clip-wheel'), histOf(a.notes || []), k, null);
    $('clip-key').querySelectorAll('.key-top button, .key-alt button').forEach((b) => {
      b.onclick = () => {
        let nk = { tonic: Number(b.dataset.tonic), mode: b.dataset.mode };
        if (shown && sameKey(shown, nk) && key && !sameKey(nk, key)) nk = key; // tap your pick again to go back
        showKey(nk); renderClipChords(nk, a); drawClipRoll();
      };
    });
  };
  showKey(key);
  $('clip-tempo').innerHTML = tempoHtml(a.tempo && a.tempo.bpm ? a.tempo : { needed: 1 });
  renderClipChords(key, a);
  drawClipRoll();
}

// The chord sketch in any key: the saved one for the key it was worked out in, a fresh one otherwise.
function sketchFor(a, key) {
  if (!key) return [];
  if (a.key && a.key.tonic === key.tonic && a.key.mode === key.mode && a.sketch) return a.sketch;
  const notes = (a.notes || []).map((n) => ({ start: n.s, end: n.e, midi: n.m }));
  return harmonize(notes, key, a.tempo && a.tempo.bpm ? a.tempo : null)
    .map((b) => ({ s: +b.start.toFixed(2), e: +b.end.toFixed(2), r: b.chord?.roman ?? null, held: b.held, half: !!b.half }));
}

function renderClipChords(key, a) {
  $('clip-sketch-card').hidden = !key;
  $('clip-chords-card').hidden = !key;
  open.viewKey = key;
  if (!key) return;
  const chords = keyChords(key);
  const byRoman = Object.fromEntries(chords.map((c) => [c.roman, c]));
  const sketch = sketchFor(a, key);
  if (sketch.length) {
    // Pair half-bar chords into one bar.
    const bars = [];
    for (let i = 0; i < sketch.length; i++) {
      const b = sketch[i];
      if (b.half && sketch[i + 1]?.half) { bars.push([b, sketch[i + 1]]); i++; } else bars.push([b]);
    }
    $('clip-sketch').innerHTML = `<div class="sketch">${bars.map((parts) => `<div class="bar-cell" data-s="${parts[0].s}" data-e="${parts[parts.length - 1].e}">${parts.map((p) => {
      const c = p.r ? byRoman[p.r] : null;
      return `<span><small>${esc(p.r || '–')}</small><strong>${esc(c ? c.name : '–')}</strong></span>`;
    }).join('')}</div>`).join('')}</div><p class="hint">${a.tempo?.bpm ? 'One chord per bar' : 'One chord every 2 seconds, since there\'s no clear beat'}. They light up as the clip plays. A starting point, not the only answer.</p>`;
  } else {
    $('clip-sketch').innerHTML = '<p class="hint">Not enough notes to sketch chords.</p>';
  }
  $('export-btn').hidden = !sketch.length && !(a.notes || []).length;
  $('clip-chords-title').textContent = `Chords in ${keyName(key)}`;
  $('clip-chords').innerHTML = chordGrid(key, null) + '<p class="hint">Tap a chord to hear it.</p>';
  wireChordButtons($('clip-chords'), key);
}

function drawClipRoll() {
  if (!open) return;
  const c = $('clip-roll');
  const { g, w, h } = sizeCanvas(c);
  g.clearRect(0, 0, w, h);
  const a = open.analysis || {};
  const notes = a.notes || [];
  const dur = Math.max(a.duration || open.seconds || 1, 0.5);
  const vals = (a.line?.v || []).filter((v) => v != null);
  const all = vals.concat(notes.map((n) => n.m));
  const lo0 = all.length ? Math.min(...all) - 1.5 : 50, hi0 = all.length ? Math.max(...all) + 1.5 : 62;
  const span = Math.max(8, hi0 - lo0);
  const lo = (lo0 + hi0) / 2 - span / 2;
  const key = open.viewKey || null;
  drawLanes(g, w, h, lo, span, key, 30);
  const x = (t) => 30 + (w - 34) * (t / dur);
  const y = (m) => h - (m - lo + 0.5) * (h / span);
  g.fillStyle = 'rgba(167,139,250,0.25)';
  for (const n of notes) { const hh = Math.max(4, (h / span) * 0.7); g.fillRect(x(n.s), y(n.m) - hh / 2, Math.max(2, x(n.e) - x(n.s)), hh); }
  if (a.line) {
    g.strokeStyle = '#a78bfa'; g.lineWidth = 2.5; g.lineJoin = g.lineCap = 'round';
    g.beginPath();
    let pen = false;
    a.line.v.forEach((v, i) => {
      if (v == null) { pen = false; return; }
      const px = x(a.line.t0 + i * a.line.step), py = y(v);
      if (!pen) { g.moveTo(px, py); pen = true; } else g.lineTo(px, py);
    });
    g.stroke();
  }
  const audio = $('audio');
  if (audio.currentTime > 0) {
    g.fillStyle = '#5eead4';
    g.fillRect(x(audio.currentTime) - 1, 0, 2, h);
  }
  document.querySelectorAll('.bar-cell').forEach((el) => {
    el.classList.toggle('now', !audio.paused && audio.currentTime >= +el.dataset.s && audio.currentTime < +el.dataset.e);
  });
}

const audioEl = $('audio');
let playRaf = 0;
const playIcon = '<svg viewBox="0 0 24 24"><path d="M8 5v14l11-7z"/></svg>';
const pauseIcon = '<svg viewBox="0 0 24 24"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>';
$('play-btn').onclick = () => { if (audioEl.paused) audioEl.play().catch(() => toast('Couldn\'t play this clip. Check the connection.')); else audioEl.pause(); };
audioEl.onplay = () => { $('play-btn').innerHTML = pauseIcon; const loop = () => { drawClipRoll(); playRaf = requestAnimationFrame(loop); }; loop(); };
audioEl.onpause = audioEl.onended = () => { $('play-btn').innerHTML = playIcon; cancelAnimationFrame(playRaf); drawClipRoll(); };
$('clip-roll').onclick = (e) => {
  if (!open) return;
  const r = e.currentTarget.getBoundingClientRect();
  const dur = open.analysis?.duration || open.seconds || 0;
  const t = Math.max(0, Math.min(dur, ((e.clientX - r.left - 30) / (r.width - 34)) * dur));
  try { audioEl.currentTime = t; } catch { /* not loaded yet */ }
  if (audioEl.paused) audioEl.play().catch(() => {});
};

$('clip-title').onchange = async () => {
  if (!open) return;
  const title = $('clip-title').value.trim() || open.title;
  $('clip-title').value = title;
  open.title = title;
  open.dirty = open.synced;
  await db.put(open);
  if (open.synced) {
    try {
      const r = await fetch(`${API}/${encodeURIComponent(open.id)}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ title }) });
      if (r.ok) { open.dirty = false; await db.put(open); }
    } catch { /* retried on next sync */ }
  }
};
$('clip-title').onkeydown = (e) => { if (e.key === 'Enter') e.currentTarget.blur(); };

let armedDelete = 0;
$('delete-btn').onclick = async () => {
  if (!open) return;
  const btn = $('delete-btn');
  if (Date.now() - armedDelete > 4000) {
    // Two taps instead of a pop-up, so it works inside the Music Hub frame too.
    armedDelete = Date.now();
    btn.textContent = 'Tap again to delete from every device';
    setTimeout(() => { if (Date.now() - armedDelete >= 4000) btn.textContent = 'Delete clip'; }, 4100);
    return;
  }
  armedDelete = 0;
  btn.textContent = 'Delete clip';
  const id = open.id;
  const wasSynced = open.synced;
  audioEl.pause();
  await db.del(id);
  if (wasSynced) {
    setPendingDeletes([...new Set([...pendingDeletes(), id])]);
    syncAll();
  }
  open = null;
  show('clips');
};
$('back-btn').onclick = () => show('clips');
window.addEventListener('resize', () => { if (view === 'clip') drawClipRoll(); });

// ---------------------------------------------------------------- start

updateCount();
renderKey();
renderTempo();
renderChords(true);
renderWheel();
syncAll();
if (location.hash === '#clips') show('clips');

// ---------------------------------------------------------------- install as an app

if ('serviceWorker' in navigator && location.protocol === 'https:' && !embedded) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* still works without it */ });
}
