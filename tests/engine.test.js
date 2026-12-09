// Run with: node tests/engine.test.js
const assert = require('assert');
const E = require('../public/js/engine.js');

function grid(nx, ny, fn) {
  const z = new Float64Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) z[j * nx + i] = fn(i, j);
  return z;
}
const filled = (N, v) => new Float64Array(N).fill(v);

// 1. SCS-CN sanity: no runoff below initial abstraction; monotonic in P.
{
  assert.strictEqual(E.scsQ(5, 80), 0);
  const a = E.scsQ(50, 80), b = E.scsQ(100, 80);
  assert.ok(a > 0 && b > a, 'runoff should increase with rainfall');
  assert.ok(E.scsQ(100, 98) > E.scsQ(100, 70), 'higher CN gives more runoff');
  console.log('ok  SCS-CN response');
}

// 2. Mass balance on a sloping plane with open boundaries.
{
  const nx = 30, ny = 30, ct = 10;
  const z = grid(nx, ny, (i) => 100 - 0.05 * i); // falls toward the east
  const cn = filled(nx * ny, 85);
  const rain = [20, 30, 10];
  const r = E.run({ nx, ny, ct, z, cn, rain, n: 0.03, extraHours: 6, frames: 12 });
  const s = r.stats;
  assert.ok(s.runoffVolume > 0, 'some runoff expected');
  assert.ok(s.balanceError < 1e-6, 'mass balance error ' + s.balanceError);
  assert.ok(s.outflow > 0.5 * s.runoffVolume, 'most water should leave an open slope');
  assert.strictEqual(r.depthFrames.length, 12);
  console.log('ok  mass balance on slope: error', s.balanceError.toExponential(2),
    'outflow share', (100 * s.outflow / s.runoffVolume).toFixed(1) + '%');
}

// 3. Ponding in a closed bowl: the centre should hold water, edge outflow ~ 0.
{
  const nx = 31, ny = 31, ct = 5;
  const c = 15;
  const z = grid(nx, ny, (i, j) => {
    const r = Math.hypot(i - c, j - c);
    return r < 6 ? 99.5 : 100 + 0.02 * r * r * 0.1; // a pit surrounded by a rim
  });
  const cn = filled(nx * ny, 90);
  const r = E.run({ nx, ny, ct, z, cn, rain: [40], n: 0.03, extraHours: 4, frames: 8 });
  const centre = c * nx + c;
  assert.ok(r.maxDepth[centre] > 0.1, 'bowl centre should pond water, got ' + r.maxDepth[centre]);
  assert.ok(r.stats.balanceError < 1e-6, 'mass balance in bowl');
  console.log('ok  ponding in pit: centre max depth', r.maxDepth[centre].toFixed(3), 'm');
}

// 4. A channel of low ground should carry water with measurable velocity.
{
  const nx = 40, ny = 20, ct = 10;
  const z = grid(nx, ny, (i, j) => 100 - 0.01 * i + 0.8 * Math.abs(j - 10) / 10);
  const cn = filled(nx * ny, 92);
  const r = E.run({ nx, ny, ct, z, cn, rain: [25, 25], n: 0.03, extraHours: 4, frames: 10 });
  const mid = 10 * nx + 20;
  assert.ok(r.maxVel[mid] > 0.05, 'channel velocity ' + r.maxVel[mid]);
  assert.ok(r.maxDepth[10 * nx + 20] >= r.maxDepth[0 * nx + 20], 'channel should be wetter than the bank');
  console.log('ok  channel: max velocity', r.maxVel[mid].toFixed(2), 'm/s, max depth', r.maxDepth[mid].toFixed(3), 'm');
}

// 5. Zero rain produces zero everything.
{
  const nx = 10, ny = 10;
  const r = E.run({ nx, ny, ct: 10, z: grid(nx, ny, (i) => 100 - i), cn: filled(100, 80), rain: [0], extraHours: 1, frames: 3 });
  assert.strictEqual(r.stats.runoffVolume, 0);
  console.log('ok  zero rain');
}

// Only active polygon cells receive rain, produce runoff, and contribute to statistics.
{
  const nx = 5, ny = 5, N = nx * ny;
  const mask = new Uint8Array(N);
  mask[12] = 1; mask[13] = 1;
  const rain = [80];
  const r = E.run({ nx, ny, ct: 10, z: grid(nx, ny, () => 100), cn: filled(N, 98), rain, mask, extraHours: 0, frames: 3 });
  const expectedRunoff = E.scsQ(rain[0], 98) / 1000 * 100 * 2;
  assert.ok(Math.abs(r.stats.runoffVolume - expectedRunoff) < 1e-8, 'runoff is limited to active cells');
  assert.ok(Math.abs(r.stats.rainVolume - rain[0] / 1000 * 100 * 2) < 1e-10, 'rain volume uses active area');
  assert.strictEqual(r.maxDepth[11], 0, 'inactive cells remain dry');
  assert.ok(r.stats.balanceError < 1e-6, 'masked simulation conserves mass');
  console.log('ok  masked region simulation');
}

{
  assert.throws(() => E.run({
    nx: 3, ny: 3, ct: 10, z: new Float64Array(9), cn: filled(9, 80), rain: [0],
    n: new Float32Array(8).fill(0.03), extraHours: 0, frames: 2
  }), /must match the model grid/);
  console.log('ok  per-cell Manning input validation');
}

console.log('\nall engine tests passed');
