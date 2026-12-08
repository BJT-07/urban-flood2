# Bengaluru Urban Flood Simulator

An end-to-end, open-source web application for urban flood screening:

1. **Choose an area** on an Esri World Imagery satellite basemap. The map is bounded to Bengaluru and visually masks areas outside the BBMP polygon (search or draw a rectangle, up to 9 km²).
2. **Extract GIS data** in the browser:
   - Terrain from open elevation tiles (SRTM / 3DEP, Terrarium encoding), sampled onto a model grid.
   - Buildings, roads and green areas from the Geofabrik Southern India OpenStreetMap PBF, clipped to the selected study box and rasterised to impervious, green and pervious cells. Overpass remains a fallback if the PBF is not installed. Local infrastructure density and DEM slope/roughness adapt the target grid resolution.
   - Historical rainfall from the Open-Meteo ERA5 archive: the largest 24-hour event in the last 10 years, or a date you choose.
3. **Model runoff and water flow**, time-stepped:
   - SCS Curve Number runoff, applied incrementally to the hyetograph.
   - Each cell routes water to its steepest downhill neighbour on the water surface (D8), using Manning's wide-channel equation.
   - Depressions fill before they spill; fluxes are capped so the scheme stays stable and conserves mass.
4. **Visualise** depth, velocity, hazard class and maxima, with an animated timeline, continuous rain-streak overlay, and layered raised water-flow ribbons over satellite imagery.
5. **Export** flooded cells as GeoJSON (EPSG:4326) or CSV.

Everything runs locally. The only network traffic is to the open data services listed below, and it goes through a small local server that caches responses on disk.

## Run it

Requirements: Python 3.9+ and a modern browser. For local PBF extraction, install the optional parser with `pip install -r requirements.txt`.

```bash
cd urban-flood
python3 server.py            # then open http://127.0.0.1:8000
```

The first run for an area extracts and caches its data; repeat runs are fast. The Geofabrik regional PBF is a large download and is not downloaded automatically.

Run the tests (Node 18+):

```bash
node tests/engine.test.js
node tests/pipeline.test.js
```


## Bengaluru configuration

The application opens over Bengaluru and uses the BBMP municipal ward polygons to display and validate study selections. The boundary is loaded by the local server from the DataMeet Municipal Spatial Data repository (`Bangalore/BBMP.GeoJSON`), which documents 243 wards from the 2022 delimitation. The source README identifies the polygons as scraped from KSRSAC and shared under CC BY-SA 2.5 India; review the source terms and provide attribution when redistributing the data. The boundary is a community-curated dataset, not a live BBMP legal-boundary service.

Neighbourhood presets are 900 m × 900 m study windows centred on approximate locality coordinates (Koramangala, Whitefield, Indiranagar, Marathahalli, Yelahanka, Rajajinagar, Jayanagar, HSR Layout, Hebbal and Vijayanagar). These are convenient simulation extents, **not official neighbourhood polygons**. Each window is checked against the loaded BBMP ward polygons before it can be used. Drawn rectangles and geocoding results are similarly constrained.

The default requested cell size is 10 m. GIS preparation automatically coarsens the actual grid when needed to target about 12,000 cells; the interface reports both requested and actual cell sizes. The engine has a separate hard stop at 60,000 cells. Historical rainfall remains the model input (largest daily event in the available archive or a selected historical date).

The visualisation selector offers a 2D scientific raster and a 3D-style shaded depth surface. Flow is drawn as layered, depth-lifted ribbons with shadows and highlights. This remains a 2.5D map overlay, not a perspective 3D terrain/building scene or a change to the underlying hydraulics. Rainfall is animated as intensity-dependent streaks clipped to the BBMP outline; the hyetograph is drawn as a continuous intensity curve.

## Data sources

| Data | Source | Access |
|---|---|---|
| Elevation | Terrarium tiles hosted by the AWS Open Data programme (built from SRTM, 3DEP and other open DEMs) | `s3.amazonaws.com/elevation-tiles-prod` |
| Buildings, roads, green areas | OpenStreetMap, © OpenStreetMap contributors (ODbL) | Geofabrik Southern India PBF (`download.geofabrik.de/asia/india/southern-zone-latest.osm.pbf`); Overpass fallback |
| Basemap | Esri World Imagery satellite tiles | `server.arcgisonline.com/ArcGIS/rest/services/World_Imagery` |
| Rainfall | Open-Meteo historical archive (ERA5 reanalysis) | `archive-api.open-meteo.com` |
| Place search | Nominatim, constrained to the Bengaluru viewbox and checked against BBMP polygons | `nominatim.openstreetmap.org` |
| BBMP ward boundary | DataMeet Municipal Spatial Data, `Bangalore/BBMP.GeoJSON` (243 wards; 2022 delimitation) | `github.com/datameet/Municipal_Spatial_Data` |

Please respect each service's usage policy. The server sends an identifying User-Agent and caches responses, which keeps load low. For local PBF mode, download the Geofabrik file and place it at `data/southern-india.osm.pbf` (or set `OSM_PBF_PATH` to its full path). Install `pyosmium` using `requirements.txt`. The first extraction scans the regional PBF and may take several minutes; extracted study-area results are cached. If the PBF or parser is absent, the app falls back to Overpass.

## Project layout

```
server.py              local server: static files, cached proxies for the data sources
public/
  data/                BBMP boundary is fetched and cached by server.py
  index.html           page layout
  style.css            styles (light and dark)
  js/engine.js         hydrology engine (pure JS, no dependencies, unit tested)
  js/gis.js            terrain tiles, grid sampling, OSM classification, rainfall
  js/worker.js         runs the engine off the main thread
  js/app.js            UI, map, timeline, flow animation, exports
tests/
  engine.test.js       mass balance, ponding, channel flow, zero rain
  pipeline.test.js     land-cover classification, OSM conversion, full run
cache/                 cached upstream responses (safe to delete)
```

## Method and limitations

This is a **screening-level model**, suitable for identifying where water is likely to pond and flow, comparing scenarios and communicating risk. It is not a substitute for a calibrated hydraulic model or a design study.

- **Runoff / CN:** SCS-CN is assigned per cell. Mapped building/road cells use CN 98; green cells use a lower pervious CN (68); other pervious cells use the user value (default 80). A 3×3 neighbourhood imperviousness estimate blends nearby hardscape into mixed pervious cells. Elevation/slope is not directly used to inflate CN: it affects routing and grid-resolution selection. Hydrologic soil group is not currently available, so pervious CN remains a screening assumption, not a locally calibrated soil-specific value.
- **Routing:** single-direction D8 on the water surface, Manning's equation for wide overland flow. There is no momentum (inertia) term, so rapid flow around obstacles and hydraulic jumps are not captured.
- **Drainage:** storm sewers, culverts and drains are **not** modelled. Results therefore show the surface-water case, which is conservative for areas with good drainage and optimistic for areas where drains are blocked.
- **Rainfall:** a single hourly hyetograph is applied uniformly across the area, from the grid cell at the centre of the selected box. The visual rain-streak density/intensity follows the hourly rainfall but is not a spatial rainfall radar. ERA5 is a reanalysis on a roughly 25 km grid, so it does not capture local convective cells.
- **Terrain / grid:** slope and roughness plus mapped built-up density select a finer or coarser target cell width; area size can still force coarsening to keep the grid responsive. The UI reports the final cell count and actual cell width. Open DEMs are typically 10–30 m resolution, so finer cells repeat source detail. Building roofs are not in the DEM, so water passes through buildings unless they are represented by the land-cover classes.
- **Boundary:** water leaving the selected box is treated as lost (open outflow). Upstream catchment inflow is not included, so choose a box that contains the drainage area you care about.
- **Validation:** the engine's mass balance closes to numerical precision (see the tests). Results have not been validated against observed flood extents for any particular city. Calibrate against an observed event before relying on absolute depths.

Hazard classes follow the depth-velocity thresholds used in common flood-risk guidance: a depth-velocity product of 0.46 m²/s or depth of 0.5 m or more is classed as high.

## Licence

No licence has been chosen for the application code yet; add one before publishing. Data remains under its own licences: OpenStreetMap (ODbL), Open-Meteo (CC BY 4.0), and the underlying DEM licences for the Terrarium tiles. Attribution is shown in the app.


## Using the Geofabrik Southern India PBF

In Windows PowerShell, download the regional OpenStreetMap extract with:

```powershell
curl.exe -L "https://download.geofabrik.de/asia/india/southern-zone-latest.osm.pbf" -o "$HOME\Downloads\southern-india.osm.pbf"
```

Install the parser from the project folder:

```powershell
python -m pip install -r requirements.txt
```

The server automatically checks `data/southern-india.osm.pbf` and then `~/Downloads/southern-india.osm.pbf`. Alternatively set `OSM_PBF_PATH` to the downloaded file's full path. Check `http://127.0.0.1:8000/api/osm-status` to confirm whether local PBF mode is active. When active, study-area building, road and green-space features are extracted locally from the PBF; the file itself is not uploaded anywhere. The first extraction reads the regional file and can be slower than Overpass, but the clipped result is cached for later runs.
