// Runs the flood engine off the main thread so the map stays responsive.
importScripts('engine.js');

self.onmessage = (ev) => {
  const job = ev.data;
  try {
    const result = FloodEngine.run({
      ...job,
      onProgress: f => self.postMessage({ type: 'progress', value: f })
    });
    self.postMessage({ type: 'done', result });
  } catch (err) {
    self.postMessage({ type: 'error', message: err.message || String(err) });
  }
};
