# RunRoute

A free running route planner. Tap streets to build a route, see live distance and elevation, and share the route as a link.

- `index.html`: project home page (problem → solution → did it work? → name)
- `presentation.html`: final presentation slide (name, problem, Solution and Takeaways cards)
- `planner.html`, `js/planner.js`, `css/planner.css`: the route planner, including "Save for your watch (GPX)" export (with Garmin, Apple Watch and COROS instructions) and saved routes (stored in the browser's localStorage)
- `vendor/leaflet/`: Leaflet map library (BSD-2 license)

Plain HTML with no build step. Hosted on GitHub Pages from the `main` branch.

Free services used (no API keys needed): OpenStreetMap tiles, FOSSGIS OSRM foot routing, Nominatim search, AWS Terrain Tiles for elevation, Esri satellite imagery.
