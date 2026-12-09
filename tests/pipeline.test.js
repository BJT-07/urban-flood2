// Run with: node tests/pipeline.test.js
// Exercises land-cover classification, OSM feature conversion and a full model run
// on a synthetic grid (no network needed). gis.js is browser code, so it is loaded here
// with the engine provided as a global, the same way the browser does.
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const E = require('../public/js/engine.js');

const gisSrc = fs.readFileSync(path.join(__dirname, '../public/js/gis.js'), 'utf8');
const GIS = new Function('FloodEngine', gisSrc + '\n;return GIS;')(E);

// Region polygons become active cells only; holes remain outside the selected area.
{
  const bbox = { s: 0, w: 0, n: 4, e: 4 };
  const grid = {
    nx: 4, ny: 4, mLon: 1, mLat: 1,
    xc: Float64Array.from([0.5, 1.5, 2.5, 3.5, 0.5, 1.5, 2.5, 3.5, 0.5, 1.5, 2.5, 3.5, 0.5, 1.5, 2.5, 3.5]),
    yc: Float64Array.from([3.5, 3.5, 3.5, 3.5, 2.5, 2.5, 2.5, 2.5, 1.5, 1.5, 1.5, 1.5, 0.5, 0.5, 0.5, 0.5])
  };
  const polygon = {
    type: 'Polygon',
    coordinates: [[[0,0],[4,0],[4,4],[0,4],[0,0]], [[1,1],[3,1],[3,3],[1,3],[1,1]]]
  };
  const mask = GIS.maskForGeometry(grid, bbox, polygon);
  assert.strictEqual(mask.reduce((sum, active) => sum + active, 0), 12, 'polygon hole excluded from active cells');
  assert.strictEqual(mask[5], 0, 'cell in polygon hole is inactive');
  assert.strictEqual(mask[0], 1, 'cell inside polygon is active');
  console.log('ok  ward polygon cell mask');
}

// 1. Classification: buildings -> 0, roads -> 0, green -> 1, rest -> 2.
{
  const nx = 10, ny = 10, ct = 10, H = ny * ct;
  const xc = new Float64Array(nx * ny), yc = new Float64Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    xc[j * nx + i] = (i + 0.5) * ct; yc[j * nx + i] = H - (j + 0.5) * ct;
  }
  const grid = { nx, ny, ct, xc, yc };
  const feats = {
    buildings: [{ pts: [[20, 20], [50, 20], [50, 50], [20, 50], [20, 20]], bb: [20, 20, 50, 50] }],
    roads: [{ ax: 0, ay: H - 75, bx: 100, by: H - 75, hw: 4 }],   // a road along row 7 (centre y=75)
    greens: [{ pts: [[70, 0], [100, 0], [100, 30], [70, 30], [70, 0]], bb: [70, 0, 100, 30] }]
  };
  const { cls, counts } = GIS.classify(grid, feats);
  const at = (i, j) => cls[j * nx + i];
  const roughAt = (i, j) => manning[j * nx + i];
  const manning = GIS.assignManningRoughness(cls);
  assert.strictEqual(at(3, 5), 0, 'inside building');
  assert.strictEqual(at(0, 6), 2, 'open ground is pervious');
  assert.strictEqual(at(8, 8), 1, 'inside green area');
  assert.strictEqual(at(5, 7), 0, 'cell on the road is impervious');
  assert.ok(roughAt(3, 5) < roughAt(0, 6) && roughAt(0, 6) < roughAt(8, 8),
    'roughness reflects fetched land-cover classes');
  assert.strictEqual(counts[0] + counts[1] + counts[2], nx * ny);
  console.log('ok  land-cover classification', counts);
}


// 1b. Adaptive CN and resolution respond to infrastructure and terrain, while slope
// remains a routing/resolution input rather than being misused as a CN multiplier.
{
  const nx=5,ny=5,ct=10,N=nx*ny,z=new Float64Array(N),xc=new Float64Array(N),yc=new Float64Array(N);
  for(let j=0;j<ny;j++)for(let i=0;i<nx;i++){const k=j*nx+i;z[k]=100+i*2;xc[k]=(i+.5)*ct;yc[k]=(j+.5)*ct;}
  const grid={nx,ny,ct,z,xc,yc,H:ny*ct,W:nx*ct};
  const cls=new Uint8Array(N).fill(2); cls[12]=0; cls[6]=1;
  const imperviousness=new Float32Array(N).fill(.12); imperviousness[12]=1;
  const cn=GIS.assignCurveNumbers(grid,{cls,imperviousness},80);
  assert.strictEqual(cn[12],98,'mapped roof/road cells use impervious CN');
  assert.ok(cn[6]<80,'green cells have lower CN than other pervious cells');
  assert.ok(cn[0]>80,'nearby infrastructure raises mixed-cell CN');
  const stats=GIS.terrainStats(grid);
  assert.ok(stats.meanSlopePct>0 && grid.slopePct.length===N,'terrain slope calculated from DEM');
  const dense=GIS.recommendCellSize(grid,{imperviousness:new Float32Array(N).fill(.9)},10);
  const green=GIS.recommendCellSize(grid,{imperviousness:new Float32Array(N).fill(.02)},10);
  assert.ok(dense<green,'dense infrastructure receives finer target grid');
  console.log('ok  adaptive CN, slope and grid resolution');
}

// 2. Overpass elements -> local metres.
{
  const bbox = { s: 12.9, w: 77.6, n: 12.91, e: 77.61 };
  const mLon = GIS.mPerDegLon((bbox.s + bbox.n) / 2), mLat = GIS.mPerDegLat;
  const els = [
    { tags: { building: 'yes' }, geometry: [{ lat: 12.9, lon: 77.6 }, { lat: 12.9, lon: 77.6005 }, { lat: 12.9005, lon: 77.6005 }, { lat: 12.9, lon: 77.6 }] },
    { tags: { highway: 'primary' }, geometry: [{ lat: 12.9, lon: 77.6 }, { lat: 12.91, lon: 77.6 }] },
    { tags: { leisure: 'park' }, geometry: [{ lat: 12.905, lon: 77.605 }, { lat: 12.906, lon: 77.605 }, { lat: 12.906, lon: 77.606 }, { lat: 12.905, lon: 77.605 }] }
  ];
  const f = GIS.toFeatures(els, bbox, mLon, mLat);
  assert.strictEqual(f.buildings.length, 1);
  assert.strictEqual(f.roads.length, 1);
  assert.strictEqual(f.greens.length, 1);
  assert.ok(Math.abs(f.roads[0].by - (0.01 * mLat)) < 1e-6, 'road end converted to metres');
  assert.strictEqual(f.roads[0].hw, 7, 'primary road width');
  console.log('ok  OSM element conversion');
}

// 3. Full pipeline on synthetic terrain: bowl + street, roofs, rain. Water must pond
// in the bowl, mass must balance, and the street must carry flow.
{
  const nx = 60, ny = 60, ct = 5, H = ny * ct;
  const z = new Float64Array(nx * ny), xc = new Float64Array(nx * ny), yc = new Float64Array(nx * ny);
  for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
    const k = j * nx + i, x = (i + 0.5) * ct, y = H - (j + 0.5) * ct;
    xc[k] = x; yc[k] = y;
    const bowl = Math.hypot(x - 150, y - 150) < 30 ? -0.6 : 0;
    z[k] = 100 + 0.01 * x + 0.004 * y + bowl;
  }
  const grid = { nx, ny, ct, xc, yc, z, H };
  const feats = {
    buildings: [{ pts: [[200, 200], [260, 200], [260, 260], [200, 260], [200, 200]], bb: [200, 200, 260, 260] }],
    roads: [{ ax: 0, ay: 100, bx: 300, by: 100, hw: 7 }],
    greens: []
  };
  const { cls } = GIS.classify(grid, feats);
  const cn = new Float64Array(nx * ny);
  for (let k = 0; k < nx * ny; k++) cn[k] = cls[k] === 0 ? 98 : cls[k] === 1 ? 70 : 85;
  const r = E.run({ nx, ny, ct, z, cn, rain: [10, 35, 35, 20, 5], n: GIS.assignManningRoughness(cls), extraHours: 3, frames: 20 });
  const bowlCell = Math.floor(nx * 0.5) * nx + Math.floor(ny * 0.5); // near (150,150)
  assert.ok(r.stats.balanceError < 1e-6, 'balance ' + r.stats.balanceError);
  assert.ok(r.maxDepth[bowlCell] > 0.05, 'bowl should pond, got ' + r.maxDepth[bowlCell]);
  let maxV = 0; for (const v of r.maxVel) if (v > maxV) maxV = v;
  assert.ok(maxV > 0.05, 'some cells should carry flow');
  assert.ok(r.times.length >= 2 && r.depthFrames.length === r.times.length);
  console.log('ok  full run: bowl max depth', r.maxDepth[bowlCell].toFixed(2), 'm, peak velocity',
    maxV.toFixed(2), 'm/s, balance error', r.stats.balanceError.toExponential(1));
}

console.log('\nall pipeline tests passed');
