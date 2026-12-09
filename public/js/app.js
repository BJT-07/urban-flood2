/* Urban Flood Simulator: UI, map, results animation and exports. */
(function () {
  'use strict';
  const $ = id => document.getElementById(id);
  const { hazardClass } = FloodEngine;
  const MAX_AREA_KM2 = 9;
  const DEFAULT_CELL_SIZE = 10;
  const DEFAULT_PERVIOUS_CN = 80;
  const POST_RAIN_HOURS = 3;

  const RAMP = {
    depth: [[0,232,244,251],[0.2,127,191,230],[0.5,42,127,193],[1,11,46,107]],
    vel:   [[0,255,247,188],[0.5,253,141,60],[1,227,26,28]],
    earth: [[0,38,88,64],[0.35,120,150,96],[0.7,205,190,140],[1,246,244,236]]
  };
  const HAZ = [[0,0,0],[154,209,245],[43,127,208],[179,38,30]];
  const HAZ_NAMES = ['Dry', 'Shallow (5–15 cm)', 'Moderate (15–50 cm)', 'High (>50 cm or depth×velocity ≥ 0.46 m²/s)'];
  const COVER = [[60,66,80],[79,157,90],[216,200,144]];
  const COVER_NAMES = ['Impervious (roofs, roads)', 'Green cover', 'Other pervious'];

  function ramp(t, stops) {
    t = Math.max(0, Math.min(1, t));
    for (let i = 1; i < stops.length; i++) {
      if (t <= stops[i][0]) {
        const a = stops[i-1], b = stops[i], u = (t - a[0]) / ((b[0] - a[0]) || 1);
        return [a[1] + (b[1]-a[1])*u, a[2] + (b[2]-a[2])*u, a[3] + (b[3]-a[3])*u];
      }
    }
    const l = stops[stops.length-1]; return [l[1], l[2], l[3]];
  }
  const fm = (x, d = 0) => Number.isFinite(x) ? x.toLocaleString(undefined, { maximumFractionDigits: d }) : '–';
  const escapeHtml = value => String(value).replace(/[&<>"']/g, ch => ({ '&':'&amp;', '<':'&lt;', '>':'&gt;', '"':'&quot;', "'":'&#39;' }[ch]));
  const log = (msg, cls) => {
    const d = document.createElement('div'); d.textContent = msg; if (cls) d.className = cls;
    $('log').appendChild(d); $('log').scrollTop = 1e9;
  };
  const setProgress = (f, msg) => {
    $('bar').style.width = Math.round(100 * Math.max(0, Math.min(1, f))) + '%';
    if (msg) $('progressMsg').textContent = msg;
  };

  const map = L.map('map', { zoomControl: true, preferCanvas: true, maxZoom: 19 }).setView([12.9716, 77.5946], 11);
  const satelliteLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, attribution: 'Tiles &copy; Esri — Source: Esri, Maxar, Earthstar Geographics, and the GIS User Community'
  });
  const terrainLayer = L.tileLayer('https://server.arcgisonline.com/ArcGIS/rest/services/World_Topo_Map/MapServer/tile/{z}/{y}/{x}', {
    maxZoom: 19, attribution: 'Tiles &copy; Esri'
  });
  satelliteLayer.addTo(map);
  L.control.layers({ 'Satellite view': satelliteLayer, 'Terrain view': terrainLayer }, null, { position: 'topright' }).addTo(map);
  const BBMP_VIEW = L.latLngBounds([[12.72, 77.36], [13.25, 77.86]]);
  map.setMaxBounds(BBMP_VIEW); map.options.maxBoundsViscosity = 1.0;
  map.setMinZoom(10);

  const APP = { bbox: null, rect: null, grid: null, rain: null, res: null, frame: 0, overlay: null, timer: null, worker: null, bbmp: null, boundaryLayer: null, outsideMask: null, selectedRegion: null };

  // BBMP ward polygons (DataMeet; 2022 delimitation, 243 wards). Used for geographic clipping.
  async function loadBBMPBoundary() {
    try {
      const r = await fetch('/api/bbmp-boundary'); if (!r.ok) throw new Error('HTTP ' + r.status);
      APP.bbmp = await r.json();
      APP.boundaryLayer = L.geoJSON(APP.bbmp, {
        style: { color: '#ffd166', weight: 1.4, opacity: .9, fillColor: '#ffd166', fillOpacity: .03 },
        onEachFeature: (feature, layer) => {
          const name = wardName(feature);
          const tooltip = document.createElement('span');
          tooltip.textContent = `${name} — click to select`;
          layer.bindTooltip(tooltip, { sticky: true });
          layer.on('mouseover', e => {
            if (APP.selectedRegion && APP.selectedRegion.feature === feature) return;
            e.target.setStyle({ color: '#fff', weight: 2, fillOpacity: .18 });
          });
          layer.on('mouseout', e => {
            if (APP.selectedRegion && APP.selectedRegion.feature === feature) return;
            APP.boundaryLayer.resetStyle(e.target);
          });
          layer.on('click', e => {
            if (drawMode) return;
            const bounds = layer.getBounds();
            const b = { s: bounds.getSouth(), w: bounds.getWest(), n: bounds.getNorth(), e: bounds.getEast() };
            const region = { feature, layer, name, areaKm2: geometryAreaKm2(feature.geometry) };
            if (!setBBox(b, true, region)) return;
            $('regionPreset').value = '';
            $('search').value = name;
            log(`Selected ${name} ward (${fm(region.areaKm2, 2)} km²); the model follows its polygon boundary.`);
          });
        }
      }).addTo(map);
      // Even-odd polygon mask: BBMP exterior rings become holes in a rectangle, so only BBMP remains bright.
      const outer = [[12.72,77.36],[12.72,77.86],[13.25,77.86],[13.25,77.36]];
      const holes = [];
      APP.bbmp.features.forEach(f => { const g=f.geometry; if (!g) return; const polys=g.type==='Polygon'?[g.coordinates]:g.type==='MultiPolygon'?g.coordinates:[]; polys.forEach(poly => { if (poly[0]) holes.push(poly[0].map(pt => [pt[1],pt[0]])); }); });
      APP.outsideMask = L.polygon([outer, ...holes], { stroke:false, fillColor:'#111820', fillOpacity:.62, fillRule:'evenodd', interactive:false }).addTo(map);
      APP.outsideMask.bringToFront(); APP.boundaryLayer.bringToFront();
      map.fitBounds(APP.boundaryLayer.getBounds(), { padding: [12, 12] });
      $('areaInfo').textContent = 'Click a ward to select its boundary, choose a neighbourhood preset, or draw a study rectangle.';
      log('BBMP boundary loaded: DataMeet 243-ward dataset (2022 delimitation).');
    } catch (e) { $('areaInfo').innerHTML = '<span class="warn">BBMP boundary could not be loaded. Check internet/server connection; area selection is disabled until it loads.</span>'; log('BBMP boundary unavailable: ' + e.message, 'err'); }
  }
  function pointInRing(lon, lat, ring) {
    let inside = false; for (let i = 0, j = ring.length - 1; i < ring.length; j = i++) {
      const xi = ring[i][0], yi = ring[i][1], xj = ring[j][0], yj = ring[j][1];
      const hit = ((yi > lat) !== (yj > lat)) && (lon < (xj - xi) * (lat - yi) / ((yj - yi) || 1e-12) + xi);
      if (hit) inside = !inside;
    } return inside;
  }
  function pointInBBMP(lat, lon) {
    if (!APP.bbmp) return false;
    return APP.bbmp.features.some(f => {
      const g = f.geometry; if (!g) return false;
      const polys = g.type === 'Polygon' ? [g.coordinates] : g.type === 'MultiPolygon' ? g.coordinates : [];
      return polys.some(poly => pointInRing(lon, lat, poly[0]) && !poly.slice(1).some(r => pointInRing(lon, lat, r)));
    });
  }
  function bboxInsideBBMP(b) {
    // Sample at roughly 100 m spacing, including corners and edges, to reject boxes crossing outside BBMP.
    const lat = (b.s + b.n) / 2, widthM = (b.e - b.w) * GIS.mPerDegLon(lat), heightM = (b.n - b.s) * GIS.mPerDegLat;
    const nx = Math.max(4, Math.ceil(widthM / 100)), ny = Math.max(4, Math.ceil(heightM / 100));
    for (let iy = 0; iy <= ny; iy++) for (let ix = 0; ix <= nx; ix++)
      if (!pointInBBMP(b.s + (b.n - b.s) * iy / ny, b.w + (b.e - b.w) * ix / nx)) return false;
    return true;
  }

  /* ---------- area ---------- */
  function bboxOf(a, b) {
    return { s: Math.min(a.lat, b.lat), n: Math.max(a.lat, b.lat), w: Math.min(a.lng, b.lng), e: Math.max(a.lng, b.lng) };
  }
  function areaKm2(b) {
    const mLon = GIS.mPerDegLon((b.s + b.n) / 2), mLat = GIS.mPerDegLat;
    return ((b.e - b.w) * mLon) * ((b.n - b.s) * mLat) / 1e6;
  }
  function geometryAreaKm2(geometry) {
    const polygons = geometry.type === 'Polygon' ? [geometry.coordinates] :
      geometry.type === 'MultiPolygon' ? geometry.coordinates : [];
    if (!polygons.length) throw new Error('Selected ward has no supported polygon geometry.');
    const rings = polygons.reduce((all, polygon) => all.concat(polygon), []);
    const lats = rings.reduce((all, ring) => all.concat(ring.map(point => point[1])), []);
    const mLon = GIS.mPerDegLon((Math.min(...lats) + Math.max(...lats)) / 2);
    const ringArea = ring => {
      let sum = 0;
      for (let i = 0; i < ring.length; i++) {
        const next = ring[(i + 1) % ring.length];
        sum += ring[i][0] * mLon * next[1] * GIS.mPerDegLat - next[0] * mLon * ring[i][1] * GIS.mPerDegLat;
      }
      return Math.abs(sum / 2);
    };
    return polygons.reduce((area, polygon) =>
      area + (polygon.length ? ringArea(polygon[0]) - polygon.slice(1).reduce((holes, ring) => holes + ringArea(ring), 0) : 0), 0
    ) / 1e6;
  }
  function wardName(feature) {
    const properties = feature.properties || {};
    return properties.KGISWardName || `Ward ${properties.KGISWardNo || ''}`.trim();
  }
  function updateWardStyles() {
    if (!APP.boundaryLayer) return;
    APP.boundaryLayer.eachLayer(layer => {
      const selected = APP.selectedRegion && APP.selectedRegion.feature === layer.feature;
      layer.setStyle(selected
        ? { color: '#00e5ff', weight: 3, opacity: 1, fillColor: '#00e5ff', fillOpacity: .2 }
        : { color: '#ffd166', weight: 1.4, opacity: .9, fillColor: '#ffd166', fillOpacity: .03 });
    });
    if (APP.selectedRegion) APP.selectedRegion.layer.bringToFront();
  }
  function selectedAreaKm2() {
    return APP.selectedRegion ? APP.selectedRegion.areaKm2 : APP.bbox ? areaKm2(APP.bbox) : 0;
  }
  function setBBox(b, fit, region) {
    if (!region && !bboxInsideBBMP(b)) { log('Selected rectangle extends outside the BBMP boundary. Choose a smaller area fully inside BBMP.', 'warn'); return false; }
    APP.bbox = b;
    APP.selectedRegion = region || null;
    const bounds = [[b.s, b.w], [b.n, b.e]];
    if (region) {
      if (APP.rect) { map.removeLayer(APP.rect); APP.rect = null; }
    } else if (APP.rect) APP.rect.setBounds(bounds);
    else APP.rect = L.rectangle(bounds, { color: '#0d5c8a', weight: 2, fillOpacity: 0.06 }).addTo(map);
    updateWardStyles();
    if (fit) map.fitBounds(bounds, { padding: [20, 20] });
    const a = selectedAreaKm2();
    $('areaInfo').innerHTML = region
      ? `<b>${escapeHtml(region.name)}</b> ward selected (${fm(a, 2)} km²); simulation is clipped to its boundary.` +
        (a > MAX_AREA_KM2 ? `<br><span class="warn">Above ${MAX_AREA_KM2} km². Select a smaller area for an in-browser run.</span>` : '')
      : `<b>${fm(a, 2)} km²</b> selected (${fm(b.s, 4)}, ${fm(b.w, 4)}) to (${fm(b.n, 4)}, ${fm(b.e, 4)}).` +
      (a > MAX_AREA_KM2 ? `<br><span class="warn">Above ${MAX_AREA_KM2} km². Select a smaller area for an in-browser run.</span>` : '');
    $('btnTerrain').disabled = a > MAX_AREA_KM2;
    resetResults();
    return true;
  }
  function clearArea() {
    APP.bbox = null;
    APP.selectedRegion = null;
    if (APP.rect) { map.removeLayer(APP.rect); APP.rect = null; }
    $('regionPreset').value = '';
    updateWardStyles();
    $('areaInfo').textContent = 'No area selected.';
    $('btnTerrain').disabled = true;
    resetResults();
  }

  let drawMode = false, drawing = false, anchor = null;
  $('drawBtn').onclick = () => {
    if (!APP.bbmp) { log('Wait for the BBMP boundary to load before selecting an area.', 'warn'); return; }
    drawMode = true; map.dragging.disable(); map.getContainer().style.cursor = 'crosshair';
    log('Drag a rectangle on the map.');
  };
  $('clearBtn').onclick = clearArea;
  map.on('mousedown', e => { if (!drawMode) return; drawing = true; anchor = e.latlng; });
  map.on('mousemove', e => {
    if (!drawing) return;
    const b = bboxOf(anchor, e.latlng);
    if (APP.rect) APP.rect.setBounds([[b.s, b.w], [b.n, b.e]]);
    else APP.rect = L.rectangle([[b.s, b.w], [b.n, b.e]], { color: '#0d5c8a', weight: 2, fillOpacity: 0.06 }).addTo(map);
  });
  map.on('mouseup', e => {
    if (!drawing) return;
    drawing = false; drawMode = false; map.dragging.enable(); map.getContainer().style.cursor = '';
    const b = bboxOf(anchor, e.latlng);
    if (b.n - b.s < 1e-4 || b.e - b.w < 1e-4) { log('Area too small. Drag a larger rectangle.', 'warn'); clearArea(); return; }
    if (setBBox(b, false)) log(`Area selected inside BBMP: ${fm(areaKm2(b), 2)} km².`);
    else if (APP.rect) {
      if (APP.selectedRegion) { map.removeLayer(APP.rect); APP.rect = null; }
      else if (APP.bbox) APP.rect.setBounds([[APP.bbox.s, APP.bbox.w], [APP.bbox.n, APP.bbox.e]]);
      else { map.removeLayer(APP.rect); APP.rect = null; }
    }
  });

  $('searchBtn').onclick = async () => {
    const q = $('search').value.trim(); if (!q) return;
    try {
      if (!APP.bbmp) throw new Error('BBMP boundary is not loaded yet.');
      const r = await fetch('/api/geocode?q=' + encodeURIComponent(q));
      if (!r.ok) throw new Error('Geocoder returned HTTP ' + r.status);
      const j = await r.json();
      if (!j.length) throw new Error('No place found for "' + q + '".');
      if (!pointInBBMP(+j[0].lat, +j[0].lon)) throw new Error('That result is outside the BBMP municipal boundary. Search for a Bengaluru locality inside BBMP.');
      const bb = j[0].boundingbox;
      map.fitBounds([[+bb[0], +bb[2]], [+bb[1], +bb[3]]]);
      log('Moved map to ' + j[0].display_name.split(',').slice(0, 3).join(','));
    } catch (err) { log(err.message, 'err'); }
  };
  $('search').addEventListener('keydown', e => { if (e.key === 'Enter') $('searchBtn').click(); });

  const REGIONS = {
    koramangala: [12.9352, 77.6245], whitefield: [12.9698, 77.7500], indiranagar: [12.9784, 77.6408],
    marathahalli: [12.9560, 77.7010], yelahanka: [13.1007, 77.5963], rajajinagar: [13.0105, 77.5550],
    jayanagar: [12.9250, 77.5830], hsr: [12.9116, 77.6389], hebbal: [13.0358, 77.5970], vijayanagar: [12.9719, 77.5350]
  };
  $('regionPreset').onchange = () => {
    const key = $('regionPreset').value; if (!key) return;
    if (!APP.bbmp) { log('BBMP boundary is still loading.', 'warn'); $('regionPreset').value = ''; return; }
    const [lat, lon] = REGIONS[key]; let half = 450, b;
    do { const dLat = half / GIS.mPerDegLat, dLon = half / GIS.mPerDegLon(lat); b = { s: lat-dLat, n: lat+dLat, w: lon-dLon, e: lon+dLon }; if (bboxInsideBBMP(b)) break; half -= 50; } while (half >= 200);
    if (half < 200 || !setBBox(b, true)) { $('regionPreset').value = ''; log('Could not create a neighbourhood window fully inside the BBMP boundary.', 'warn'); return; }
    $('search').value = $('regionPreset').selectedOptions[0].textContent;
    log('Loaded ' + $('regionPreset').selectedOptions[0].textContent + ' neighbourhood study window (' + (half*2) + ' m × ' + (half*2) + ' m), fitted inside BBMP.');
  };
  loadBBMPBoundary();

  /* ---------- settings ---------- */
  function settings() {
    return {
      cell: DEFAULT_CELL_SIZE,
      cnDef: DEFAULT_PERVIOUS_CN,
      rainMode: $('rainMode').value,
      rainDate: $('rainDate').value
    };
  }
  $('rainMode').onchange = () => { $('rainDate').hidden = $('rainMode').value !== 'date'; };
  $('rainDate').hidden = true;
  $('rainDate').max = new Date(Date.now() - 8 * 864e5).toISOString().slice(0, 10);

  /* ---------- step 1: terrain and land cover ---------- */
  function resetResults() {
    if (APP.worker) { APP.worker.terminate(); APP.worker = null; }
    APP.grid = null; APP.rain = null; APP.res = null;
    $('btnRain').disabled = true; $('btnRun').disabled = true;
    $('terrainInfo').textContent = ''; $('rainInfo').textContent = '';
    $('resultsPanel').hidden = true;
    stopPlay(); removeOverlay(); $('legend').innerHTML = '';
    drawHyeto(null);
  }

  $('btnTerrain').onclick = async () => {
    if (!APP.bbox) return;
    const bbox = APP.bbox, region = APP.selectedRegion;
    const s = settings();
    $('btnTerrain').disabled = true; setProgress(0, 'Starting…');
    try {
      log(`Fetching terrain at about ${s.cell} m cells…`);
      const g = await GIS.buildTerrain(bbox, s.cell, (f, msg) => setProgress(0.5 * f, msg));
      if (APP.bbox !== bbox || APP.selectedRegion !== region) throw new Error('Area selection changed while data was loading. Fetch terrain again for the selected area.');
      if (region) {
        g.mask = GIS.maskForGeometry(g, bbox, region.feature.geometry);
        if (!g.mask.some(active => active)) throw new Error('The selected ward is smaller than the model grid. Choose another ward or draw a study area.');
      }
      setProgress(0.55, 'Fetching OpenStreetMap buildings, roads and green areas…');
      const els = await GIS.fetchFeatures(bbox);
      if (APP.bbox !== bbox || APP.selectedRegion !== region) throw new Error('Area selection changed while data was loading. Fetch terrain again for the selected area.');
      const feats = GIS.toFeatures(els, bbox, g.mLon, g.mLat);
      log(`OSM: ${feats.buildings.length} buildings, ${feats.roads.length} road segments, ${feats.greens.length} green areas.`);
      setProgress(0.9, 'Classifying land cover…');
      let cl = GIS.classify(g, feats);
      // Choose grid resolution from observed terrain roughness and built-up density, then rebuild once.
      const adaptiveCell = GIS.recommendCellSize(g, cl, s.cell);
      if (Math.abs(adaptiveCell - g.ct) / g.ct > 0.15) {
        log(`Adapting grid to ${adaptiveCell.toFixed(1)} m using slope and infrastructure density…`);
        setProgress(0.72, 'Refining grid for local terrain and built-up density…');
        const refined = await GIS.buildTerrain(bbox, adaptiveCell, (f, msg) => setProgress(0.72 + 0.18*f, msg));
        if (APP.bbox !== bbox || APP.selectedRegion !== region) throw new Error('Area selection changed while data was loading. Fetch terrain again for the selected area.');
        if (region) {
          refined.mask = GIS.maskForGeometry(refined, bbox, region.feature.geometry);
          if (!refined.mask.some(active => active)) throw new Error('The selected ward is smaller than the model grid. Choose another ward or draw a study area.');
        }
        cl = GIS.classify(refined, feats);
        Object.assign(g, refined);
      }
      g.cls = cl.cls; g.imperviousness = cl.imperviousness; g.cn = GIS.assignCurveNumbers(g, cl, s.cnDef);
      g.manningN = GIS.assignManningRoughness(g.cls);
      g.terrainStats = GIS.terrainStats(g);
      APP.grid = g; APP.res = null;
      const N = g.nx * g.ny;
      const activeCells = g.mask ? g.mask.reduce((sum, active) => sum + active, 0) : N;
      const activeStats = { minZ: Infinity, maxZ: -Infinity, minCN: Infinity, maxCN: -Infinity, totalCN: 0, built: 0 };
      for (let k = 0; k < N; k++) {
        if (g.mask && !g.mask[k]) continue;
        activeStats.minZ = Math.min(activeStats.minZ, g.z[k]);
        activeStats.maxZ = Math.max(activeStats.maxZ, g.z[k]);
        activeStats.minCN = Math.min(activeStats.minCN, g.cn[k]);
        activeStats.maxCN = Math.max(activeStats.maxCN, g.cn[k]);
        activeStats.totalCN += g.cn[k];
        activeStats.built += g.imperviousness[k];
      }
      $('terrainInfo').innerHTML =
        `<b>${g.nx} × ${g.ny} grid cells</b> at ${fm(g.ct, 1)} m actual cells (requested ${fm(g.requestedCellSize)} m; ${fm(g.nx * g.ct)} × ${fm(g.H)} m).` +
        (g.mask ? `<br>${fm(activeCells)} cells inside the selected ward boundary.` : '') + '<br>' +
        `Elevation ${fm(activeStats.minZ, 1)}–${fm(activeStats.maxZ, 1)} m, open terrain zoom ${g.zoom}.<br>` +
        `Cover: ${fm(100 * cl.counts[0] / activeCells)}% mapped impervious, ${fm(100 * cl.counts[1] / activeCells)}% green, ${fm(100 * cl.counts[2] / activeCells)}% other pervious.<br>` +
        `Adaptive CN: ${fm(activeStats.minCN,1)}–${fm(activeStats.maxCN,1)} (mean ${fm(activeStats.totalCN/activeCells,1)}); mean slope ${fm(g.terrainStats.meanSlopePct,1)}%.<br>` +
        `Neighbourhood hardscape index: ${fm(100*activeStats.built/activeCells,1)}%; adaptive grid: ${fm(N)} cells.` +
        (g.nanCount ? `<br><span class="warn">${g.nanCount} cells had no elevation and were set to the mean.</span>` : '');
      showCover();
      $('btnRain').disabled = false;
      log(`Grid ready: ${activeCells} active cells.`);
    } catch (err) { log('Terrain failed: ' + err.message, 'err'); }
    finally { $('btnTerrain').disabled = APP.bbox ? selectedAreaKm2() > MAX_AREA_KM2 : true; setProgress(0, ''); }
  };

  function showCover() {
    const g = APP.grid;
    drawOverlay(g.nx, g.ny, k => { const c = COVER[g.cls[k]]; return [c[0], c[1], c[2], 170]; }, 'cover');
    $('legend').innerHTML = COVER_NAMES.map((n, i) => `<span class="chip"><span class="sw" style="background:rgb(${COVER[i].join(',')})"></span>${n}</span>`).join('');
  }

  /* ---------- step 2: rainfall ---------- */
  $('btnRain').onclick = async () => {
    if (!APP.grid) return;
    const s = settings();
    if (s.rainMode === 'date' && !s.rainDate) { log('Pick a date for the rainfall event.', 'err'); return; }
    const c = { lat: (APP.bbox.s + APP.bbox.n) / 2, lon: (APP.bbox.w + APP.bbox.e) / 2 };
    $('btnRain').disabled = true;
    try {
      log(s.rainMode === 'auto' ? 'Searching the last 10 years for the largest rainfall day…' : `Loading rainfall for ${s.rainDate}…`);
      APP.rain = await GIS.rainfall(c.lat.toFixed(4), c.lon.toFixed(4), s.rainMode, s.rainDate);
      const peakH = Math.max(...APP.rain.hours);
      $('rainInfo').innerHTML = `<b>${APP.rain.date}</b>: ${fm(APP.rain.total, 1)} mm in 24 h, peak hour ${fm(peakH, 1)} mm.<br>` +
        `<span class="sub-note">Hourly ERA5 reanalysis (Open-Meteo), applied uniformly across the area.</span>`;
      drawHyeto(APP.rain);
      $('btnRun').disabled = false;
      log(`Rainfall loaded for ${APP.rain.date}: ${fm(APP.rain.total, 1)} mm.`);
    } catch (err) { log('Rainfall failed: ' + err.message, 'err'); }
    finally { $('btnRain').disabled = false; }
  };

  function drawHyeto(r) {
    const c = $('hyeto'), x = c.getContext('2d'), W = c.width, H = c.height;
    x.clearRect(0, 0, W, H);
    if (!r) { c.hidden = true; return; }
    c.hidden = false;
    const max = Math.max(1, ...r.hours), bw = W / r.hours.length;
    const base = H - 14;
    x.strokeStyle = 'rgba(110,150,175,.35)'; x.lineWidth = 1; x.beginPath(); x.moveTo(0,base); x.lineTo(W,base); x.stroke();
    x.beginPath(); x.moveTo(0,base);
    r.hours.forEach((v,i) => x.lineTo((i+.5)*bw, base - (v/max)*(H-20)));
    x.lineTo(W,base); x.closePath();
    const grad=x.createLinearGradient(0,8,0,H); grad.addColorStop(0,'rgba(28,132,190,.72)'); grad.addColorStop(1,'rgba(28,132,190,.08)');
    x.fillStyle=grad; x.fill(); x.strokeStyle='#2387b8'; x.lineWidth=2; x.stroke();
    r.hours.forEach((v,i)=>{ if(v<=0) return; const h=(v/max)*(H-20); x.fillStyle='rgba(22,111,166,.85)'; x.beginPath(); x.arc((i+.5)*bw,base-h,2.2,0,Math.PI*2); x.fill(); });
    x.fillStyle = getComputedStyle(document.documentElement).getPropertyValue('--muted').trim();
    x.font = '11px Inter, system-ui, sans-serif';
    x.fillText('hour 0', 2, H - 2);
    x.fillText('hour 23', W - 44, H - 2);
  }

  /* ---------- step 3: run the model ---------- */
  $('btnRun').onclick = () => {
    if (!APP.grid || !APP.rain) return;
    const g = APP.grid, s = settings();
    const N = g.nx * g.ny;
    const cn = g.cn || GIS.assignCurveNumbers(g, { cls:g.cls, imperviousness:g.imperviousness }, s.cnDef);
    if (APP.worker) APP.worker.terminate();
    const w = new Worker('js/worker.js');
    APP.worker = w;
    $('btnRun').disabled = true; setProgress(0, 'Running the model…');
    const activeCells = g.mask ? g.mask.reduce((sum, active) => sum + active, 0) : N;
    log(`Running model: ${activeCells} active cells; spatial CN ${Math.min(...cn).toFixed(1)}–${Math.max(...cn).toFixed(1)}; land-cover Manning n ${Math.min(...g.manningN).toFixed(3)}–${Math.max(...g.manningN).toFixed(3)}; ${APP.rain.hours.length} h rain + up to ${POST_RAIN_HOURS} h after rain.`);
    w.onmessage = ev => {
      const m = ev.data;
      if (m.type === 'progress') setProgress(m.value, `Simulating… ${Math.round(100 * m.value)}%`);
      else if (m.type === 'done') {
        APP.res = m.result; APP.res.P = APP.rain.total;
        w.terminate(); APP.worker = null;
        setProgress(1, 'Done');
        setupResults();
        log(`Simulation finished: ${m.result.times.length} frames, mass balance error ${(m.result.stats.balanceError * 100).toExponential(1)}%.`);
        $('btnRun').disabled = false;
      } else if (m.type === 'error') {
        log('Model error: ' + m.message, 'err'); setProgress(0, '');
        $('btnRun').disabled = false;
      }
    };
    w.onerror = e => { log('Worker error: ' + (e.message || 'unknown'), 'err'); $('btnRun').disabled = false; };
    w.postMessage({
      nx: g.nx, ny: g.ny, ct: g.ct, z: g.z, cn, mask: g.mask, rain: APP.rain.hours,
      n: g.manningN, extraHours: POST_RAIN_HOURS, frames: 60
    });
  };

  /* ---------- results ---------- */
  function setupResults() {
    const R = APP.res, st = R.stats;
    $('resultsPanel').hidden = false;
    const slider = $('frame');
    slider.max = R.times.length - 1;
    // start on the frame with the largest total water on the ground
    let best = 0, bestV = -1;
    for (let f = 0; f < R.times.length; f++) {
      let tot = 0; const d = R.depthFrames[f]; for (let k = 0; k < d.length; k++) tot += d[k];
      if (tot > bestV) { bestV = tot; best = f; }
    }
    slider.value = best; APP.frame = best;
    $('stats').innerHTML = [
      ['Rain (event total)', `${fm(R.P, 1)} mm`],
      ['Rain volume', `${fm(st.rainVolume)} m³`],
      ['Surface runoff', `${fm(st.runoffVolume)} m³ (${fm(100 * st.runoffVolume / st.rainVolume)}%)`],
      ['Infiltration', `${fm(st.infiltration)} m³`],
      ['Stored in depressions at end', `${fm(st.storedAtEnd)} m³`],
      ['Left the area', `${fm(st.outflow)} m³`],
      ['Peak outflow', `${fm(st.peakOutflow, 2)} m³/s`],
      ['Max ever flooded area (≥5 cm)', `${fm(st.floodedArea)} m²`],
      ['Max depth anywhere', `${fm(Math.max(...R.maxDepth), 2)} m`],
      ['Max velocity anywhere', `${fm(Math.max(...R.maxVel), 2)} m/s`],
      ['Simulated time', `${fm(st.simHours, 1)} h`],
      ['Mass balance error', `${(st.balanceError * 100).toExponential(1)}%`]
    ].map(([a, b]) => `<div>${a}</div><b>${b}</b>`).join('');
    showFrame();
  }

  function showFrame() {
    const R = APP.res; if (!R) return;
    const f = APP.frame;
    const t = R.times[f];
    const clock = APP.rain ? `${String(Math.floor(t)).padStart(2, '0')}:${String(Math.round((t % 1) * 60) % 60).padStart(2, '0')}` : `${t.toFixed(2)} h`;
    $('clock').textContent = `${APP.rain ? APP.rain.date + ' ' : ''}t = ${clock}`;
    renderLayer();
  }

  $('frame').oninput = e => { APP.frame = +e.target.value; showFrame(); };
  function stopPlay() { if (APP.timer) { clearInterval(APP.timer); APP.timer = null; } $('playBtn').textContent = 'Play'; }
  $('playBtn').onclick = () => {
    if (APP.timer) return stopPlay();
    $('playBtn').textContent = 'Pause';
    const ms = +$('speed').value;
    APP.timer = setInterval(() => {
      const max = APP.res.times.length - 1;
      APP.frame = APP.frame >= max ? 0 : APP.frame + 1;
      $('frame').value = APP.frame; showFrame();
    }, ms);
  };
  $('speed').onchange = () => { if (APP.timer) { stopPlay(); $('playBtn').click(); } };
  $('layer').onchange = () => renderLayer();

  function renderLayer() {
    const R = APP.res, g = APP.grid, layer = $('layer').value, f = APP.frame;
    const N = g.nx * g.ny;
    const depth = layer === 'maxdepth' ? R.maxDepth : R.depthFrames[f];
    const vx = R.vxFrames[f], vy = R.vyFrames[f];
    const names = { depth: 'Flood depth', velocity: 'Flow velocity', hazard: 'Hazard class', maxdepth: 'Maximum depth (whole event)', maxhazard: 'Maximum hazard (whole event)' };
    let legend = '';
    if (layer === 'depth' || layer === 'maxdepth') {
      legend = `<span>0 m</span><div class="ramp" style="background:linear-gradient(to right,rgb(232,244,251),rgb(127,191,230),rgb(42,127,193),rgb(11,46,107))"></div><span>1.5+ m</span>`;
    } else if (layer === 'velocity') {
      legend = `<span>0 m/s</span><div class="ramp" style="background:linear-gradient(to right,rgb(255,247,188),rgb(253,141,60),rgb(227,26,28))"></div><span>2+ m/s</span>`;
    } else {
      legend = HAZ_NAMES.map((n, i) => i ? `<span class="chip"><span class="sw" style="background:rgb(${HAZ[i].join(',')})"></span>${n}</span>` : '').join('');
    }
    $('legend').innerHTML = `<div class="legend-title">${names[layer]}</div><div class="legend-row">${legend}</div>`;
    drawOverlay(g.nx, g.ny, k => {
      const h = depth[k];
      if (layer === 'depth' || layer === 'maxdepth') {
        if (h < 0.02) return [0,0,0,0];
        const c = ramp(h / 1.5, RAMP.depth);
        const i = k % g.nx, j = Math.floor(k / g.nx);
        const left = i ? depth[k-1] : h, right = i+1<g.nx ? depth[k+1] : h;
        const up = j ? depth[k-g.nx] : h, down = j+1<g.ny ? depth[k+g.nx] : h;
        const light = Math.max(-0.22, Math.min(0.22, ((left-right) + (up-down)) * 0.32));
        return [Math.max(0,Math.min(255,c[0]*(1+light))), Math.max(0,Math.min(255,c[1]*(1+light))), Math.max(0,Math.min(255,c[2]*(1+light))), 225];
      }
      if (layer === 'velocity') {
        if (h < 0.02) return [0,0,0,0];
        const c = ramp(Math.hypot(vx[k], vy[k]) / 2, RAMP.vel); return [c[0], c[1], c[2], 225];
      }
      const hz = layer === 'maxhazard' ? R.maxHazard[k] : hazardClass(h, Math.hypot(vx[k], vy[k]));
      if (!hz) return [0,0,0,0];
      return [HAZ[hz][0], HAZ[hz][1], HAZ[hz][2], 235];
    }, layer);
  }

  /* ---------- raster overlay on the map ---------- */
  function drawOverlay(nx, ny, fn, key) {
    const c = document.createElement('canvas'); c.width = nx; c.height = ny;
    const x = c.getContext('2d'), im = x.createImageData(nx, ny), d = im.data;
    for (let k = 0; k < nx * ny; k++) {
      const p = APP.grid && APP.grid.mask && !APP.grid.mask[k] ? [0,0,0,0] : fn(k);
      d[4*k] = p[0]; d[4*k+1] = p[1]; d[4*k+2] = p[2]; d[4*k+3] = p[3];
    }
    x.putImageData(im, 0, 0);
    const b = APP.bbox, url = c.toDataURL();
    if (APP.overlay) APP.overlay.setUrl(url);
    else APP.overlay = L.imageOverlay(url, [[b.s, b.w], [b.n, b.e]], { opacity: 0.85, className: 'raster' }).addTo(map);
    APP.overlayKey = key;
  }
  function removeOverlay() { if (APP.overlay) { map.removeLayer(APP.overlay); APP.overlay = null; } }

  /* ---------- exports (downloads work when the app runs locally) ---------- */
  function download(name, text, type) {
    const url = URL.createObjectURL(new Blob([text], { type }));
    const a = document.createElement('a'); a.href = url; a.download = name;
    document.body.appendChild(a); a.click(); a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
  }
  function cellRing(g, b, k) {
    const i = k % g.nx, j = (k - i) / g.nx, dy = g.H / g.ny, mLon = GIS.mPerDegLon((b.s + b.n) / 2), mLat = GIS.mPerDegLat;
    const x0 = i * g.ct, x1 = (i + 1) * g.ct, y0 = g.H - j * dy, y1 = g.H - (j + 1) * dy;
    const ll = (x, y) => [+(b.w + x / mLon).toFixed(7), +(b.s + y / mLat).toFixed(7)];
    return [ll(x0, y0), ll(x1, y0), ll(x1, y1), ll(x0, y1), ll(x0, y0)];
  }
  $('exportGeo').onclick = () => {
    if (!APP.res) return;
    const R = APP.res, g = APP.grid, b = APP.bbox, feats = [];
    const names = ['', 'shallow', 'moderate', 'high'];
    for (let k = 0; k < g.nx * g.ny; k++) {
      if (R.maxDepth[k] < 0.05) continue;
      feats.push({
        type: 'Feature',
        properties: {
          max_depth_m: +R.maxDepth[k].toFixed(3), max_velocity_ms: +R.maxVel[k].toFixed(3), slope_pct: +g.slopePct[k].toFixed(2),
          max_hazard: names[R.maxHazard[k]], first_wet_h: R.firstWetHours[k] < 0 ? null : +R.firstWetHours[k].toFixed(2),
          cover: ['impervious', 'green', 'pervious'][g.cls[k]], cn: +(g.cn ? g.cn[k] : 80).toFixed(1),
          elevation_m: +g.z[k].toFixed(2)
        },
        geometry: { type: 'Polygon', coordinates: [cellRing(g, b, k)] }
      });
    }
    download('flood_cells.geojson', JSON.stringify({ type: 'FeatureCollection', features: feats }), 'application/geo+json');
    log(`Exported ${feats.length} flooded cells as GeoJSON (EPSG:4326).`);
  };
  $('exportCsv').onclick = () => {
    if (!APP.res) return;
    const R = APP.res, g = APP.grid, b = APP.bbox, lines = ['cell_i,cell_j,lon,lat,elevation_m,slope_pct,cover,cn,max_depth_m,max_velocity_ms,max_hazard,first_wet_h'];
    const names = ['', 'shallow', 'moderate', 'high'];
    const mLon = GIS.mPerDegLon((b.s + b.n) / 2), mLat = GIS.mPerDegLat, dy = g.H / g.ny;
    for (let k = 0; k < g.nx * g.ny; k++) {
      const i = k % g.nx, j = (k - i) / g.nx;
      const lon = b.w + (i + 0.5) * g.ct / mLon, lat = b.s + (g.H - (j + 0.5) * dy) / mLat;
      lines.push([i, j, lon.toFixed(6), lat.toFixed(6), g.z[k].toFixed(2), g.slopePct[k].toFixed(2), ['impervious', 'green', 'pervious'][g.cls[k]], (g.cn[k]).toFixed(1),
        R.maxDepth[k].toFixed(3), R.maxVel[k].toFixed(3), names[R.maxHazard[k]], R.firstWetHours[k] < 0 ? '' : R.firstWetHours[k].toFixed(2)].join(','));
    }
    download('flood_cells.csv', lines.join('\n'), 'text/csv');
    log(`Exported ${g.nx * g.ny} cells as CSV.`);
  };

  /* ---------- init ---------- */
  $('rainMode').dispatchEvent(new Event('change'));
  log('Bengaluru mode: wait for BBMP boundary, click a ward, choose a neighbourhood preset, or draw inside BBMP, then fetch terrain.');
})();
