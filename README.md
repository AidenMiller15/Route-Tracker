# RunRoute

A free running route planner. Tap streets to build a route, see live distance and elevation, and share the route as a link.

- `index.html`: project home page (problem → solution → did it work? → name)
- `planner.html`, `js/planner.js`, `css/planner.css`: the route planner
- `vendor/leaflet/`: Leaflet map library (BSD-2 license)

Plain HTML with no build step. On Cloudflare, connect the repo and leave the build command empty.

Free services used (no API keys needed): OpenStreetMap tiles, FOSSGIS OSRM foot routing, Nominatim search, AWS Terrain Tiles for elevation, Esri satellite imagery.
