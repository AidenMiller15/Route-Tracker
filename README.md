# RunRoute

A free running route planner. Tap streets to build a route, see live distance and elevation, and share the route as a link.

- `index.html`: project home page (problem → solution → did it work? → name)
- `planner.html`, `js/planner.js`, `css/planner.css`: the route planner
- `js/generate.js`: "Generate a run for me" (start + distance + shape/hills/surface → 3 route options)
- `js/mvt.js`: small reader for the vector map tiles used to tell trails from roads
- `vendor/leaflet/`: Leaflet map library (BSD-2 license)

Plain HTML with no build step. Hosted on GitHub Pages from the `main` branch.

Free services used (no API keys needed): OpenStreetMap tiles, OpenFreeMap vector tiles (trail vs road data), FOSSGIS OSRM foot routing (Valhalla as backup), Photon address suggestions, Nominatim search, AWS Terrain Tiles for elevation, Esri satellite imagery.
