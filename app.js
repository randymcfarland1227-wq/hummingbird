import {
  detectPitch, freqToMidi, segmentNotes, estimateKey, estimateTempo, keyChords, chordsForNote,
  scalePcs, keyName, noteName, pcName, analyzeTrack, midiToFreq,
} from './analysis.js?v=1';

// ---------------------------------------------------------------- setup

const HUB = ((() => { try { return localStorage.getItem('hummingbird-hub'); } catch { return null; } })() || 'https://my-music-hub.randymcfarland1227.workers.dev').replace(/\/$/, '');
const API = HUB + '/api/hum-clips';
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const uid = () => (crypto.randomUUID ? crypto.randomUUID() : 'c' + Date.now().toString(36) + Math.random().toString(36).slice(2, 10));
const embedded = new URLSearchParams(location.search).has('embed') || window.self !== window.top;
if (embedded) document.body.classList.add('embed');

const CONF = { strong: 'Strong', likely: 'Likely', unsure: 'Best guess' };
const TEMPO_CONF = { steady: 'Steady beat', rough: 'Rough estimate', loose: 'No clear beat yet' };
const fmtTime = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;
const sameKey = (a, b) => a && b && a.tonic === b.tonic && a.mode === b.mode;
const pcOf = (m) => ((Math.round(m) % 12) + 12) % 12;

let toastTimer = 0;
function toast(text, action) {
  const el = $('toast');
  el.innerHTML = esc(text) + (action ? ` <button>${esc(action.label)}</button>` : '');
  if (action) el.querySelector('button').onclick = () => { el.hidden = true; action.run(); };
  el.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.hidden = true; }, action ? 6000 : 3500);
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
function audioCtx() {
  if (!ctx) ctx = new (window.AudioContext || window.webkitAudioContext)();
  if (ctx.state === 'suspended') ctx.resume();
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
  return '<div class="chords">' + keyChords(key).map((c) =>
    `<button class="chord${fits.includes(c.roman) ? ' fit' : ''}" data-roman="${esc(c.roman)}" title="${esc(c.notes.join(' '))}"><small>${esc(c.roman)}</small><strong>${esc(c.name)}</strong></button>`,
  ).join('') + '</div>';
}

function wireChordButtons(container, key) {
  const chords = keyChords(key);
  container.querySelectorAll('.chord').forEach((b) => {
    b.onclick = () => { const c = chords.find((x) => x.roman === b.dataset.roman); if (c) playChord(c); };
  });
}

function fitsLine(pc, key) {
  if (pc == null) return '<p class="fits muted">Tap a chord to hear it.</p>';
  const name = pcName(pc, key);
  if (!scalePcs(key).includes(pc)) return `<p class="fits"><b>${esc(name)}</b> is outside ${esc(keyName(key))}, so treat it as a passing note.</p>`;
  const list = chordsForNote(pc, key).slice(0, 3).map((c) => `${esc(c.name)} <span class="muted">(${c.role === 'root' ? 'root' : 'the ' + c.role})</span>`);
  return `<p class="fits">Under <b>${esc(name)}</b>: ${list.join(' · ')}</p>`;
}

function keyHtml(info, pinned, needLabel) {
  if (!info.ready && !pinned) {
    const heard = Math.min(info.heard ?? 0, 6);
    const dots = Array.from({ length: 6 }, (_, i) => `<i class="${i < heard ? 'on' : ''}"></i>`).join('');
    const msg = info.needed ? (needLabel || `Hum ${info.needed} more note${info.needed === 1 ? '' : 's'}`) : 'Keep going';
    return `<div class="big muted">${esc(msg)}</div><div class="progress">${dots}</div>`;
  }
  const key = pinned || info.best;
  const pill = pinned ? '<span class="pill likely">Your pick</span>' : `<span class="pill ${info.confidence}">${CONF[info.confidence]}</span>`;
  let alt = '';
  const alts = pinned ? (info.best && !sameKey(info.best, pinned) ? [{ ...info.best, why: 'detected' }] : []) : (info.alts || []);
  if (alts.length) {
    alt = '<p class="alt">Could also be ' + alts.map((a) =>
      `<button data-tonic="${a.tonic}" data-mode="${a.mode}">${esc(keyName(a))}</button>${a.why === 'same notes' ? ' (same notes)' : ''}`).join(' or ') + '</p>';
  }
  return `<div class="big">${esc(keyName(key))}${pill}</div>${alt}`;
}

function tempoHtml(t, tapped) {
  if (tapped) return `<div class="big">${Math.round(tapped)} <small class="muted">BPM</small></div><p class="muted">Tapped</p>`;
  if (!t || !t.bpm) return `<div class="big muted">–</div><p class="muted">${t && t.needed ? 'Needs a few more notes' : 'Hum with a beat'}</p>`;
  const alt = t.alt ? ` · or ${t.alt}` : '';
  return `<div class="big">${t.bpm} <small class="muted">BPM</small></div><p class="muted">${TEMPO_CONF[t.confidence]}${alt}</p>`;
}

// ---------------------------------------------------------------- live listening

const WINDOW = 8; // seconds shown in the pitch roll
const live = {
  on: false, stream: null, source: null, analyser: null, sink: null, buf: null, raf: 0, wake: null,
  t0: 0, floor: 0.003, t: [], midi: [], rms: [], archive: [], notes: [],
  keyInfo: { ready: false, needed: 6, heard: 0 }, key: null, pinned: null, tempo: null,
  tapped: 0, taps: [], lastRun: 0, curPc: null, lastVoiced: -1, center: 52, shownNote: '',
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
      live.stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: false, noiseSuppression: false, autoGainControl: false },
      });
    } catch (err) {
      micError(err && err.name === 'NotAllowedError'
        ? 'Microphone access is off. Allow it for this site in your browser settings, then try again.'
        : 'Couldn\'t start the microphone.');
      return false;
    }
    if (ac.state !== 'running') await ac.resume().catch(() => {});
    live.source = ac.createMediaStreamSource(live.stream);
    live.sample = false;
  }
  live.analyser = ac.createAnalyser();
  live.analyser.fftSize = 2048;
  live.sink = ac.createGain();
  live.sink.gain.value = 0;
  live.source.connect(live.analyser);
  live.analyser.connect(live.sink).connect(ac.destination); // keeps Safari pulling audio through
  live.buf = new Float32Array(live.analyser.fftSize);
  live.on = true;
  live.t0 = ac.currentTime;
  resetNotes();
  $('start').hidden = true;
  $('live').hidden = false;
  $('sample-tag').hidden = !live.sample;
  try { live.wake = await navigator.wakeLock?.request('screen'); } catch { live.wake = null; }
  live.raf = requestAnimationFrame(tick);
  return true;
}

let sampleBuf = null;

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
  live.wake?.release?.().catch(() => {});
  live.wake = null;
  $('live').hidden = true;
  $('start').hidden = false;
}

function resetNotes() {
  Object.assign(live, {
    t: [], midi: [], rms: [], archive: [], notes: [], keyInfo: { ready: false, needed: 6, heard: 0 }, key: null,
    pinned: null, tempo: null, tapped: 0, taps: [], curPc: null, lastVoiced: -1, shownNote: '',
  });
  $('tap-btn').classList.remove('on');
  renderKey();
  renderTempo();
  renderChords(true);
  $('trail').innerHTML = '';
}

function tick() {
  live.raf = requestAnimationFrame(tick);
  const ac = ctx;
  live.analyser.getFloatTimeDomainData(live.buf);
  const r = detectPitch(live.buf, ac.sampleRate);
  const now = ac.currentTime - live.t0;
  // Follow the room's noise level: drops at once, creeps up slowly.
  live.floor = r.rms < live.floor ? r.rms * 0.5 + live.floor * 0.5 : Math.min(live.floor * 1.002, 0.02);
  const gate = Math.max(live.floor * 3, 0.006);
  const voiced = r.freq > 0 && r.rms > gate && r.aperiodicity < 0.3;
  const m = voiced ? freqToMidi(r.freq) : NaN;
  if (now > (live.t[live.t.length - 1] ?? -1) + 0.004) {
    live.t.push(now); live.midi.push(m); live.rms.push(r.rms);
    if (rec) { rec.t.push(now - rec.start); rec.midi.push(m); rec.rms.push(r.rms); }
  }
  if (voiced) live.lastVoiced = now;
  updateNow(now);
  if (now - live.lastRun > 0.2) { live.lastRun = now; analyzeLive(now); }
  drawRoll(now);
  if (rec) $('rec-label').textContent = `${fmtTime(now - rec.start)} · Save`;
  if (rec && now - rec.start > 300) stopRecording();
}

function updateNow(now) {
  const recent = [];
  for (let i = live.t.length - 1; i >= 0 && now - live.t[i] < 0.12; i--) if (!Number.isNaN(live.midi[i])) recent.push(live.midi[i]);
  const el = $('now-note');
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
    $('meter-dot').style.left = `${50 + Math.max(-50, Math.min(50, cents))}%`;
    $('meter-dot').style.opacity = 1;
    const hz = Math.round(midiToFreq(m));
    $('now-sub').textContent = Math.abs(cents) <= 10 ? `In tune · ${hz} Hz` : `${Math.abs(cents)}¢ ${cents > 0 ? 'sharp' : 'flat'} · ${hz} Hz`;
    const pc = pcOf(n);
    if (pc !== live.curPc) { live.curPc = pc; renderChords(); }
  } else if (now - live.lastVoiced > 0.4) {
    el.classList.add('faded');
    $('meter-dot').style.opacity = 0.2;
    $('now-sub').textContent = 'Listening…';
  }
}

function analyzeLive(now) {
  // Keep about a minute of frames; older notes are kept as finished notes.
  if (live.t.length && now - live.t[0] > 90) {
    const cutT = now - 60;
    const old = segmentNotes({ t: live.t, midi: live.midi, rms: live.rms });
    for (const n of old) if (n.end < cutT) live.archive.push(n);
    live.archive = live.archive.slice(-200);
    let i = 0;
    while (i < live.t.length && live.t[i] < cutT) i++;
    live.t = live.t.slice(i); live.midi = live.midi.slice(i); live.rms = live.rms.slice(i);
  }
  const lastArchived = live.archive.length ? live.archive[live.archive.length - 1].end : -1;
  const fresh = segmentNotes({ t: live.t, midi: live.midi, rms: live.rms }).filter((n) => n.start > lastArchived);
  live.notes = live.archive.concat(fresh);

  const info = estimateKey(live.notes.slice(-40));
  // Don't flip the key back and forth on a near tie.
  if (info.ready && live.key && !sameKey(info.best, live.key)) {
    const kept = info.keys.find((k) => sameKey(k, live.key));
    if (kept && info.best.score - kept.score < 0.03) info.best = kept;
  }
  const keyChanged = info.ready && !sameKey(info.best, live.key);
  const readyChanged = info.ready !== live.keyInfo.ready || info.heard !== live.keyInfo.heard || info.confidence !== live.keyInfo.confidence;
  live.keyInfo = info;
  if (info.ready) live.key = { tonic: info.best.tonic, mode: info.best.mode };
  if (keyChanged || readyChanged) { renderKey(); renderChords(); }

  const tempo = estimateTempo(live.notes.filter((n) => n.start > now - 20));
  if (!live.tempo || tempo.bpm !== live.tempo.bpm || tempo.confidence !== live.tempo.confidence) { live.tempo = tempo; renderTempo(); }
  renderTrail();
}

function renderTrail() {
  const key = live.pinned || live.key;
  const scale = key ? scalePcs(key) : null;
  const html = live.notes.slice(-14).map((n) => {
    const pc = pcOf(n.midi);
    const cls = !key ? '' : pc === key.tonic ? ' tonic' : scale.includes(pc) ? '' : ' out';
    return `<span class="chip${cls}">${noteName(n.midi, key).replace(/(-?\d+)$/, '<sub>$1</sub>')}</span>`;
  }).join('');
  const el = $('trail');
  if (el.dataset.html !== html) { el.innerHTML = html; el.dataset.html = html; el.scrollLeft = el.scrollWidth; }
}

function renderKey() {
  $('key-body').innerHTML = keyHtml(live.keyInfo, live.pinned);
  $('key-body').querySelectorAll('.alt button').forEach((b) => {
    b.onclick = () => {
      live.pinned = { tonic: Number(b.dataset.tonic), mode: b.dataset.mode };
      if (live.key && sameKey(live.pinned, live.key)) live.pinned = null;
      renderKey(); renderChords(); renderTrail();
    };
  });
}

function renderTempo() { $('tempo-body').innerHTML = tempoHtml(live.tempo, live.tapped); }

function renderChords(clear) {
  const key = live.pinned || live.key;
  if (clear || !key) {
    $('chord-title').textContent = 'Chords that fit';
    $('chord-body').innerHTML = '<p class="muted">They show up once the key does.</p>';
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
      g.fillStyle = pc === key.tonic ? 'rgba(124,58,237,0.13)' : 'rgba(17,18,20,0.035)';
      g.fillRect(labelW, y - row / 2, w - labelW, row);
    }
    g.fillStyle = pc === 0 ? '#e4e4e7' : '#f1f1f3';
    g.fillRect(labelW, y + row / 2 - 0.5, w - labelW, 1);
    if (row >= 11 || pc === 0 || (key && pc === key.tonic)) {
      g.fillStyle = key && pc === key.tonic ? '#5b21b6' : key && !scale.includes(pc) ? '#c4c4cc' : '#6b7280';
      g.fillText(noteName(m, key), 6, y);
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
  g.fillStyle = 'rgba(124,58,237,0.22)';
  for (const n of live.notes) {
    if (n.end < now - WINDOW) continue;
    const x0 = Math.max(labelW, x(n.start)), x1 = x(n.end);
    const yy = y(n.midi), hh = Math.max(6, (h / span) * 0.7);
    g.beginPath();
    g.roundRect ? g.roundRect(x0, yy - hh / 2, Math.max(3, x1 - x0), hh, 4) : g.rect(x0, yy - hh / 2, Math.max(3, x1 - x0), hh);
    g.fill();
  }
  // Raw pitch line
  g.strokeStyle = '#7c3aed';
  g.lineWidth = 2.5;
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
  if (now - live.lastVoiced < 0.15 && lastT > 0) {
    g.fillStyle = 'rgba(124,58,237,0.18)';
    g.beginPath(); g.arc(lastX, lastY, 11, 0, Math.PI * 2); g.fill();
    g.fillStyle = '#7c3aed';
    g.beginPath(); g.arc(lastX, lastY, 5, 0, Math.PI * 2); g.fill();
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
  rec = { mr, chunks, mime: mr.mimeType || mime || 'audio/webm', start: ctx.currentTime - live.t0, t: [], midi: [], rms: [] };
  mr.start();
  $('rec-btn').classList.add('on');
  $('rec-label').textContent = '0:00 · Save';
}

function stopRecording() {
  if (!rec) return;
  const r = rec;
  rec = null;
  $('rec-btn').classList.remove('on');
  $('rec-label').textContent = 'Record clip';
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
      worker = worker || new Worker(new URL('./worker.js?v=1', import.meta.url), { type: 'module' });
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

$('start-btn').onclick = () => startListening();
$('sample-btn').onclick = () => startListening(true);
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

async function upload(clip) {
  const form = new FormData();
  form.append('meta', JSON.stringify({ id: clip.id, title: clip.title, recordedAt: clip.recordedAt, seconds: clip.seconds, analysis: clip.analysis }));
  const ext = clip.mime.includes('mp4') ? 'm4a' : clip.mime.includes('ogg') ? 'ogg' : 'webm';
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

async function renderClips() {
  const clips = (await db.all()).sort((a, b) => b.recordedAt.localeCompare(a.recordedAt));
  $('clip-empty').hidden = clips.length > 0;
  $('clip-list').innerHTML = clips.map((c) => {
    const k = c.analysis?.key;
    const when = new Date(c.recordedAt).toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
    const tags = [k && k.tonic != null ? `<span class="tag key">${esc(shortKey(k))}</span>` : '', c.analysis?.tempo?.bpm ? `<span class="tag">${c.analysis.tempo.bpm} BPM</span>` : ''].join('');
    return `<li><button class="clip" data-id="${esc(c.id)}"><div class="clip-main"><div class="clip-name">${esc(c.title)}</div>
      <div class="clip-sub">${when} · ${fmtTime(c.seconds || 0)}${c.synced ? '' : ' · <span class="local">On this device only</span>'}</div></div>
      <div class="clip-tags">${tags}</div></button></li>`;
  }).join('');
  $('clip-list').querySelectorAll('.clip').forEach((b) => { b.onclick = () => openClip(b.dataset.id); });
}

// ---------------------------------------------------------------- one clip

let open = null;
let objectUrl = null;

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
  const info = key ? { ready: true, best: key, confidence: a.key.confidence, alts: a.key.alts } : { ready: false, needed: a.key?.needed ?? 6, heard: a.notes?.length ?? 0 };
  $('clip-key').innerHTML = keyHtml(info, null, 'Not enough notes for a key');
  $('clip-key').querySelectorAll('.alt button').forEach((b) => {
    b.onclick = () => { renderClipChords({ tonic: Number(b.dataset.tonic), mode: b.dataset.mode }, a); drawClipRoll(); };
  });
  $('clip-tempo').innerHTML = tempoHtml(a.tempo && a.tempo.bpm ? a.tempo : { needed: 1 });
  renderClipChords(key, a);
  drawClipRoll();
}

function renderClipChords(key, a) {
  const notesEl = $('clip-notes');
  const scale = key ? scalePcs(key) : null;
  notesEl.innerHTML = (a.notes || []).map((n) => {
    const pc = pcOf(n.m);
    const cls = !key ? '' : pc === key.tonic ? ' tonic' : scale.includes(pc) ? '' : ' out';
    return `<span class="chip${cls}">${noteName(n.m, key).replace(/(-?\d+)$/, '<sub>$1</sub>')}</span>`;
  }).join('') || '<p class="muted">No clear notes in this one.</p>';

  $('clip-sketch-card').hidden = !key;
  $('clip-chords-card').hidden = !key;
  open.viewKey = key;
  if (!key) return;
  const chords = keyChords(key);
  const byRoman = Object.fromEntries(chords.map((c) => [c.roman, c]));
  const sketchKeyMatches = a.key && a.key.tonic === key.tonic && a.key.mode === key.mode;
  if (sketchKeyMatches) {
    // Pair half-bar chords into one bar.
    const bars = [];
    for (let i = 0; i < (a.sketch || []).length; i++) {
      const b = a.sketch[i];
      if (b.half && a.sketch[i + 1]?.half) { bars.push([b, a.sketch[i + 1]]); i++; } else bars.push([b]);
    }
    $('clip-sketch').innerHTML = `<div class="sketch">${bars.map((parts) => `<div class="bar-cell" data-s="${parts[0].s}" data-e="${parts[parts.length - 1].e}">${parts.map((p) => {
      const c = p.r ? byRoman[p.r] : null;
      return `<span><small>${esc(p.r || '–')}</small><strong>${esc(c ? c.name : '–')}</strong></span>`;
    }).join('')}</div>`).join('')}</div><p class="muted" style="margin-top:8px">${a.tempo?.bpm ? 'One chord per bar' : 'One chord every 2 seconds, since there\'s no clear beat'}. A starting point to play under it.</p>`;
  } else {
    $('clip-sketch').innerHTML = `<p class="muted">The sketch was worked out in ${esc(keyName(a.key))}. Tap ${esc(keyName(a.key))} above to see it again.</p>`;
  }
  $('clip-chords-title').textContent = `Chords in ${keyName(key)}`;
  $('clip-chords').innerHTML = chordGrid(key, null) + '<p class="fits muted">Tap a chord to hear it.</p>';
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
  g.fillStyle = 'rgba(124,58,237,0.22)';
  for (const n of notes) { const hh = Math.max(4, (h / span) * 0.7); g.fillRect(x(n.s), y(n.m) - hh / 2, Math.max(2, x(n.e) - x(n.s)), hh); }
  if (a.line) {
    g.strokeStyle = '#7c3aed'; g.lineWidth = 2; g.lineJoin = g.lineCap = 'round';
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
    g.fillStyle = '#111214';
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
syncAll();
if (location.hash === '#clips') show('clips');

// ---------------------------------------------------------------- install as an app

if ('serviceWorker' in navigator && location.protocol === 'https:' && !embedded) {
  navigator.serviceWorker.register('sw.js').catch(() => { /* still works without it */ });
}
