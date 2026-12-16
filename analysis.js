// Hummingbird analysis: pitch (YIN), note segmentation, key (Krumhansl-style profiles),
// chords that fit, and tempo from note onsets. No DOM here, so the same code runs in
// the browser and in the Node tests.

export const SHARPS = ['C', 'C♯', 'D', 'D♯', 'E', 'F', 'F♯', 'G', 'G♯', 'A', 'A♯', 'B'];
export const FLATS = ['C', 'D♭', 'D', 'E♭', 'E', 'F', 'G♭', 'G', 'A♭', 'A', 'B♭', 'B'];

export const freqToMidi = (f) => 69 + 12 * Math.log2(f / 440);
export const midiToFreq = (m) => 440 * 2 ** ((m - 69) / 12);
const pcOf = (m) => ((Math.round(m) % 12) + 12) % 12;

// ---------------------------------------------------------------- pitch

// Halve the rate with a small low-pass, so YIN does a quarter of the work.
export function decimate2(x) {
  const out = new Float32Array(x.length >> 1);
  for (let i = 0; i < out.length; i++) {
    const j = i * 2;
    out[i] = 0.25 * (x[j - 1] ?? x[j]) + 0.5 * x[j] + 0.25 * (x[j + 1] ?? x[j]);
  }
  return out;
}

const scratch = { d: new Float32Array(0) };

// YIN (de Cheveigné & Kawahara 2002). Returns { freq, aperiodicity, rms }; freq is 0 when unvoiced.
export function detectPitch(frame, sampleRate, { fmin = 65, fmax = 1100, threshold = 0.15 } = {}) {
  let x = frame;
  let rate = sampleRate;
  if (rate > 32000) { x = decimate2(x); rate /= 2; }
  const n = x.length;
  let sum = 0;
  for (let i = 0; i < n; i++) sum += x[i] * x[i];
  const rms = Math.sqrt(sum / n);
  const tauMax = Math.min(Math.floor(rate / fmin), Math.floor(n / 2));
  const tauMin = Math.max(2, Math.floor(rate / fmax));
  const w = n - tauMax;
  if (scratch.d.length < tauMax + 1) scratch.d = new Float32Array(tauMax + 1);
  const d = scratch.d;
  d[0] = 1;
  let running = 0;
  for (let tau = 1; tau <= tauMax; tau++) {
    let s = 0;
    for (let j = 0; j < w; j++) { const v = x[j] - x[j + tau]; s += v * v; }
    running += s;
    d[tau] = running > 0 ? (s * tau) / running : 1;
  }
  let tau = -1;
  for (let t = tauMin; t <= tauMax; t++) {
    if (d[t] < threshold) {
      while (t + 1 <= tauMax && d[t + 1] < d[t]) t++;
      tau = t;
      break;
    }
  }
  if (tau < 0) {
    let best = tauMin;
    for (let t = tauMin; t <= tauMax; t++) if (d[t] < d[best]) best = t;
    if (d[best] > 0.35) return { freq: 0, aperiodicity: d[best], rms };
    tau = best;
  }
  let refined = tau;
  if (tau > 1 && tau < tauMax) {
    const a = d[tau - 1], b = d[tau], c = d[tau + 1];
    const den = a - 2 * b + c;
    if (den > 0) refined = tau + (0.5 * (a - c)) / den;
  }
  return { freq: rate / refined, aperiodicity: d[tau], rms };
}

// Pitch track of a whole recording: one frame every ~11 ms.
export function trackPitch(samples, sampleRate) {
  let x = samples;
  let rate = sampleRate;
  while (rate > 32000) { x = decimate2(x); rate /= 2; }
  const size = rate > 20000 ? 1024 : 512;
  const hop = Math.round(rate * 0.0107);
  const t = [], hz = [], rms = [], aper = [];
  for (let at = 0; at + size <= x.length; at += hop) {
    const r = detectPitch(x.subarray(at, at + size), rate);
    t.push((at + size / 2) / rate);
    hz.push(r.freq);
    rms.push(r.rms);
    aper.push(r.aperiodicity);
  }
  return gateTrack({ t, hz, rms, aper });
}

// Mark quiet or noisy frames unvoiced. Works on a finished track (live mode gates as it goes).
export function gateTrack(track) {
  const sorted = [...track.rms].sort((a, b) => a - b);
  const floor = sorted[Math.floor(sorted.length * 0.1)] ?? 0;
  const peak = sorted[Math.floor(sorted.length * 0.98)] ?? 0;
  // A clip with no silence in it has a high "floor", so never ask for more than a quarter of the peak.
  const gate = Math.max(Math.min(floor * 2.5, peak * 0.25), peak * 0.05, 0.003);
  const midi = track.hz.map((f, i) => (f > 0 && track.rms[i] >= gate && track.aper[i] < 0.3 ? freqToMidi(f) : NaN));
  return { ...track, midi, gate };
}

// ---------------------------------------------------------------- notes

function median(values) {
  if (!values.length) return NaN;
  const s = [...values].sort((a, b) => a - b);
  const m = s.length >> 1;
  return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2;
}

// Remove one-frame octave slips and outliers with a short median.
function smooth(midi) {
  const out = midi.slice();
  for (let i = 0; i < midi.length; i++) {
    if (Number.isNaN(midi[i])) continue;
    const win = [];
    for (let k = i - 2; k <= i + 2; k++) if (k >= 0 && k < midi.length && !Number.isNaN(midi[k])) win.push(midi[k]);
    const m = median(win);
    if (Math.abs(midi[i] - m) > 1) out[i] = m;
  }
  return out;
}

// Turn a pitch track ({ t, midi, rms }) into notes: { start, end, pitch, midi, cents, level }.
export function segmentNotes(track, { minNote = 0.09, gapEnd = 0.06, changeHold = 0.05 } = {}) {
  const { t, rms } = track;
  const midi = smooth(track.midi);
  const frame = t.length > 1 ? (t[t.length - 1] - t[0]) / (t.length - 1) : 0.0107;
  const segs = [];
  let seg = null;
  let lastVoiced = -1;
  let pending = -1;
  let peak = 0;
  let dip = -1;

  const close = (endIdx) => {
    if (seg && endIdx >= seg.from) segs.push({ from: seg.from, to: endIdx, rearticulated: seg.rearticulated });
    seg = null; pending = -1; dip = -1; peak = 0;
  };
  const open = (i, rearticulated = false) => { seg = { from: i, rearticulated }; pending = -1; dip = -1; peak = rms[i]; };

  for (let i = 0; i < midi.length; i++) {
    const m = midi[i];
    if (Number.isNaN(m)) {
      if (seg && lastVoiced >= 0 && t[i] - t[lastVoiced] >= gapEnd) close(lastVoiced);
      continue;
    }
    if (!seg) { open(i); lastVoiced = i; continue; }

    // Same pitch sung again ("mm-mm"): the level dips, then comes back.
    if (rms[i] > peak) peak = rms[i];
    if (dip < 0 && rms[i] < peak * 0.45) dip = i;
    else if (dip >= 0) {
      if (rms[i] < rms[dip]) dip = i;
      if (rms[i] > rms[dip] * 2.2 && rms[i] > peak * 0.6) {
        const at = dip;
        close(at - 1);
        open(at, true);
        lastVoiced = i;
        continue;
      }
    }

    const recent = [];
    const stop = pending >= 0 ? pending : i;
    for (let k = Math.max(seg.from, stop - 8); k < stop; k++) if (!Number.isNaN(midi[k])) recent.push(midi[k]);
    const ref = recent.length ? median(recent) : m;
    if (Math.abs(m - ref) > 0.6) {
      if (pending < 0) pending = i;
      else if (t[i] - t[pending] >= changeHold) {
        const tail = [];
        for (let k = pending; k <= i; k++) if (!Number.isNaN(midi[k])) tail.push(midi[k]);
        const tm = median(tail);
        if (tail.every((v) => Math.abs(v - tm) < 0.7)) {
          const startNew = pending;
          close(pending - 1);
          open(startNew);
        } else {
          pending = i; // still sliding: wait for it to settle
        }
      }
    } else {
      pending = -1;
    }
    lastVoiced = i;
  }
  if (seg) close(lastVoiced);

  const notes = [];
  for (const s of segs) {
    const start = t[s.from] - frame / 2;
    const end = t[s.to] + frame / 2;
    const dur = end - start;
    if (dur < minNote) continue;
    const skip = Math.min(dur * 0.25, 0.06);
    const vals = [];
    let level = 0, count = 0;
    for (let k = s.from; k <= s.to; k++) {
      if (Number.isNaN(midi[k])) continue;
      level += rms[k]; count++;
      if (t[k] - start >= skip && end - t[k] >= dur * 0.1) vals.push(midi[k]);
    }
    const pitch = median(vals.length ? vals : midi.slice(s.from, s.to + 1).filter((v) => !Number.isNaN(v)));
    if (Number.isNaN(pitch)) continue;
    notes.push({ start, end, pitch, rearticulated: s.rearticulated, level: level / Math.max(1, count) });
  }
  return finishNotes(notes);
}

// Round to semitones after allowing for a singer who sits a bit sharp or flat overall.
export function finishNotes(raw) {
  let sx = 0, sy = 0, total = 0;
  for (const n of raw) {
    const w = n.end - n.start;
    const frac = n.pitch - Math.round(n.pitch);
    sx += w * Math.cos(2 * Math.PI * frac);
    sy += w * Math.sin(2 * Math.PI * frac);
    total += w;
  }
  let tuning = raw.length >= 6 && total > 0 ? Math.atan2(sy, sx) / (2 * Math.PI) : 0;
  if (Math.abs(tuning) < 0.12) tuning = 0;
  const notes = raw.map((n) => {
    const midi = Math.round(n.pitch - tuning);
    return { ...n, midi, cents: Math.round((n.pitch - midi) * 100) };
  });
  // Join pieces that came out as the same note with no real break between them.
  const merged = [];
  for (const n of notes) {
    const prev = merged[merged.length - 1];
    if (prev && prev.midi === n.midi && !n.rearticulated && n.start - prev.end < 0.04) {
      prev.end = n.end;
    } else merged.push({ ...n });
  }
  merged.tuning = tuning;
  return merged;
}

// ---------------------------------------------------------------- key

const KK_MAJ = [6.35, 2.23, 3.48, 2.33, 4.38, 4.09, 2.52, 5.19, 2.39, 3.66, 2.29, 2.88];
const KK_MIN = [6.33, 2.68, 3.52, 5.38, 2.6, 3.53, 2.54, 4.75, 3.98, 2.69, 3.34, 3.17];
const AE_MAJ = [17.7661, 0.145624, 14.9265, 0.160186, 19.8049, 11.3587, 0.291248, 22.062, 0.145624, 8.15494, 0.232998, 4.95122];
const AE_MIN = [18.2648, 0.737619, 14.0499, 16.8599, 0.702494, 14.4362, 0.702494, 18.6161, 4.56621, 1.93186, 7.37619, 1.75623];

function pearson(a, b) {
  const n = a.length;
  let ma = 0, mb = 0;
  for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
  ma /= n; mb /= n;
  let num = 0, da = 0, db = 0;
  for (let i = 0; i < n; i++) { const x = a[i] - ma, y = b[i] - mb; num += x * y; da += x * x; db += y * y; }
  return da && db ? num / Math.sqrt(da * db) : 0;
}

const FLAT_MAJOR = new Set([5, 10, 3, 8, 1]); // F, B♭, E♭, A♭, D♭
const FLAT_MINOR = new Set([2, 7, 0, 5, 10, 3]); // D, G, C, F, B♭, E♭ minor

export function usesFlats(key) {
  if (!key) return false;
  return key.mode === 'major' ? FLAT_MAJOR.has(key.tonic) : FLAT_MINOR.has(key.tonic);
}
export function pcName(pc, key) { return (usesFlats(key) ? FLATS : SHARPS)[((pc % 12) + 12) % 12]; }
export function noteName(midi, key) { return pcName(pcOf(midi), key) + (Math.floor(Math.round(midi) / 12) - 1); }
export function keyName(key) {
  if (!key) return '';
  const names = key.mode === 'major' ? (FLAT_MAJOR.has(key.tonic) ? FLATS : SHARPS) : (FLAT_MINOR.has(key.tonic) ? FLATS : SHARPS);
  return `${names[key.tonic]} ${key.mode}`;
}

export const KEY_MIN_NOTES = 8;
export const KEY_MIN_PCS = 5;

// Rank all 24 keys against the notes heard so far.
// How sharply a lead in score turns into a lead in likelihood (tuned on sung test melodies).
export const KEY_TEMP = 15;

export function estimateKey(notes, temp = KEY_TEMP) {
  const pcs = new Set(notes.map((n) => pcOf(n.midi)));
  const needNotes = Math.max(0, KEY_MIN_NOTES - notes.length);
  const needPcs = Math.max(0, KEY_MIN_PCS - pcs.size);
  if (needNotes || needPcs) return { ready: false, needed: Math.max(needNotes, needPcs), heard: notes.length };

  const h = new Array(12).fill(0);
  notes.forEach((n, i) => {
    const dur = n.end - n.start;
    // Quick notes in a run or a slide say little about the key; held notes say a lot.
    let w = (Math.min(dur, 1.2) + 0.1) * (dur < 0.14 ? 0.35 : 1);
    const next = notes[i + 1];
    if (!next || next.start - n.end > 0.35) w *= 1.5; // phrase endings tend to land on home notes
    if (i === 0) w *= 1.2;
    h[pcOf(n.midi)] += w;
  });

  const keys = [];
  for (let tonic = 0; tonic < 12; tonic++) {
    for (const mode of ['major', 'minor']) {
      const kk = mode === 'major' ? KK_MAJ : KK_MIN;
      const ae = mode === 'major' ? AE_MAJ : AE_MIN;
      const rot = (p) => p.map((_, i) => p[(i - tonic + 12) % 12]);
      const score = 0.5 * pearson(h, rot(kk)) + 0.5 * pearson(h, rot(ae));
      keys.push({ tonic, mode, score });
    }
  }
  keys.sort((a, b) => b.score - a.score);
  let best = keys[0];
  let relative = keys.find((k) => k !== best && k.mode !== best.mode && k.tonic === (best.mode === 'major' ? (best.tonic + 9) % 12 : (best.tonic + 3) % 12));
  // A major key and its relative minor share every note, so the profiles can't really tell them
  // apart. Where they're close, go by where the phrases come to rest: that's the home note.
  if (best.score - relative.score < 0.12) {
    const rest = new Array(12).fill(0);
    notes.forEach((n, i) => {
      const next = notes[i + 1];
      const dur = Math.min(n.end - n.start, 1.5);
      if (!next || next.start - n.end > 0.35) rest[pcOf(n.midi)] += 1 + dur; // phrase ending
      if (i === 0) rest[pcOf(n.midi)] += 0.5;
    });
    if (rest[relative.tonic] > rest[best.tonic] * 1.25) {
      keys.splice(keys.indexOf(relative), 1);
      keys.unshift(relative);
      // The phrase endings outvote the profiles, so the two trade places, scores included.
      [best.score, relative.score] = [relative.score, best.score];
      [best, relative] = [relative, best];
      keys.sort((a, b) => b.score - a.score);
    }
  }
  const rival = keys.find((k) => k !== best && k !== relative);
  const gap = best.score - rival.score;
  const relGap = best.score - relative.score;
  let confidence = 'unsure';
  if (best.score > 0.7 && gap > 0.12 && notes.length >= 10) confidence = 'strong';
  else if (best.score > 0.55 && gap > 0.07 && notes.length >= 8) confidence = 'likely';
  const alts = [];
  if (relGap < 0.08) alts.push({ ...relative, why: 'same notes' });
  for (const k of keys.slice(1)) {
    if (alts.length >= 2) break;
    if (k === relative || best.score - k.score > 0.1) continue;
    alts.push({ ...k, why: 'close' });
  }
  // Likelihood of each key: a softmax over the scores.
  const top = keys[0].score;
  const ex = keys.map((k) => Math.exp((k.score - top) * temp));
  const sum = ex.reduce((a, b) => a + b, 0);
  keys.forEach((k, i) => { k.p = ex[i] / sum; });
  const ranked = keys.slice(0, 5).map((k) => ({ tonic: k.tonic, mode: k.mode, p: k.p }));
  return { ready: true, best, confidence, alts, keys: keys.slice(0, 6), top: ranked, heard: notes.length, histogram: h };
}

// ---------------------------------------------------------------- chords

const MAJOR_DEG = [0, 2, 4, 5, 7, 9, 11];
const MAJOR_Q = ['maj', 'min', 'min', 'maj', 'maj', 'min', 'dim'];
const MAJOR_RN = ['I', 'ii', 'iii', 'IV', 'V', 'vi', 'vii°'];
const MAJOR_RANK = [1, 5, 6, 2, 3, 4, 7];
const MINOR_DEG = [0, 2, 3, 5, 7, 8, 10];
const MINOR_Q = ['min', 'dim', 'maj', 'min', 'maj', 'maj', 'maj'];
const MINOR_RN = ['i', 'ii°', 'III', 'iv', 'V', 'VI', 'VII'];
const MINOR_RANK = [1, 7, 5, 2, 3, 4, 6];
const INTERVALS = { maj: [0, 4, 7], min: [0, 3, 7], dim: [0, 3, 6] };
const SUFFIX = { maj: '', min: 'm', dim: '°' };

export function scalePcs(key) {
  return (key.mode === 'major' ? MAJOR_DEG : MINOR_DEG).map((d) => (key.tonic + d) % 12);
}

export function keyChords(key) {
  const major = key.mode === 'major';
  const deg = major ? MAJOR_DEG : MINOR_DEG;
  return deg.map((d, i) => {
    const quality = (major ? MAJOR_Q : MINOR_Q)[i];
    const root = (key.tonic + d) % 12;
    const pcs = INTERVALS[quality].map((iv) => (root + iv) % 12);
    // In a minor key the V chord borrows its raised third (harmonic minor), so spell it that way.
    return {
      roman: (major ? MAJOR_RN : MINOR_RN)[i],
      rank: (major ? MAJOR_RANK : MINOR_RANK)[i],
      root, quality, pcs,
      name: pcName(root, key) + SUFFIX[quality],
      notes: pcs.map((p) => pcName(p, key)),
    };
  });
}

// Chords in the key that contain this pitch class, most useful first.
export function chordsForNote(pc, key) {
  const roles = ['root', '3rd', '5th'];
  return keyChords(key)
    .filter((c) => c.pcs.includes(pc))
    .map((c) => ({ ...c, role: roles[c.pcs.indexOf(pc)] }))
    .sort((a, b) => a.rank - b.rank);
}

// One chord per bar (or per 2-second stretch when there's no steady beat).
export function harmonize(notes, key, tempo) {
  if (!notes.length || !key) return [];
  const chords = keyChords(key);
  const first = notes[0].start;
  const last = notes[notes.length - 1].end;
  let bounds = [];
  if (tempo && tempo.bpm && tempo.confidence !== 'none') {
    const beat = 60 / tempo.bpm;
    const bar = beat * 4;
    // Bars start at the first note (a pickup note just shifts the sketch by a beat).
    const bestOffset = Math.round((first - tempo.phase) / beat);
    let s = tempo.phase + bestOffset * beat;
    while (s > first + 0.05) s -= bar;
    while (s + bar <= first) s += bar;
    for (; s < last; s += bar) bounds.push([s, s + bar]);
  } else {
    for (let s = first; s < last; s += 2) bounds.push([s, Math.min(s + 2, last)]);
  }
  bounds = bounds.slice(0, 240);

  const HOME = { 1: 0.35, 2: 0.3, 3: 0.3, 4: 0.12, 5: 0.08, 6: 0, 7: -0.4 };
  const fit = (s, e, prev, edge) => {
    const w = new Array(12).fill(0);
    let total = 0;
    for (const n of notes) {
      const ov = Math.min(e, n.end) - Math.max(s, n.start);
      if (ov > 0) { w[pcOf(n.midi)] += ov; total += ov; }
    }
    if (total < 0.05) return { chord: null, score: 0, total };
    let best = null, bestScore = -Infinity;
    for (const c of chords) {
      let score = 0;
      for (let p = 0; p < 12; p++) {
        if (!w[p]) continue;
        const idx = c.pcs.indexOf(p);
        score += w[p] * (idx === 0 ? 1.1 : idx > 0 ? 1 : -0.7);
      }
      score += total * HOME[c.rank]; // primary chords win close calls
      if (edge && c.rank === 1) score += total * 0.15;
      if (prev && prev.roman === c.roman) score += total * 0.05;
      if (score > bestScore) { bestScore = score; best = c; }
    }
    return { chord: best, score: bestScore, total };
  };

  const out = [];
  bounds.forEach(([s, e], i) => {
    const prev = out[out.length - 1]?.chord ?? null;
    const edge = i === 0 || i === bounds.length - 1;
    const whole = fit(s, e, prev, edge);
    if (!whole.chord) { out.push({ start: s, end: e, chord: prev, held: true }); return; }
    // Two chords in the bar when that fits the notes clearly better.
    const mid = (s + e) / 2;
    const a = fit(s, mid, prev, i === 0);
    const b = fit(mid, e, a.chord ?? prev, i === bounds.length - 1);
    if (a.chord && b.chord && a.chord.roman !== b.chord.roman && a.score + b.score > whole.score + whole.total * 0.25) {
      out.push({ start: s, end: mid, chord: a.chord, held: false, half: true });
      out.push({ start: mid, end: e, chord: b.chord, held: false, half: true });
    } else out.push({ start: s, end: e, chord: whole.chord, held: false });
  });
  return out;
}

// ---------------------------------------------------------------- tempo

// Where a time falls between beats: 0 on the beat, 0.5 halfway.
const beatPos = (t, phase, period) => { const r = (t - phase) / period; return r - Math.floor(r); };

function gridFit(onsets, period, phase) {
  let fit = 0;
  const hit = new Set();
  for (const t of onsets) {
    const p = beatPos(t, phase, period);
    const e = Math.min(p, 1 - p); // distance to nearest beat
    const eh = Math.abs(p - 0.5); // distance to the half beat
    const onBeat = Math.exp(-(e * e) / (2 * 0.06 * 0.06));
    const half = 0.45 * Math.exp(-(eh * eh) / (2 * 0.06 * 0.06));
    fit += Math.max(onBeat, half);
    if (e < 0.15) hit.add(Math.round((t - phase) / period));
  }
  const span = onsets[onsets.length - 1] - onsets[0];
  const beats = Math.max(1, Math.round(span / period) + 1);
  return { fit: fit / onsets.length, cover: Math.min(1, hit.size / beats) };
}

const tempoPrior = (bpm) => Math.exp(-0.5 * (Math.log2(bpm / 105) / 0.7) ** 2);

export const TEMPO_MIN_ONSETS = 6;

// Tempo from note starts. Humming rarely has a hard beat, so this also says how sure it is.
export function estimateTempo(notes) {
  const onsets = notes.map((n) => n.start).sort((a, b) => a - b);
  if (onsets.length < TEMPO_MIN_ONSETS) return { bpm: 0, confidence: 'none', needed: TEMPO_MIN_ONSETS - onsets.length };
  const use = onsets.slice(-48);
  const cands = [];
  for (let bpm = 50; bpm <= 200; bpm *= 1.01) {
    const period = 60 / bpm;
    let best = null;
    for (const anchor of use.slice(0, 24)) {
      const r = gridFit(use, period, anchor);
      const score = r.fit * Math.sqrt(r.cover) * tempoPrior(bpm);
      if (!best || score > best.score) best = { bpm, period, phase: anchor, score, fit: r.fit, cover: r.cover };
    }
    cands.push(best);
  }
  cands.sort((a, b) => b.score - a.score);
  const top = cands[0];

  // Refine: least-squares line through the onsets that sit on beats.
  const xs = [], ys = [];
  for (const t of use) {
    const k = Math.round((t - top.phase) / top.period);
    if (Math.abs((t - top.phase) / top.period - k) < 0.15) { xs.push(k); ys.push(t); }
  }
  let period = top.period, phase = top.phase;
  if (xs.length >= 4) {
    const mx = xs.reduce((a, b) => a + b, 0) / xs.length;
    const my = ys.reduce((a, b) => a + b, 0) / ys.length;
    let num = 0, den = 0;
    xs.forEach((x, i) => { num += (x - mx) * (ys[i] - my); den += (x - mx) ** 2; });
    if (den > 0) {
      const p = num / den;
      if (Math.abs(p / top.period - 1) < 0.08) { period = p; phase = my - p * mx; }
    }
  }
  const bpm = 60 / period;
  const related = (b) => [0.5, 2 / 3, 1, 1.5, 2].some((r) => Math.abs(b / top.bpm / r - 1) < 0.04);
  const rival = cands.find((c) => !related(c.bpm));
  const margin = rival ? top.score / rival.score : 2;
  const alt = cands.find((c) => [0.5, 2].some((r) => Math.abs(c.bpm / top.bpm / r - 1) < 0.04) && c.score > top.score * 0.8);
  let confidence = 'rough';
  if (onsets.length >= 8 && top.fit > 0.72 && top.cover > 0.5 && margin > 1.12) confidence = 'steady';
  if (top.fit < 0.45 || margin < 1.03) confidence = 'loose';
  return {
    bpm: Math.round(bpm),
    period,
    phase,
    confidence,
    alt: alt ? Math.round(alt.bpm) : null,
    fit: top.fit,
    margin,
  };
}

// ---------------------------------------------------------------- whole clip

export function analyzeClip(samples, sampleRate) {
  return analyzeTrack(trackPitch(samples, sampleRate), samples.length / sampleRate);
}

// Same result from a pitch track ({ t, midi, rms }), e.g. the frames live mode heard.
export function analyzeTrack(track, duration) {
  const notes = segmentNotes(track);
  const key = estimateKey(notes);
  const tempo = estimateTempo(notes);
  const k = key.ready ? key.best : null;
  const sketch = k ? harmonize(notes, k, tempo) : [];
  // Compact pitch line for drawing (every 3rd frame, 1 decimal place).
  const line = [];
  for (let i = 0; i < track.t.length; i += 3) line.push(Number.isNaN(track.midi[i]) ? null : Math.round(track.midi[i] * 10) / 10);
  return {
    duration: +duration.toFixed(2),
    notes: notes.map((n) => ({ s: +n.start.toFixed(3), e: +n.end.toFixed(3), m: n.midi, c: n.cents })),
    tuning: Math.round((notes.tuning ?? 0) * 100),
    key: key.ready
      ? { tonic: key.best.tonic, mode: key.best.mode, confidence: key.confidence, alts: key.alts.map((a) => ({ tonic: a.tonic, mode: a.mode, why: a.why })), top: key.top.map((k) => ({ tonic: k.tonic, mode: k.mode, p: +k.p.toFixed(3) })) }
      : { needed: key.needed },
    tempo: tempo.bpm ? { bpm: tempo.bpm, confidence: tempo.confidence, alt: tempo.alt, phase: +tempo.phase.toFixed(3) } : { needed: tempo.needed },
    sketch: sketch.map((b) => ({ s: +b.start.toFixed(2), e: +b.end.toFixed(2), r: b.chord?.roman ?? null, held: b.held, half: !!b.half })),
    line: { step: +(((track.t[track.t.length - 1] - track.t[0]) / Math.max(1, track.t.length - 1)) * 3 || 0.032).toFixed(4), t0: +(track.t[0] ?? 0).toFixed(3), v: line },
  };
}

// ---------------------------------------------------------------- noise gate

// Decides which frames are your voice. It follows the room's background level, but only
// rises on frames with no clear pitch, so a long sung phrase can't raise the bar above
// your own voice. The lowest bar is set for quiet phone mics.
export function makeGate() {
  let floor = 0.002;
  return (r) => {
    const pitched = r.freq > 0 && r.aperiodicity < 0.3;
    if (r.rms < floor) floor = r.rms * 0.5 + floor * 0.5;
    else if (!pitched) floor = Math.min(floor * 1.002, 0.012);
    const gate = Math.max(floor * 2.5, 0.003);
    return { voiced: pitched && r.rms > gate, pitched, gate };
  };
}

// ---------------------------------------------------------------- MIDI export

// A standard MIDI file Ableton can take by drag and drop: a tempo track, the melody as
// it was sung, and the chord sketch (a low root plus the chord in the middle of the keyboard),
// lined up so bar 1 starts where the sketch starts.
// Pitch tracking sometimes lands a note an octave off (the voice's overtones fool it).
// A note that leaps an octave-ish away from both neighbours and lands close to them when
// moved by 12 was almost surely misheard, so move it back.
export function foldOctaves(notes) {
  const out = notes.map((n) => ({ ...n }));
  const orig = out.map((n) => n.m);
  for (let i = 0; i < out.length; i++) {
    // Compare with the notes sung around it (up to 8 each side within 4 seconds), which stays
    // reliable even when two or three misheard notes come in a row.
    const near = [];
    for (let k = i - 1; k >= 0 && near.length < 8 && out[i].s - out[k].s < 4; k--) near.push(orig[k]);
    const left = near.length;
    for (let k = i + 1; k < out.length && near.length < left + 8 && out[k].s - out[i].s < 4; k++) near.push(orig[k]);
    if (near.length < 4) continue;
    near.sort((a, b) => a - b);
    const med = near[near.length >> 1];
    const m = orig[i];
    if (m - med >= 12 && Math.abs(m - 12 - med) <= 4) out[i].m = m - 12;
    else if (med - m >= 12 && Math.abs(m + 12 - med) <= 4) out[i].m = m + 12;
  }
  return out;
}

export function buildMidi(analysis, key, opts = {}) {
  const PPQ = 480;
  const bpm = analysis.tempo && analysis.tempo.bpm ? analysis.tempo.bpm : 120;
  const notes = foldOctaves((analysis.notes || []).map((n) => ({ s: n.s, e: n.e, m: Math.round(n.m) })));
  const sketch = analysis.sketch || [];
  const chordsByRoman = new Map(key ? keyChords(key).map((c) => [c.roman, c]) : []);
  const beat = 60 / bpm;
  let origin = sketch.length ? sketch[0].s : notes.length ? notes[0].s : 0;
  if (notes.length && notes[0].s < origin - 0.02) origin -= Math.ceil((origin - notes[0].s) / (beat * 4)) * beat * 4; // a pickup gets its own bar
  const tick = (sec) => Math.max(0, Math.round(((sec - origin) / beat) * PPQ));

  const vlq = (n) => { const out = [n & 0x7f]; while ((n >>= 7)) out.unshift((n & 0x7f) | 0x80); return out; };
  const text = (str) => Array.from(new TextEncoder().encode(str));
  const track = (events) => {
    events.sort((a, b) => a.t - b.t || a.order - b.order);
    const bytes = []; let last = 0;
    for (const ev of events) { bytes.push(...vlq(ev.t - last), ...ev.data); last = ev.t; }
    bytes.push(0, 0xff, 0x2f, 0);
    const len = bytes.length;
    return [0x4d, 0x54, 0x72, 0x6b, (len >>> 24) & 255, (len >>> 16) & 255, (len >>> 8) & 255, len & 255, ...bytes];
  };
  const name = (str) => ({ t: 0, order: -1, data: [0xff, 0x03, ...vlq(text(str).length), ...text(str)] });

  // Tempo, 4/4 and the key signature.
  const us = Math.round(60_000_000 / bpm);
  const meta = [name(opts.title || 'Hummingbird'),
    { t: 0, order: 0, data: [0xff, 0x51, 3, (us >> 16) & 255, (us >> 8) & 255, us & 255] },
    { t: 0, order: 0, data: [0xff, 0x58, 4, 4, 2, 24, 8] }];
  if (key) {
    const FIFTHS_MAJ = [0, -5, 2, -3, 4, -1, 6, 1, -4, 3, -2, 5];
    const tonicMaj = key.mode === 'major' ? key.tonic : (key.tonic + 3) % 12;
    let sf = FIFTHS_MAJ[tonicMaj];
    meta.push({ t: 0, order: 0, data: [0xff, 0x59, 2, sf & 255, key.mode === 'minor' ? 1 : 0] });
  }

  const on = (t, ch, m, v) => ({ t, order: 1, data: [0x90 | ch, m, v] });
  const off = (t, ch, m) => ({ t, order: 0, data: [0x80 | ch, m, 0] });

  const mel = [name('Melody')];
  for (const n of notes) {
    const a = tick(n.s), b = Math.max(tick(n.e), a + 30);
    if (n.m < 0 || n.m > 127) continue;
    mel.push(on(a, 0, n.m, 96), off(b, 0, n.m));
  }

  const ch = [name('Chords')];
  let prev = null;
  for (const seg of sketch) {
    const c = seg.r ? chordsByRoman.get(seg.r) : prev;
    if (!c) continue;
    prev = c;
    const a = tick(seg.s), b = Math.max(tick(seg.e), a + 30);
    const bass = 36 + c.root; // C2 to B2
    const tones = []; let m = 48 + c.root; // chord from the C3 octave up, root first
    for (const pc of c.pcs) { while ((m % 12) !== pc) m++; tones.push(m); }
    for (const t of [bass, ...tones]) ch.push(on(a, 1, t, t === bass ? 84 : 72), off(b - 4, 1, t));
  }

  const tracks = [track(meta), track(mel), track(ch)];
  const header = [0x4d, 0x54, 0x68, 0x64, 0, 0, 0, 6, 0, 1, 0, tracks.length, (PPQ >> 8) & 255, PPQ & 255];
  return new Uint8Array([...header, ...tracks.flat()]);
}
