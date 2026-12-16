# Hummingbird

Hum or sing, and see the note and octave, the key, chords that fit and the tempo, live.
Record clips and open them later on any device, with their key, tempo, notes and a chord sketch.

- Static site: `index.html`, `app.js` (interface, live engine, clips, sync), `analysis.js` (pitch, notes, key, chords, tempo), `worker.js` (clip analysis off the main thread).
- Pitch: YIN on the mic signal. Key: Krumhansl-Kessler and Aarden-Essen profiles on note durations. Tempo: a beat grid fitted to note starts.
- Clips are kept on the device (IndexedDB) and synced to the Music Hub's database through `/api/hum-clips`, so they open on any device.
- Embedded in the Music Hub at `/hum` (`?embed=1`).
- `sample.mp3` is a synthesized hum for trying it without a mic.
