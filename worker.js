// Runs the clip analysis off the main thread so the page stays smooth.
import { analyzeClip } from './analysis.js?v=2';

self.onmessage = (e) => {
  const { id, samples, sampleRate } = e.data;
  try {
    self.postMessage({ id, result: analyzeClip(samples, sampleRate) });
  } catch (err) {
    self.postMessage({ id, error: String(err && err.message || err) });
  }
};
