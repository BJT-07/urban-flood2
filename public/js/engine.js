/*
 * Urban flood engine (pure JavaScript, no dependencies).
 *
 * Method (screening-level, 2D cell-based, explicit time stepping):
 *  1. Runoff: SCS Curve Number method, applied to the cumulative rainfall and
 *     differenced per time step so that the incremental runoff is consistent.
 *  2. Water surface: each cell's water surface = ground elevation + ponded depth.
 *  3. Routing: each cell sends its water to the neighbour with the steepest
 *     water-surface drop (D8). Flow uses Manning's wide-channel equation:
 *        q = w * h^(5/3) / n * sqrt(S)      [m^3/s]
 *     Outflow per step is capped at 90% of the cell's stored volume, so volumes
 *     never go negative. Every flux is removed from one cell and added to
 *     another (or to the outside), so mass is conserved by construction.
 *  4. Outputs: depth and velocity snapshots over time, per-cell maxima,
 *     hazard class (depth x velocity, after FEMA guidance), and a mass balance.
 *
 * Limitations (stated in the UI and README): no momentum/inertia, no
 * drainage network or sewers, rainfall is uniform over the area, and the
 * boundary is an open outflow.
 */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) module.exports = factory();
  else root.FloodEngine = factory();
})(typeof self !== 'undefined' ? self : this, function () {
  'use strict';

  // 8-connected neighbours: [di, dj, distance factor]
  const NB = [[-1,-1,Math.SQRT2],[0,-1,1],[1,-1,Math.SQRT2],[-1,0,1],[1,0,1],[-1,1,Math.SQRT2],[0,1,1],[1,1,Math.SQRT2]];

  /** SCS-CN cumulative runoff depth [mm] for cumulative rainfall P [mm]. */
  function scsQ(P, CN) {
    const S = 25400 / CN - 254, Ia = 0.2 * S;
    if (P <= Ia) return 0;
    return (P - Ia) * (P - Ia) / (P - Ia + S);
  }

  /** Hazard class from depth [m] and velocity [m/s]. 0 dry, 1 shallow, 2 moderate, 3 high. */
  function hazardClass(d, v) {
    if (d < 0.05) return 0;
    if (d * v >= 0.46 || d >= 0.5) return 3;
    if (d >= 0.15) return 2;
    return 1;
  }

  /** Ray-casting point-in-polygon. pts: [[x,y],...] in metres. */
  function pip(x, y, pts) {
    let inside = false;
    for (let i = 0, j = pts.length - 1; i < pts.length; j = i++) {
      const xi = pts[i][0], yi = pts[i][1], xj = pts[j][0], yj = pts[j][1];
      if (((yi > y) !== (yj > y)) && (x < (xj - xi) * (y - yi) / ((yj - yi) || 1e-12) + xi)) inside = !inside;
    }
    return inside;
  }

  /** Distance from point to line segment. */
  function segDist(px, py, ax, ay, bx, by) {
    const dx = bx - ax, dy = by - ay, L = dx * dx + dy * dy;
    let t = L ? ((px - ax) * dx + (py - ay) * dy) / L : 0;
    t = Math.max(0, Math.min(1, t));
    return Math.hypot(ax + t * dx - px, ay + t * dy - py);
  }

  /**
   * Run the time-stepped model.
   * o.nx, o.ny   grid size; row 0 is the north row
   * o.mask       optional Uint8Array active-cell mask (nonzero cells are in the model)
   * o.ct         cell size [m]
   * o.z          Float64Array ground elevation [m], length nx*ny
   * o.cn         Float64Array curve number per cell
   * o.rain       hourly rainfall [mm], array
   * o.n          scalar or per-cell Manning roughness for overland flow
   * o.extraHours hours simulated after the rain stops (drainage)
   * o.frames     number of stored snapshots
   * o.onProgress(fraction) optional callback
   */
  function run(o) {
    const nx = o.nx, ny = o.ny, ct = o.ct, z = o.z, cn = o.cn, rain = o.rain, mask = o.mask || null;
    const manning = o.n == null ? 0.03 : o.n, extraHours = o.extraHours == null ? 3 : o.extraHours;
    const frames = Math.max(2, o.frames || 48);
    const N = nx * ny, A = ct * ct, Hrs = rain.length;
    if (N > 60000) throw new Error('Grid too large for the in-browser model (' + N + ' cells; hard limit 60,000). Increase cell size or choose a smaller neighbourhood window.');
    if (mask && mask.length !== N) throw new Error('Active-cell mask must match the model grid.');
    let activeCount = 0;
    for (let k = 0; k < N; k++) if (!mask || mask[k]) activeCount++;
    if (!activeCount) throw new Error('Selected region does not contain any model cells. Choose a larger region.');
    if (typeof manning === 'number') {
      if (!Number.isFinite(manning) || manning <= 0) throw new Error('Manning roughness must be positive.');
    } else {
      if (!manning || manning.length !== N) throw new Error('Per-cell Manning roughness must match the model grid.');
      for (let k = 0; k < N; k++) if (!Number.isFinite(manning[k]) || manning[k] <= 0)
        throw new Error('Every per-cell Manning roughness value must be positive.');
    }

    const cumR = new Float64Array(Hrs + 1);
    for (let h = 0; h < Hrs; h++) cumR[h + 1] = cumR[h] + rain[h];
    const Pcum = t => {
      const h = Math.floor(t / 3600);
      if (h >= Hrs) return cumR[Hrs];
      return cumR[h] + rain[h] * ((t - h * 3600) / 3600);
    };

    const bnd = new Uint8Array(N);
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      if (mask && !mask[k]) continue;
      if (i === 0 || j === 0 || i === nx - 1 || j === ny - 1) { bnd[k] = 1; continue; }
      for (let m = 0; m < 8; m++) {
        const q = (j + NB[m][1]) * nx + (i + NB[m][0]);
        if (mask && !mask[q]) { bnd[k] = 1; break; }
      }
    }

    const S = new Float64Array(N);          // stored water volume [m^3]
    const Qprev = new Float64Array(N);      // cumulative runoff depth [mm]
    const eta = new Float64Array(N);
    const dir = new Int32Array(N);
    const slope = new Float64Array(N);
    const out = new Float64Array(N);
    const spd = new Float64Array(N);
    const maxD = new Float32Array(N), maxV = new Float32Array(N), maxHz = new Uint8Array(N);
    const firstWet = new Float32Array(N).fill(-1);

    const endT = (Hrs + extraHours) * 3600;
    const frameDt = endT / (frames - 1);
    let nextFrame = 0;
    const times = [], depthFrames = [], vxFrames = [], vyFrames = [];

    let t = 0, Pp = 0, vmax = 0.5;
    let rainVol = 0, runVol = 0, outVol = 0, peakOut = 0, steps = 0;
    let floodedMax = 0;

    const snapshot = () => {
      const depth = new Float32Array(N), vx = new Float32Array(N), vy = new Float32Array(N);
      for (let k = 0; k < N; k++) {
        if (mask && !mask[k]) continue;
        depth[k] = S[k] / A;
        if (spd[k] > 0) {
          const i = k % nx, j = (k - i) / nx;
          let de = 0, dn = 0;
          if (dir[k] >= 0) { const qi = dir[k] % nx, qj = (dir[k] - qi) / nx; de = qi - i; dn = -(qj - j); }
          else { de = i === 0 ? -1 : i === nx - 1 ? 1 : 0; dn = j === 0 ? 1 : j === ny - 1 ? -1 : 0; }
          const L = Math.hypot(de, dn) || 1;
          vx[k] = spd[k] * de / L; vy[k] = spd[k] * dn / L;
        }
      }
      times.push(t / 3600); depthFrames.push(depth); vxFrames.push(vx); vyFrames.push(vy);
    };

    while (true) {
      const inRain = t < Hrs * 3600;
      if (!inRain) {
        // stop early once the area has drained
        let tot = 0; for (let k = 0; k < N; k++) if (!mask || mask[k]) tot += S[k];
        if (tot < 0.5) { if (times.length === 0 || times[times.length - 1] * 3600 < t) snapshot(); break; }
      }
      if (t >= endT) break;
      if (++steps > 2000000) throw new Error('Simulation did not converge within the step limit.');

      const dt = Math.min(30, Math.max(2, 0.5 * ct / Math.max(vmax, 0.05)));
      const t1 = Math.min(t + dt, endT);
      const dtE = t1 - t;

      // 1. rainfall and runoff for this step
      const Pn = Pcum(t1);
      rainVol += (Pn - Pp) / 1000 * A * activeCount;
      for (let k = 0; k < N; k++) {
        if (mask && !mask[k]) continue;
        const q = scsQ(Pn, cn[k]);
        const dq = q - Qprev[k];
        Qprev[k] = q;
        const dv = dq / 1000 * A;
        S[k] += dv; runVol += dv;
      }
      Pp = Pn;

      // 2. water surface and steepest downhill neighbour
      for (let k = 0; k < N; k++) if (!mask || mask[k]) eta[k] = z[k] + S[k] / A;
      for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
        const k = j * nx + i;
        if (mask && !mask[k]) { dir[k] = -1; slope[k] = 0; continue; }
        if (bnd[k]) { dir[k] = -2; slope[k] = 0.01; continue; }
        let best = 0, bq = -1;
        for (let m = 0; m < 8; m++) {
          const di = NB[m][0], dj = NB[m][1], len = ct * NB[m][2];
          const q = (j + dj) * nx + (i + di);
          if (mask && !mask[q]) continue;
          const s = (eta[k] - eta[q]) / len;
          if (s > best) { best = s; bq = q; }
        }
        dir[k] = bq; slope[k] = best;
      }

      // 3. fluxes from the pre-step state
      let vmaxNew = 0.01, outStep = 0;
      for (let k = 0; k < N; k++) {
        out[k] = 0; spd[k] = 0;
        if (mask && !mask[k]) continue;
        if (S[k] <= 0 || slope[k] <= 0) continue;
        const d = S[k] / A;
        const n = typeof manning === 'number' ? manning : manning[k];
        const qrate = ct * Math.pow(d, 5 / 3) / n * Math.sqrt(slope[k]);
        let vol = qrate * dtE;
        // Stability: never move more than half the water-surface difference
        // to the receiving cell in one step, so the surfaces cannot cross.
        if (dir[k] >= 0) {
          const cap2 = 0.5 * (eta[k] - eta[dir[k]]) * A;
          if (vol > cap2) vol = cap2;
        }
        const cap = 0.9 * S[k];
        if (vol > cap) vol = cap;
        out[k] = vol;
        spd[k] = qrate / (ct * d);
        if (spd[k] > vmaxNew) vmaxNew = spd[k];
        outStep += vol;
      }

      // 4. apply fluxes
      for (let k = 0; k < N; k++) {
        if (out[k] <= 0) continue;
        S[k] -= out[k];
        if (dir[k] >= 0) S[dir[k]] += out[k];
        else outVol += out[k];
      }
      vmax = vmaxNew;
      if (outStep / dtE > peakOut) peakOut = outStep / dtE;

      // 5. per-cell maxima and first wetting
      for (let k = 0; k < N; k++) {
        if (mask && !mask[k]) continue;
        const d = S[k] / A, v = spd[k];
        if (d > maxD[k]) maxD[k] = d;
        if (v > maxV[k]) maxV[k] = v;
        if (d >= 0.05 && firstWet[k] < 0) firstWet[k] = t1 / 3600;
        const hz = hazardClass(d, v);
        if (hz > maxHz[k]) maxHz[k] = hz;
      }
      t = t1;
      if (t >= nextFrame - 1e-9) { snapshot(); nextFrame += frameDt; }
      if (steps % 400 === 0 && o.onProgress) o.onProgress(Math.min(1, t / endT));
    }
    if (times.length === 0 || times[times.length - 1] * 3600 < t - 1) snapshot();

    let stored = 0, flooded = 0;
    for (let k = 0; k < N; k++) {
      if (mask && !mask[k]) continue;
      stored += S[k];
      if (maxD[k] >= 0.05) flooded++;
    }
    floodedMax = flooded * A;
    const balance = runVol > 0 ? Math.abs(runVol - stored - outVol) / runVol : 0;
    if (o.onProgress) o.onProgress(1);

    return {
      nx, ny, ct, times, depthFrames, vxFrames, vyFrames,
      maxDepth: maxD, maxVel: maxV, maxHazard: maxHz, firstWetHours: firstWet,
      stats: {
        rainVolume: rainVol,
        runoffVolume: runVol,
        infiltration: rainVol - runVol,
        storedAtEnd: stored,
        outflow: outVol,
        peakOutflow: peakOut,
        floodedArea: floodedMax,
        totalRainMM: cumR[Hrs],
        simHours: t / 3600,
        steps,
        balanceError: balance
      }
    };
  }

  return { run, scsQ, hazardClass, pip, segDist };
});
