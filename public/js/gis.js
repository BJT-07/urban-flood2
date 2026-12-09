/*
 * GIS data acquisition for the browser.
 *  - Terrain: open "Terrarium" elevation tiles (SRTM / 3DEP / other open DEMs, served
 *    as RGB-encoded PNG). Decoded in the browser, bilinear sampled at grid cell centres.
 *  - Land cover: OpenStreetMap features extracted from the local Geofabrik Southern India PBF (with Overpass fallback),
 *    rasterised to impervious / green / other pervious cells.
 *  - Rainfall: Open-Meteo ERA5 archive, via the local server.
 * All network access goes through the local server (server.py), which caches responses.
 */
const GIS = (function () {
  'use strict';
  const TILE = 256;
  const { pip, segDist } = FloodEngine;

  const mPerDegLat = 111320;
  const mPerDegLon = lat => 111320 * Math.cos(lat * Math.PI / 180);

  // Ground resolution of a Web Mercator zoom level at a latitude [m/pixel].
  const mpp = (lat, z) => 156543.03392 * Math.cos(lat * Math.PI / 180) / Math.pow(2, z);

  function zoomFor(lat, cell) {
    for (let z = 10; z <= 15; z++) if (mpp(lat, z) <= cell / 2) return z;
    return 15;
  }

  function mercatorPixel(lon, lat, z) {
    const n = Math.pow(2, z) * TILE, r = lat * Math.PI / 180;
    return [(lon + 180) / 360 * n, (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n];
  }

  async function fetchTile(z, x, y) {
    const res = await fetch(`/api/tile/${z}/${x}/${y}.png`);
    if (!res.ok) throw new Error(`Terrain tile ${z}/${x}/${y} failed (HTTP ${res.status}).`);
    const bmp = await createImageBitmap(await res.blob());
    const c = new OffscreenCanvas(TILE, TILE);
    const cx = c.getContext('2d');
    cx.drawImage(bmp, 0, 0);
    const px = cx.getImageData(0, 0, TILE, TILE).data;
    const el = new Float32Array(TILE * TILE);
    for (let k = 0; k < TILE * TILE; k++) {
      // Terrarium encoding: elevation = R*256 + G + B/256 - 32768
      el[k] = px[4 * k] * 256 + px[4 * k + 1] + px[4 * k + 2] / 256 - 32768;
    }
    return el;
  }

  function sample(tiles, z, lon, lat) {
    const [px, py] = mercatorPixel(lon, lat, z);
    const gx = px - 0.5, gy = py - 0.5;
    const x0 = Math.floor(gx), y0 = Math.floor(gy), fx = gx - x0, fy = gy - y0;
    const at = (x, y) => {
      const tx = Math.floor(x / TILE), ty = Math.floor(y / TILE);
      const t = tiles.get(`${z}/${tx}/${ty}`);
      return t ? t[(y - ty * TILE) * TILE + (x - tx * TILE)] : NaN;
    };
    const v = [[at(x0, y0), (1 - fx) * (1 - fy)], [at(x0 + 1, y0), fx * (1 - fy)], [at(x0, y0 + 1), (1 - fx) * fy], [at(x0 + 1, y0 + 1), fx * fy]];
    let s = 0, w = 0;
    for (const [val, wt] of v) if (Number.isFinite(val)) { s += val * wt; w += wt; }
    return w > 0 ? s / w : NaN;
  }

  /**
   * Build the model grid for a bounding box.
   * bbox {s,w,n,e}; cellSize in metres. Returns grid geometry and ground elevations.
   */
  async function buildTerrain(bbox, cellSize, progress) {
    const { s, w, n, e } = bbox;
    const latc = (s + n) / 2;
    const mLon = mPerDegLon(latc), mLat = mPerDegLat;
    const W = (e - w) * mLon, H = (n - s) * mLat;
    const cs = Math.max(cellSize, Math.sqrt(W * H / 12000));  // target <= 12,000 cells for responsive in-browser GIS processing
    const nx = Math.max(2, Math.round(W / cs));
    const ct = W / nx;
    const ny = Math.max(2, Math.round(H / ct));
    const dy = H / ny;
    const zoom = zoomFor(latc, ct);

    // Tile range covering the box with a one-tile margin for bilinear sampling.
    const [pxw, pyn] = mercatorPixel(w, n, zoom), [pxe, pys] = mercatorPixel(e, s, zoom);
    const tx0 = Math.floor(pxw / TILE) - 1, tx1 = Math.floor(pxe / TILE) + 1;
    const ty0 = Math.floor(pyn / TILE) - 1, ty1 = Math.floor(pys / TILE) + 1;
    const keys = [];
    for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) keys.push([tx, ty]);

    const tiles = new Map();
    let done = 0;
    await Promise.all(keys.map(async ([tx, ty]) => {
      const el = await fetchTile(zoom, tx, ty);
      tiles.set(`${zoom}/${tx}/${ty}`, el);
      done++; if (progress) progress(0.5 * done / keys.length, `Terrain tiles ${done}/${keys.length}`);
    }));

    const N = nx * ny;
    const z = new Float64Array(N), xc = new Float64Array(N), yc = new Float64Array(N);
    let nanCount = 0, sum = 0, cnt = 0;
    for (let j = 0; j < ny; j++) for (let i = 0; i < nx; i++) {
      const k = j * nx + i;
      const lon = w + (i + 0.5) * (e - w) / nx, lat = n - (j + 0.5) * (n - s) / ny;
      z[k] = sample(tiles, zoom, lon, lat);
      if (Number.isFinite(z[k])) { sum += z[k]; cnt++; } else nanCount++;
      xc[k] = (i + 0.5) * ct; yc[k] = H - (j + 0.5) * dy;
    }
    if (!cnt) throw new Error('No elevation data for this area. Open-source terrain tiles may not cover it.');
    const mean = sum / cnt;
    for (let k = 0; k < N; k++) if (!Number.isFinite(z[k])) z[k] = mean;
    return { nx, ny, ct, z, xc, yc, mLon, mLat, H, W, zoom, nanCount, cellSize: cs, requestedCellSize: cellSize };
  }

  function maskForGeometry(grid, bbox, geometry) {
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] :
      geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
    if (!polygons.length) throw new Error('Selected region has no supported polygon geometry.');
    const mask = new Uint8Array(grid.nx * grid.ny);
    for (let k = 0; k < mask.length; k++) {
      const lon = bbox.w + grid.xc[k] / grid.mLon;
      const lat = bbox.s + grid.yc[k] / grid.mLat;
      mask[k] = polygons.some(poly =>
        poly.length && pip(lon, lat, poly[0]) && !poly.slice(1).some(ring => pip(lon, lat, ring))
      ) ? 1 : 0;
    }
    return mask;
  }

  /** Overpass QL for buildings, roads and green areas inside a bounding box. */
  function overpassQuery(b) {
    const bb = `(${b.s},${b.w},${b.n},${b.e})`;
    return `[out:json][timeout:60];(
      way["building"]${bb};
      way["highway"~"^(motorway|trunk|primary|secondary|tertiary|unclassified|residential|service|living_street|motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$"]${bb};
      way["leisure"~"^(park|garden|playground|pitch|recreation_ground|golf_course)$"]${bb};
      way["landuse"~"^(grass|forest|meadow|village_green|recreation_ground|orchard|vineyard|farmland|cemetery)$"]${bb};
      way["natural"~"^(wood|scrub|grassland|heath)$"]${bb};
    );
    out geom;`;
  }

  async function fetchFeatures(b) {
    const res = await fetch('/api/overpass', { method: 'POST', headers: { 'Content-Type': 'text/plain' }, body: overpassQuery(b) });
    if (!res.ok) throw new Error(`Overpass returned HTTP ${res.status}. Try again in a minute or use a smaller area.`);
    const j = await res.json();
    return j.elements || [];
  }

  /** Convert Overpass elements to local metres (origin at the SW corner of the box). */
  function toFeatures(elements, bbox, mLon, mLat) {
    const out = { buildings: [], roads: [], greens: [] };
    const toM = p => [(p.lon - bbox.w) * mLon, (p.lat - bbox.s) * mLat];
    for (const el of elements) {
      if (!el.geometry || el.geometry.length < 2) continue;
      const t = el.tags || {};
      const pts = el.geometry.map(toM);
      let bx0 = Infinity, by0 = Infinity, bx1 = -Infinity, by1 = -Infinity;
      for (const [x, y] of pts) { if (x < bx0) bx0 = x; if (y < by0) by0 = y; if (x > bx1) bx1 = x; if (y > by1) by1 = y; }
      if (t.building) out.buildings.push({ pts, bb: [bx0, by0, bx1, by1] });
      else if (t.highway) {
        const hw = /motorway|trunk|primary/.test(t.highway) ? 7 : /secondary|tertiary/.test(t.highway) ? 5 : 3.5;
        for (let i = 1; i < pts.length; i++) out.roads.push({ ax: pts[i - 1][0], ay: pts[i - 1][1], bx: pts[i][0], by: pts[i][1], hw });
      } else out.greens.push({ pts, bb: [bx0, by0, bx1, by1] });
    }
    return out;
  }

  /**
   * Classify grid cells: 0 impervious, 1 green, 2 other pervious.
   * Buildings and roads override green areas.
   */
  function classify(grid, feats) {
    const N = grid.nx * grid.ny, cls = new Uint8Array(N).fill(2);
    const { xc, yc, ct } = grid;
    const inBox = (bb, x, y) => x >= bb[0] && x <= bb[2] && y >= bb[1] && y <= bb[3];
    for (const g of feats.greens) for (let k = 0; k < N; k++)
      if (inBox(g.bb, xc[k], yc[k]) && pip(xc[k], yc[k], g.pts)) cls[k] = 1;
    for (const b of feats.buildings) for (let k = 0; k < N; k++)
      if (inBox(b.bb, xc[k], yc[k]) && pip(xc[k], yc[k], b.pts)) cls[k] = 0;
    for (const r of feats.roads) {
      const reach = r.hw / 2 + 0.25 * ct;
      const minx = Math.min(r.ax, r.bx) - reach, maxx = Math.max(r.ax, r.bx) + reach;
      const miny = Math.min(r.ay, r.by) - reach, maxy = Math.max(r.ay, r.by) + reach;
      for (let k = 0; k < N; k++) {
        if (xc[k] < minx || xc[k] > maxx || yc[k] < miny || yc[k] > maxy) continue;
        if (segDist(xc[k], yc[k], r.ax, r.ay, r.bx, r.by) <= reach) cls[k] = 0;
      }
    }
    const counts = [0, 0, 0], imperviousness = new Float32Array(N);
    for (let k = 0; k < N; k++) {
      if (!grid.mask || grid.mask[k]) counts[cls[k]]++;
      // Sub-grid impervious fraction proxy: roofs/roads are fully impervious; vegetated and residual land retain small connected hardscape fractions.
      imperviousness[k] = cls[k] === 0 ? 1 : cls[k] === 1 ? 0.04 : 0.12;
    }
    // Smooth infrastructure density over a 3x3 neighbourhood to capture mixed urban blocks.
    const localBuilt = new Float32Array(N);
    for(let j=0;j<grid.ny;j++) for(let i=0;i<grid.nx;i++){ let sum=0,c=0; for(let dj=-1;dj<=1;dj++) for(let di=-1;di<=1;di++){const x=i+di,y=j+dj;if(x<0||y<0||x>=grid.nx||y>=grid.ny)continue;sum+=imperviousness[y*grid.nx+x];c++;} localBuilt[j*grid.nx+i]=sum/c; }
    return { cls, counts, imperviousness:localBuilt };
  }

  /** Terrain slope in percent and relief statistics, computed from the DEM grid. */
  function terrainStats(grid) {
    const {nx,ny,ct,z}=grid, slopePct=new Float32Array(nx*ny); let sum=0,max=0,count=0,minZ=Infinity,maxZ=-Infinity;
    for(let j=0;j<ny;j++) for(let i=0;i<nx;i++){
      const k=j*nx+i, l=z[j*nx+Math.max(0,i-1)], r=z[j*nx+Math.min(nx-1,i+1)];
      const u=z[Math.max(0,j-1)*nx+i], d=z[Math.min(ny-1,j+1)*nx+i];
      const sx=(r-l)/(ct*(i===0||i===nx-1?1:2)), sy=(d-u)/(ct*(j===0||j===ny-1?1:2));
      const pct=100*Math.hypot(sx,sy); slopePct[k]=pct;
      if (!grid.mask || grid.mask[k]) { sum+=pct; max=Math.max(max,pct); count++; minZ=Math.min(minZ,z[k]); maxZ=Math.max(maxZ,z[k]); }
    }
    grid.slopePct=slopePct;
    return {meanSlopePct:sum/count,maxSlopePct:max,reliefM:maxZ-minZ};
  }

  /** Spatial CN: infrastructure/impervious fraction blends CN 98 with pervious land response. */
  function assignCurveNumbers(grid, classified, perviousCN=80) {
    const N=grid.nx*grid.ny, cn=new Float32Array(N), imperv=classified.imperviousness||new Float32Array(N);
    if(!grid.slopePct) terrainStats(grid);
    for(let k=0;k<N;k++){
      if(classified.cls[k]===0){ cn[k]=98; continue; }
      const base=classified.cls[k]===1?68:perviousCN;
      const f=Math.max(0,Math.min(1,imperv[k]));
      // Blended CN represents nearby sub-cell hardscape share; steepness is deliberately not used to inflate CN.
      cn[k]=Math.max(40,Math.min(98,base*(1-f)+98*f));
    }
    return cn;
  }

  /** Screening Manning n estimates by mapped hardscape, green cover, and other pervious land. */
  function assignManningRoughness(cls) {
    const values = [0.02, 0.15, 0.05], roughness = new Float32Array(cls.length);
    for (let k = 0; k < cls.length; k++) {
      if (cls[k] >= values.length) throw new Error('Unknown land-cover class for Manning roughness.');
      roughness[k] = values[cls[k]];
    }
    return roughness;
  }

  /** Choose cell width from land-cover density and terrain slope complexity, within practical limits. */
  function recommendCellSize(grid, classified, requested=10) {
    const stats=terrainStats(grid), n=grid.nx*grid.ny, built=classified.imperviousness||[];
    let meanBuilt=0,count=0;
    for(let k=0;k<n;k++) if(!grid.mask||grid.mask[k]) { meanBuilt+=built[k]||0; count++; }
    meanBuilt/=count||1;
    const rough=Math.max(0,Math.min(1,stats.meanSlopePct/8));
    const factor=1.18-0.28*meanBuilt-0.18*rough;
    const areaFloor=grid.W&&grid.H?Math.sqrt(grid.W*grid.H/12000):5;
    return Math.max(5,areaFloor,Math.min(20,requested*factor));
  }

  /** Rainfall for a point: returns hourly mm and the event date. */
  async function rainfall(lat, lon, mode, date) {
    const end = new Date(Date.now() - 8 * 864e5);
    const iso = d => d.toISOString().slice(0, 10);
    let day = date;
    if (mode === 'auto') {
      const start = new Date(end.getUTCFullYear() - 10, 0, 1);
      const r = await fetch(`/api/weather?lat=${lat}&lon=${lon}&granularity=daily&start=${iso(start)}&end=${iso(end)}`);
      if (!r.ok) throw new Error(`Rainfall archive returned HTTP ${r.status}.`);
      const j = await r.json();
      const p = j.daily.precipitation_sum, t = j.daily.time;
      let best = -1, bi = -1;
      for (let i = 0; i < p.length; i++) if (p[i] != null && p[i] > best) { best = p[i]; bi = i; }
      if (bi < 0) throw new Error('No rainfall records for this location.');
      day = t[bi];
    }
    const r2 = await fetch(`/api/weather?lat=${lat}&lon=${lon}&granularity=hourly&start=${day}&end=${day}`);
    if (!r2.ok) throw new Error(`Hourly rainfall returned HTTP ${r2.status}.`);
    const h = (await r2.json()).hourly;
    const mm = h.precipitation.map(v => v || 0);
    return { date: day, hours: mm, total: mm.reduce((a, b) => a + b, 0), mode };
  }

  return { buildTerrain, maskForGeometry, fetchFeatures, toFeatures, classify, rainfall, terrainStats, assignCurveNumbers, assignManningRoughness, recommendCellSize, mPerDegLon, mPerDegLat };
})();
