/* RunRoute planner
 * Map: Leaflet + OpenStreetMap tiles (satellite: Esri World Imagery)
 * Routing along streets/paths: FOSSGIS OSRM "foot" profile (routing.openstreetmap.de)
 * Place search: Nominatim (nominatim.openstreetmap.org)
 * Elevation: Terrarium terrain tiles (AWS Open Data, s3.amazonaws.com/elevation-tiles-prod)
 * Everything runs in the browser. No accounts, no API keys, no server.
 */
(function () {
  "use strict";

  // ---------- Config ----------
  var HOME = { lat: 47.6670, lng: -117.4020, zoom: 15 }; // Gonzaga campus, Spokane
  var OSRM = "https://routing.openstreetmap.de/routed-foot";
  var NOMINATIM = "https://nominatim.openstreetmap.org/search";
  var ELEV_TILES = "https://s3.amazonaws.com/elevation-tiles-prod/terrarium/";
  var ELEV_ZOOM = 14;
  var UNITS = {
    mi: { m: 1609.344, label: "mi", elev: 3.28084, elevLabel: "ft" },
    km: { m: 1000, label: "km", elev: 1, elevLabel: "m" }
  };

  // ---------- State ----------
  var state = {
    start: null,      // L.LatLng
    segs: [],         // { type: 'r' | 'l' | 'b', to: L.LatLng, coords: [[lat,lng], ...] }
    snap: true,
    units: "mi",
    targetM: null,    // coach's distance, in meters
    coords: [],       // full route [[lat,lng]]
    cum: [],          // cumulative meters at each coord
    profile: null,    // [{ d, e, lat, lng }]
    gain: 0,
    loss: 0
  };

  // ---------- DOM ----------
  var $ = function (id) { return document.getElementById(id); };
  var els = {
    dist: $("distVal"), distUnit: $("distUnit"), gain: $("gainVal"), loss: $("lossVal"),
    hint: $("hint"), target: $("targetInput"), targetUnit: $("targetUnit"), targetMsg: $("targetMsg"),
    bar: $("progressBar"), undo: $("undoBtn"), back: $("backBtn"), loop: $("loopBtn"), clear: $("clearBtn"),
    share: $("shareBtn"), snap: $("snapToggle"), chart: $("elevChart"), elevStatus: $("elevStatus"),
    searchForm: $("searchForm"), searchInput: $("searchInput"), results: $("searchResults"), toast: $("toast"),
    save: $("saveBtn"), gpx: $("gpxBtn"), savedBox: $("savedBox"), savedList: $("savedList"),
    saveNote: $("saveNote"), nameForm: $("nameForm"), nameLabel: $("nameLabel"), nameInput: $("nameInput"),
    nameOk: $("nameOk"), nameCancel: $("nameCancel")
  };

  // ---------- Map ----------
  var streets = L.tileLayer("https://tile.openstreetmap.org/{z}/{x}/{y}.png", {
    maxZoom: 19,
    attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a> contributors'
  });
  var satellite = L.tileLayer("https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/{z}/{y}/{x}", {
    maxZoom: 19,
    attribution: "Imagery &copy; Esri, Maxar, Earthstar Geographics"
  });

  var map = L.map("map", { zoomControl: true, doubleClickZoom: false, layers: [streets] })
    .setView([HOME.lat, HOME.lng], HOME.zoom);
  map.attributionControl.addAttribution(
    'Routing <a href="https://routing.openstreetmap.de/about.html">FOSSGIS</a> · Elevation <a href="https://registry.opendata.aws/terrain-tiles/">AWS Terrain Tiles</a>'
  );
  L.control.layers({ "Streets": streets, "Satellite": satellite }, null, { position: "topright" }).addTo(map);

  // "Find me" button
  var LocateControl = L.Control.extend({
    options: { position: "topleft" },
    onAdd: function () {
      var a = L.DomUtil.create("a", "leaflet-bar leaflet-control");
      a.href = "#";
      a.title = "Go to my location";
      a.setAttribute("role", "button");
      a.setAttribute("aria-label", "Go to my location");
      a.innerHTML = "&#9678;";
      a.style.cssText = "width:30px;height:30px;line-height:30px;text-align:center;font-size:18px;background:#fff;color:#1b2430;text-decoration:none;display:block;";
      L.DomEvent.on(a, "click", function (e) {
        L.DomEvent.stop(e);
        map.locate({ setView: true, maxZoom: 16 });
      });
      return a;
    }
  });
  map.addControl(new LocateControl());
  var meCircle = null;
  map.on("locationfound", function (e) {
    if (meCircle) map.removeLayer(meCircle);
    meCircle = L.circleMarker(e.latlng, { radius: 7, color: "#fff", weight: 2, fillColor: "#2563eb", fillOpacity: 1 }).addTo(map);
  });
  map.on("locationerror", function () { toast("Couldn't get your location. Check location permission."); });

  var layers = {
    casing: L.polyline([], { color: "#ffffff", weight: 8, opacity: 0.9, interactive: false }).addTo(map),
    line: L.polyline([], { color: "#c8102e", weight: 4, opacity: 0.95, interactive: false }).addTo(map),
    marks: L.layerGroup().addTo(map),
    hover: L.circleMarker([0, 0], { radius: 7, color: "#fff", weight: 2, fillColor: "#0b2a52", fillOpacity: 1, interactive: false })
  };

  function divPin(cls, size) {
    return L.divIcon({ className: "", html: '<div class="pin ' + cls + '"></div>', iconSize: [size, size], iconAnchor: [size / 2, size / 2] });
  }

  // ---------- Helpers ----------
  function haversine(a, b) {
    var R = 6371008.8, toR = Math.PI / 180;
    var dLat = (b[0] - a[0]) * toR, dLng = (b[1] - a[1]) * toR;
    var s = Math.sin(dLat / 2) * Math.sin(dLat / 2) +
      Math.cos(a[0] * toR) * Math.cos(b[0] * toR) * Math.sin(dLng / 2) * Math.sin(dLng / 2);
    return 2 * R * Math.asin(Math.min(1, Math.sqrt(s)));
  }
  function u() { return UNITS[state.units]; }
  function fmtDist(m, digits) { return (m / u().m).toFixed(digits == null ? 2 : digits); }
  function fmtElev(m) { return Math.round(m * u().elev).toLocaleString(); }
  function total() { return state.cum.length ? state.cum[state.cum.length - 1] : 0; }

  var toastTimer = null;
  function toast(msg) {
    els.toast.textContent = msg;
    els.toast.hidden = false;
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { els.toast.hidden = true; }, 3200);
  }

  // Point at distance d (meters) along the route
  function pointAt(d) {
    var cum = state.cum, c = state.coords;
    if (!c.length) return null;
    if (d <= 0) return c[0];
    if (d >= cum[cum.length - 1]) return c[c.length - 1];
    var lo = 0, hi = cum.length - 1;
    while (hi - lo > 1) { var mid = (lo + hi) >> 1; if (cum[mid] < d) lo = mid; else hi = mid; }
    var span = cum[hi] - cum[lo] || 1, t = (d - cum[lo]) / span;
    return [c[lo][0] + (c[hi][0] - c[lo][0]) * t, c[lo][1] + (c[hi][1] - c[lo][1]) * t];
  }

  // Run map actions one at a time, in tap order
  var chain = Promise.resolve();
  var pending = 0;
  function enqueue(fn) {
    pending++;
    document.body.classList.add("map-busy");
    chain = chain.then(fn).catch(function (err) {
      console.error(err);
      toast("Something went wrong. Try again.");
    }).then(function () {
      pending--;
      if (!pending) document.body.classList.remove("map-busy");
    });
    return chain;
  }

  // ---------- Routing ----------
  function fetchJSON(url) {
    return fetch(url).then(function (r) {
      if (!r.ok) throw new Error("HTTP " + r.status);
      return r.json();
    });
  }

  function snapToPath(ll) {
    var url = OSRM + "/nearest/v1/driving/" + ll.lng.toFixed(6) + "," + ll.lat.toFixed(6) + "?number=1";
    return fetchJSON(url).then(function (j) {
      var w = j.waypoints && j.waypoints[0];
      if (!w || w.distance > 300) return ll; // nothing close: keep the tap
      return L.latLng(w.location[1], w.location[0]);
    }).catch(function () { return ll; });
  }

  function routeBetween(a, b) {
    var url = OSRM + "/route/v1/driving/" + a.lng.toFixed(6) + "," + a.lat.toFixed(6) + ";" +
      b.lng.toFixed(6) + "," + b.lat.toFixed(6) + "?overview=full&geometries=geojson";
    return fetchJSON(url).then(function (j) {
      if (j.code !== "Ok" || !j.routes || !j.routes.length) throw new Error("no route");
      var coords = j.routes[0].geometry.coordinates.map(function (p) { return [p[1], p[0]]; });
      coords[0] = [a.lat, a.lng]; // keep the line joined to the previous point
      return coords;
    });
  }

  function lastPoint() {
    return state.segs.length ? state.segs[state.segs.length - 1].to : state.start;
  }

  function addPoint(ll, opts) {
    opts = opts || {};
    var snap = opts.type ? opts.type === "r" : state.snap;
    if (!state.start) {
      return (snap && !opts.exact ? snapToPath(ll) : Promise.resolve(ll)).then(function (p) {
        state.start = p;
        render();
      });
    }
    var from = lastPoint();
    if (!snap) {
      state.segs.push({ type: "l", to: ll, coords: [[from.lat, from.lng], [ll.lat, ll.lng]] });
      render();
      return Promise.resolve();
    }
    els.hint.textContent = "Finding a path…";
    els.hint.hidden = false;
    return routeBetween(from, ll).then(function (coords) {
      var end = coords[coords.length - 1];
      state.segs.push({ type: "r", to: L.latLng(end[0], end[1]), coords: coords });
      render();
    }, function () {
      state.segs.push({ type: "l", to: ll, coords: [[from.lat, from.lng], [ll.lat, ll.lng]] });
      toast("Couldn't find a path there, so this part is a straight line.");
      render();
    });
  }

  function outAndBack() {
    if (!state.segs.length) return;
    var back = state.coords.slice().reverse();
    state.segs.push({ type: "b", to: state.start, coords: back });
    render();
  }

  function undo() {
    if (state.segs.length) state.segs.pop();
    else state.start = null;
    render();
  }

  function clearRoute() {
    state.start = null;
    state.segs = [];
    render();
  }

  // ---------- Render ----------
  function rebuildCoords() {
    var c = [];
    if (state.start) c.push([state.start.lat, state.start.lng]);
    state.segs.forEach(function (s) { for (var i = 1; i < s.coords.length; i++) c.push(s.coords[i]); });
    var cum = [];
    for (var i = 0; i < c.length; i++) cum.push(i ? cum[i - 1] + haversine(c[i - 1], c[i]) : 0);
    state.coords = c;
    state.cum = cum;
  }

  function render() {
    rebuildCoords();
    var has = !!state.start, hasSegs = state.segs.length > 0;

    layers.casing.setLatLngs(state.coords);
    layers.line.setLatLngs(state.coords);
    layers.marks.clearLayers();

    // waypoints
    state.segs.forEach(function (s, i) {
      if (i < state.segs.length - 1 && s.type !== "b") {
        L.marker(s.to, { icon: divPin("pin-way", 12), interactive: false, keyboard: false }).addTo(layers.marks);
      }
    });

    // mile / km markers
    var step = u().m, t = total();
    for (var k = 1; k * step < t && k <= 200; k++) {
      var p = pointAt(k * step);
      L.marker(p, {
        icon: L.divIcon({ className: "", html: '<div class="mile">' + k + "</div>", iconSize: [20, 20], iconAnchor: [10, 10] }),
        interactive: false, keyboard: false
      }).addTo(layers.marks);
    }

    // coach's distance flags
    if (state.targetM && hasSegs) {
      var tgt = state.targetM;
      var hasBack = state.segs.some(function (s) { return s.type === "b"; });
      var looped = lastPoint().distanceTo(state.start) < 150;
      if (!hasBack && !looped && t >= tgt / 2 && t < tgt) {
        flag(pointAt(tgt / 2), "Turn here for " + fmtDist(tgt, 1) + " " + u().label + " out & back", "flag-turn");
      }
      if (t >= tgt) flag(pointAt(tgt), fmtDist(tgt, 1) + " " + u().label + " reached", "");
    }

    // start / end pins on top
    if (has) L.marker(state.start, { icon: divPin("pin-start", 22), title: "Start", keyboard: false }).addTo(layers.marks);
    if (hasSegs) {
      var end = lastPoint();
      if (end.distanceTo(state.start) > 15) L.marker(end, { icon: divPin("pin-end", 22), title: "End", keyboard: false }).addTo(layers.marks);
    }

    // numbers
    els.dist.textContent = fmtDist(t);
    els.distUnit.textContent = u().label;
    els.targetUnit.textContent = u().label;
    document.querySelectorAll(".elevUnit").forEach(function (n) { n.textContent = u().elevLabel; });

    // target progress
    if (state.targetM) {
      var pct = Math.min(100, (t / state.targetM) * 100);
      els.bar.style.width = pct + "%";
      var diff = t - state.targetM, tol = 0.02 * u().m;
      els.bar.classList.toggle("over", diff > tol);
      if (!hasSegs) els.targetMsg.textContent = "";
      else if (Math.abs(diff) <= tol) els.targetMsg.textContent = "On target ✓";
      else if (diff < 0) els.targetMsg.textContent = fmtDist(-diff) + " " + u().label + " to go";
      else els.targetMsg.textContent = fmtDist(diff) + " " + u().label + " over";
    } else {
      els.bar.style.width = "0";
      els.targetMsg.textContent = "";
    }

    // hint
    if (!has) { els.hint.innerHTML = "Tap the map to set your <strong>start</strong>. Then tap any street and the route follows the roads to it."; els.hint.hidden = false; }
    else if (!hasSegs) { els.hint.innerHTML = "Start set. Now tap a street where you want to run to."; els.hint.hidden = false; }
    else els.hint.hidden = true;

    // buttons
    els.undo.disabled = !has;
    els.clear.disabled = !has;
    els.back.disabled = !hasSegs;
    els.loop.disabled = !hasSegs || lastPoint().distanceTo(state.start) < 15;
    els.share.disabled = !hasSegs;
    els.save.disabled = !hasSegs;
    els.gpx.disabled = !hasSegs;
    els.saveNote.hidden = hasSegs;
    els.saveNote.textContent = has ? "Tap at least one more street after your start to save this route."
      : "Draw a route to save it or send it to your watch.";
    if (!hasSegs && nameMode && nameMode.kind === "save") closeNameForm();

    writeHash();
    scheduleElevation();
  }

  function flag(p, text, cls) {
    if (!p) return;
    L.marker(p, {
      icon: L.divIcon({ className: "", html: '<span class="flag ' + cls + '">' + text + "</span>", iconSize: [0, 0], iconAnchor: [0, 0] }),
      interactive: false, keyboard: false, zIndexOffset: 500
    }).addTo(layers.marks);
    L.circleMarker(p, { radius: 5, color: "#fff", weight: 2, fillColor: cls ? "#b45309" : "#0b2a52", fillOpacity: 1, interactive: false }).addTo(layers.marks);
  }

  // ---------- Elevation ----------
  var tileCache = {};
  function loadTile(z, x, y) {
    var key = z + "/" + x + "/" + y;
    if (!tileCache[key]) {
      tileCache[key] = new Promise(function (resolve, reject) {
        var img = new Image();
        img.crossOrigin = "anonymous";
        img.onload = function () {
          var cv = document.createElement("canvas");
          cv.width = cv.height = 256;
          var ctx = cv.getContext("2d", { willReadFrequently: true });
          ctx.drawImage(img, 0, 0);
          resolve(ctx.getImageData(0, 0, 256, 256).data);
        };
        img.onerror = function () { delete tileCache[key]; reject(new Error("tile " + key)); };
        img.src = ELEV_TILES + key + ".png";
      });
    }
    return tileCache[key];
  }

  function elevationAt(lat, lng) {
    var n = Math.pow(2, ELEV_ZOOM);
    var x = (lng + 180) / 360 * n;
    var r = lat * Math.PI / 180;
    var y = (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n;
    var tx = Math.floor(x), ty = Math.floor(y);
    var fx = Math.min(255, Math.max(0, (x - tx) * 256 - 0.5));
    var fy = Math.min(255, Math.max(0, (y - ty) * 256 - 0.5));
    return loadTile(ELEV_ZOOM, tx, ty).then(function (d) {
      function px(ix, iy) {
        var i = (iy * 256 + ix) * 4;
        return d[i] * 256 + d[i + 1] + d[i + 2] / 256 - 32768;
      }
      var x0 = Math.floor(fx), y0 = Math.floor(fy), x1 = Math.min(255, x0 + 1), y1 = Math.min(255, y0 + 1);
      var ax = fx - x0, ay = fy - y0;
      return (px(x0, y0) * (1 - ax) + px(x1, y0) * ax) * (1 - ay) + (px(x0, y1) * (1 - ax) + px(x1, y1) * ax) * ay;
    });
  }

  var elevVersion = 0, elevTimer = null;
  function scheduleElevation() {
    var v = ++elevVersion;
    clearTimeout(elevTimer);
    if (state.coords.length < 2 || total() < 5) {
      state.profile = null; state.gain = state.loss = 0;
      showElev();
      return;
    }
    els.elevStatus.textContent = "Loading…";
    elevTimer = setTimeout(function () { computeElevation(v); }, 250);
  }

  function computeElevation(v) {
    var t = total();
    var spacing = Math.max(20, t / 800);
    var ds = [];
    for (var d = 0; d < t; d += spacing) ds.push(d);
    ds.push(t);
    var pts = ds.map(function (d) { return pointAt(d); });
    Promise.all(pts.map(function (p) { return elevationAt(p[0], p[1]); })).then(function (raw) {
      if (v !== elevVersion) return;
      // light smoothing so tiny bumps in the terrain data don't add fake climb
      var w = Math.max(1, Math.round(60 / spacing)); // about ±60 m
      var sm = raw.map(function (_, i) {
        var s = 0, n = 0;
        for (var j = Math.max(0, i - w); j <= Math.min(raw.length - 1, i + w); j++) { s += raw[j]; n++; }
        return s / n;
      });
      var gain = 0, loss = 0;
      for (var i = 1; i < sm.length; i++) {
        var diff = sm[i] - sm[i - 1];
        if (diff > 0) gain += diff; else loss -= diff;
      }
      state.profile = ds.map(function (d, i) { return { d: d, e: sm[i], lat: pts[i][0], lng: pts[i][1] }; });
      state.gain = gain;
      state.loss = loss;
      els.elevStatus.textContent = "";
      showElev();
    }).catch(function (err) {
      if (v !== elevVersion) return;
      console.error(err);
      state.profile = null;
      els.elevStatus.textContent = "Elevation unavailable right now";
      showElev();
    });
  }

  function showElev() {
    els.gain.textContent = state.profile ? fmtElev(state.gain) : "0";
    els.loss.textContent = state.profile ? fmtElev(state.loss) : "0";
    if (!state.profile) els.elevStatus.textContent = els.elevStatus.textContent === "Loading…" ? "" : els.elevStatus.textContent;
    drawChart();
  }

  function niceStep(range, target) {
    var raw = range / target, mag = Math.pow(10, Math.floor(Math.log10(raw)));
    var n = raw / mag;
    return (n < 1.5 ? 1 : n < 3 ? 2 : n < 7 ? 5 : 10) * mag;
  }

  function drawChart() {
    var box = els.chart, prof = state.profile;
    if (!prof || prof.length < 2) {
      box.innerHTML = '<div class="empty">Your elevation profile shows up here</div>';
      box.setAttribute("aria-label", "No route yet.");
      return;
    }
    var W = box.clientWidth || 340, H = box.clientHeight || 140;
    var m = { l: 40, r: 8, t: 22, b: 18 };
    var iw = W - m.l - m.r, ih = H - m.t - m.b;
    var U = u();
    var es = prof.map(function (p) { return p.e * U.elev; });
    var lo = Math.min.apply(null, es), hi = Math.max.apply(null, es);
    var minSpan = state.units === "mi" ? 60 : 20; // keep flat routes looking flat
    if (hi - lo < minSpan) { var mid = (hi + lo) / 2; lo = mid - minSpan / 2; hi = mid + minSpan / 2; }
    var ystep = niceStep(hi - lo, 3);
    lo = Math.floor(lo / ystep) * ystep; hi = Math.ceil(hi / ystep) * ystep;
    var dmax = prof[prof.length - 1].d / U.m;
    var X = function (d) { return m.l + (d / U.m) / dmax * iw; };
    var Y = function (e) { return m.t + (1 - (e - lo) / (hi - lo)) * ih; };

    var line = "", area = "";
    prof.forEach(function (p, i) {
      var pt = X(p.d).toFixed(1) + "," + Y(es[i]).toFixed(1);
      line += (i ? "L" : "M") + pt;
    });
    area = line + "L" + X(prof[prof.length - 1].d).toFixed(1) + "," + (m.t + ih) + "L" + m.l + "," + (m.t + ih) + "Z";

    var svg = '<svg viewBox="0 0 ' + W + " " + H + '" preserveAspectRatio="none" aria-hidden="true">';
    svg += '<g class="grid axis">';
    for (var e = lo; e <= hi + 1e-9; e += ystep) {
      var y = Y(e).toFixed(1);
      svg += '<line x1="' + m.l + '" x2="' + (W - m.r) + '" y1="' + y + '" y2="' + y + '"></line>';
      svg += '<text x="' + (m.l - 6) + '" y="' + y + '" dy="3" text-anchor="end">' + Math.round(e).toLocaleString() + "</text>";
    }
    var xstep = niceStep(dmax, 5);
    for (var d = 0; d <= dmax + 1e-9; d += xstep) {
      svg += '<text x="' + X(d * U.m).toFixed(1) + '" y="' + (H - 4) + '" text-anchor="middle">' + (+d.toFixed(2)) + "</text>";
    }
    svg += '<text x="' + (m.l - 6) + '" y="' + (m.t - 10) + '" text-anchor="end">' + U.elevLabel + "</text>";
    svg += "</g>";
    svg += '<path d="' + area + '" fill="#0b2a52" fill-opacity="0.12"></path>';
    svg += '<path d="' + line + '" fill="none" stroke="#0b2a52" stroke-width="2" stroke-linejoin="round" vector-effect="non-scaling-stroke"></path>';
    svg += '<line id="xh" y1="' + m.t + '" y2="' + (m.t + ih) + '" stroke="#1b2430" stroke-width="1" visibility="hidden"></line>';
    svg += '<circle id="xd" r="4" fill="#0b2a52" stroke="#fff" stroke-width="2" visibility="hidden"></circle>';
    svg += '<rect x="' + m.l + '" y="0" width="' + iw + '" height="' + H + '" fill="transparent" id="hit"></rect>';
    svg += "</svg>";
    box.innerHTML = svg + '<div class="elev-tip" id="xt" hidden></div>';
    box.setAttribute("aria-label", "Elevation profile: " + fmtDist(prof[prof.length - 1].d) + " " + U.label +
      ", lowest " + Math.round(Math.min.apply(null, es)) + " " + U.elevLabel + ", highest " + Math.round(Math.max.apply(null, es)) + " " + U.elevLabel +
      ", climb " + fmtElev(state.gain) + " " + U.elevLabel + ".");

    var hit = box.querySelector("#hit"), xh = box.querySelector("#xh"), xd = box.querySelector("#xd"), xt = box.querySelector("#xt");
    function move(ev) {
      var rect = box.getBoundingClientRect();
      var sx = (ev.clientX - rect.left) * (W / rect.width);
      var dm = Math.max(0, Math.min(1, (sx - m.l) / iw)) * prof[prof.length - 1].d;
      var lo2 = 0, hi2 = prof.length - 1;
      while (hi2 - lo2 > 1) { var md = (lo2 + hi2) >> 1; if (prof[md].d < dm) lo2 = md; else hi2 = md; }
      var p = (dm - prof[lo2].d < prof[hi2].d - dm) ? lo2 : hi2;
      var px = X(prof[p].d), py = Y(es[p]);
      xh.setAttribute("x1", px); xh.setAttribute("x2", px); xh.setAttribute("visibility", "visible");
      xd.setAttribute("cx", px); xd.setAttribute("cy", py); xd.setAttribute("visibility", "visible");
      xt.hidden = false;
      xt.style.left = (px / W * 100) + "%";
      xt.textContent = fmtDist(prof[p].d) + " " + U.label + " · " + Math.round(es[p]).toLocaleString() + " " + U.elevLabel;
      layers.hover.setLatLng([prof[p].lat, prof[p].lng]);
      if (!map.hasLayer(layers.hover)) layers.hover.addTo(map);
    }
    function leave() {
      xh.setAttribute("visibility", "hidden"); xd.setAttribute("visibility", "hidden"); xt.hidden = true;
      if (map.hasLayer(layers.hover)) map.removeLayer(layers.hover);
    }
    hit.addEventListener("pointermove", move);
    hit.addEventListener("pointerdown", move);
    hit.addEventListener("pointerleave", leave);
  }

  var resizeTimer = null;
  window.addEventListener("resize", function () {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(function () { drawChart(); map.invalidateSize(); }, 150);
  });

  // ---------- Share link (route saved in the URL) ----------
  function f5(ll) { return ll.lat.toFixed(5) + "," + ll.lng.toFixed(5); }
  function writeHash() {
    if (restoring) return;
    var h = routeHash();
    history.replaceState(null, "", h ? "#" + h : location.pathname + location.search);
  }
  // the route, units and coach's distance as "r=...&u=...&t=..."
  function routeHash() {
    var params = [];
    if (state.start) {
      var parts = ["s" + f5(state.start)];
      state.segs.forEach(function (s) { parts.push(s.type === "b" ? "b" : s.type + f5(s.to)); });
      params.push("r=" + parts.join("~"));
    }
    if (state.units !== "mi") params.push("u=" + state.units);
    if (state.targetM) params.push("t=" + (state.targetM / u().m).toFixed(2).replace(/\.?0+$/, ""));
    return params.join("&");
  }

  var restoring = false;
  function restoreFromHash() {
    var h = location.hash.replace(/^#/, "");
    if (!h) return false;
    var q = {};
    h.split("&").forEach(function (kv) { var i = kv.indexOf("="); if (i > 0) q[kv.slice(0, i)] = decodeURIComponent(kv.slice(i + 1)); });
    if (q.u && UNITS[q.u]) setUnits(q.u, true);
    if (q.t && !isNaN(+q.t)) { state.targetM = +q.t * u().m; els.target.value = q.t; }
    if (!q.r) { render(); return false; }
    var parts = q.r.split("~");
    var pt = function (s) { var a = s.slice(1).split(","); return L.latLng(+a[0], +a[1]); };
    if (!parts.length || parts[0][0] !== "s") return false;
    restoring = true;
    enqueue(function () {
      state.start = pt(parts[0]);
      var p = Promise.resolve();
      parts.slice(1).forEach(function (s) {
        p = p.then(function () {
          if (s === "b") { rebuildCoords(); outAndBack(); return; }
          if (s[0] === "r" || s[0] === "l") return addPoint(pt(s), { type: s[0], exact: true });
        });
      });
      return p.then(function () {
        restoring = false;
        render();
        if (state.coords.length > 1) map.fitBounds(L.latLngBounds(state.coords), { padding: [30, 30] });
        else map.setView(state.start, 16);
      }, function (e) { restoring = false; throw e; });
    });
    return true;
  }

  function share() {
    var url = location.href;
    var coarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    var title = "Run route: " + fmtDist(total()) + " " + u().label;
    if (navigator.share && coarse) {
      navigator.share({ title: title, text: title, url: url }).catch(function () {});
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(url).then(function () { toast("Link copied. Paste it to a teammate."); },
        function () { window.prompt("Copy this link:", url); });
    } else {
      window.prompt("Copy this link:", url);
    }
  }

  // ---------- Search ----------
  els.searchForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var q = els.searchInput.value.trim();
    if (!q) return;
    els.results.hidden = false;
    els.results.innerHTML = '<li class="muted" style="padding:8px">Searching…</li>';
    fetchJSON(NOMINATIM + "?format=jsonv2&limit=5&q=" + encodeURIComponent(q)).then(function (list) {
      if (!list.length) { els.results.innerHTML = '<li class="muted" style="padding:8px">No places found. Try adding a city.</li>'; return; }
      els.results.innerHTML = "";
      list.forEach(function (r) {
        var li = document.createElement("li"), b = document.createElement("button");
        b.type = "button";
        b.textContent = r.display_name;
        b.addEventListener("click", function () {
          els.results.hidden = true;
          var bb = r.boundingbox.map(Number); // [south, north, west, east]
          var bounds = L.latLngBounds([bb[0], bb[2]], [bb[1], bb[3]]);
          if (bounds.getNorthEast().distanceTo(bounds.getSouthWest()) < 1500) map.setView([+r.lat, +r.lon], 16);
          else map.fitBounds(bounds);
        });
        li.appendChild(b);
        els.results.appendChild(li);
      });
    }).catch(function () {
      els.results.innerHTML = '<li class="muted" style="padding:8px">Search isn\'t working right now. Try again in a moment.</li>';
    });
  });

  // ---------- Save for your watch (GPX file) ----------
  var currentName = null; // name of the saved route that's open, if any

  function routeLabel() { return "RunRoute " + fmtDist(total(), 1) + " " + u().label; }
  function xmlEscape(s) {
    return String(s).replace(/[<>&'"]/g, function (c) { return { "<": "&lt;", ">": "&gt;", "&": "&amp;", "'": "&apos;", '"': "&quot;" }[c]; });
  }
  function fileSafe(s) { return String(s).replace(/[^\w.\- ]+/g, "").trim().replace(/\s+/g, "-").slice(0, 60) || "route"; }

  // the route points, with repeated points dropped
  function exportPoints() {
    var out = [], c = state.coords, cum = state.cum;
    for (var i = 0; i < c.length; i++) {
      var last = out[out.length - 1];
      if (last && last.lat === c[i][0] && last.lng === c[i][1]) continue;
      out.push({ lat: c[i][0], lng: c[i][1], d: cum[i] });
    }
    return out;
  }

  // elevation (m) for each point: from the smoothed profile if it's loaded, else straight from the terrain tiles
  function exportElevations(pts) {
    var prof = state.profile;
    if (prof && prof.length > 1) {
      return Promise.resolve(pts.map(function (p) {
        var lo = 0, hi = prof.length - 1;
        if (p.d <= prof[0].d) return prof[0].e;
        if (p.d >= prof[hi].d) return prof[hi].e;
        while (hi - lo > 1) { var m = (lo + hi) >> 1; if (prof[m].d < p.d) lo = m; else hi = m; }
        var t = (p.d - prof[lo].d) / ((prof[hi].d - prof[lo].d) || 1);
        return prof[lo].e + (prof[hi].e - prof[lo].e) * t;
      }));
    }
    return Promise.all(pts.map(function (p) { return elevationAt(p.lat, p.lng); })).catch(function () { return null; });
  }

  function buildGpx(name, pts, eles) {
    var lines = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<gpx version="1.1" creator="RunRoute" xmlns="http://www.topografix.com/GPX/1/1" ' +
        'xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" ' +
        'xsi:schemaLocation="http://www.topografix.com/GPX/1/1 http://www.topografix.com/GPX/1/1/gpx.xsd">',
      "  <metadata>",
      "    <name>" + xmlEscape(name) + "</name>",
      "    <time>" + new Date().toISOString() + "</time>",
      "  </metadata>",
      "  <trk>",
      "    <name>" + xmlEscape(name) + "</name>",
      "    <type>running</type>",
      "    <trkseg>"
    ];
    pts.forEach(function (p, i) {
      var ele = eles && isFinite(eles[i]) ? "<ele>" + eles[i].toFixed(1) + "</ele>" : "";
      lines.push('      <trkpt lat="' + p.lat.toFixed(6) + '" lon="' + p.lng.toFixed(6) + '">' + ele + "</trkpt>");
    });
    lines.push("    </trkseg>", "  </trk>", "</gpx>", "");
    return lines.join("\n");
  }

  // phones: open the share menu (Save to Files / a watch app); computers: download
  function deliverFile(text, filename) {
    var blob = new Blob([text], { type: "application/gpx+xml" });
    var coarse = window.matchMedia && window.matchMedia("(pointer: coarse)").matches;
    var file = null;
    try { file = new File([blob], filename, { type: "application/gpx+xml" }); } catch (e) { file = null; }
    if (coarse && file && navigator.canShare && navigator.canShare({ files: [file] })) {
      return navigator.share({ files: [file], title: filename }).catch(function (err) {
        if (err && err.name === "AbortError") return; // they closed the share menu
        download(blob, filename);
      });
    }
    download(blob, filename);
  }
  function download(blob, filename) {
    var url = URL.createObjectURL(blob), a = document.createElement("a");
    a.href = url;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(function () { URL.revokeObjectURL(url); }, 10000);
    toast("Saved " + filename + ". Next, import it into your watch app.");
  }

  function exportGpx() {
    if (!state.segs.length) return;
    var name = currentName || routeLabel();
    var pts = exportPoints();
    els.gpx.disabled = true;
    exportElevations(pts).then(function (eles) {
      deliverFile(buildGpx(name, pts, eles), fileSafe(name) + ".gpx");
    }).catch(function (err) {
      console.error(err);
      toast("Couldn't make the file. Try again.");
    }).then(function () { els.gpx.disabled = !state.segs.length; });
  }

  // ---------- My saved routes (stored in this browser) ----------
  var SAVE_KEY = "runroute.savedRoutes.v1";
  function loadSaved() {
    try { var v = JSON.parse(localStorage.getItem(SAVE_KEY)); return Array.isArray(v) ? v : []; } catch (e) { return []; }
  }
  function storeSaved(list) {
    try { localStorage.setItem(SAVE_KEY, JSON.stringify(list)); return true; }
    catch (e) { toast("Couldn't save on this device. Private browsing can block saving."); return false; }
  }
  function fmtDate(ms) { return new Date(ms).toLocaleDateString(undefined, { month: "short", day: "numeric" }); }

  // Naming happens in a box on the page, not a pop-up: pop-ups are blocked in
  // many in-app browsers (Canvas, Instagram, GitHub...), which made Save do nothing.
  var nameMode = null; // { kind: "save" } or { kind: "rename", item }
  function openNameForm(mode, value) {
    nameMode = mode;
    els.nameLabel.textContent = mode.kind === "save" ? "Name this route" : "Rename route";
    els.nameOk.textContent = mode.kind === "save" ? "Save" : "Rename";
    els.nameInput.value = value;
    els.nameForm.hidden = false;
    els.nameForm.scrollIntoView({ block: "nearest" });
    els.nameInput.focus();
    els.nameInput.select();
  }
  function closeNameForm() { nameMode = null; els.nameForm.hidden = true; }
  els.nameForm.addEventListener("submit", function (e) {
    e.preventDefault();
    var mode = nameMode, name = els.nameInput.value.trim().slice(0, 80);
    if (!mode) return;
    closeNameForm();
    if (mode.kind === "save") saveRoute(name || routeLabel());
    else if (name) renameSaved(mode.item, name);
  });
  els.nameCancel.addEventListener("click", closeNameForm);

  function saveRoute(name) {
    if (!state.segs.length) return;
    var list = loadSaved();
    list.unshift({ id: Date.now().toString(36), name: name, hash: routeHash(), dist: total(), gain: state.profile ? state.gain : null, created: Date.now() });
    if (!storeSaved(list)) return;
    currentName = name;
    renderSaved();
    toast("Saved \"" + name + "\" on this device.");
  }

  function openSaved(item) {
    currentName = item.name;
    state.targetM = null;
    els.target.value = "";
    if (!/(^|&)u=/.test(item.hash)) setUnits("mi", true);
    // clear the route on screen first (runs before the rebuild that restoreFromHash queues)
    enqueue(function () { state.start = null; state.segs = []; });
    history.replaceState(null, "", "#" + item.hash);
    if (!restoreFromHash()) toast("That saved route couldn't be opened.");
    if (window.matchMedia("(max-width: 899px)").matches) window.scrollTo(0, 0);
  }
  function renameSaved(item, name) {
    var list = loadSaved();
    list.forEach(function (r) { if (r.id === item.id) r.name = name; });
    if (currentName === item.name) currentName = name;
    storeSaved(list);
    renderSaved();
    toast("Renamed to \"" + name + "\".");
  }
  // delete takes two taps: the first turns the button into "Tap again to delete"
  function deleteSaved(item, btn) {
    if (!btn.classList.contains("confirm")) {
      btn.classList.add("confirm");
      btn.textContent = "Tap again to delete";
      setTimeout(function () { if (btn.isConnected) { btn.classList.remove("confirm"); btn.textContent = "Delete"; } }, 4000);
      return;
    }
    storeSaved(loadSaved().filter(function (r) { return r.id !== item.id; }));
    renderSaved();
    toast("Deleted \"" + item.name + "\".");
  }

  function renderSaved() {
    var list = loadSaved();
    els.savedBox.hidden = !list.length;
    els.savedList.innerHTML = "";
    list.forEach(function (item) {
      var li = document.createElement("li");
      var info = document.createElement("div");
      info.className = "saved-info";
      var nm = document.createElement("strong");
      nm.textContent = item.name;
      var sub = document.createElement("span");
      sub.textContent = fmtDist(item.dist) + " " + u().label +
        (item.gain != null ? " · ↑ " + fmtElev(item.gain) + " " + u().elevLabel : "") + " · " + fmtDate(item.created);
      info.appendChild(nm);
      info.appendChild(sub);
      var actions = document.createElement("div");
      actions.className = "saved-actions";
      [["Open", openSaved, "btn-primary"],
       ["Rename", function (it) { openNameForm({ kind: "rename", item: it }, it.name); }, ""],
       ["Delete", deleteSaved, "btn-ghost"]].forEach(function (a) {
        var b = document.createElement("button");
        b.type = "button";
        b.className = "btn btn-sm " + a[2];
        b.textContent = a[0];
        b.setAttribute("aria-label", a[0] + " " + item.name);
        b.addEventListener("click", function () { a[1](item, b); });
        actions.appendChild(b);
      });
      li.appendChild(info);
      li.appendChild(actions);
      els.savedList.appendChild(li);
    });
  }

  // ---------- Wire up ----------
  els.save.addEventListener("click", function () { openNameForm({ kind: "save" }, currentName || routeLabel()); });
  els.gpx.addEventListener("click", exportGpx);
  els.clear.addEventListener("click", function () { currentName = null; });
  map.on("click", function (e) {
    els.results.hidden = true;
    enqueue(function () { return addPoint(e.latlng); });
  });
  els.undo.addEventListener("click", function () { enqueue(undo); });
  els.clear.addEventListener("click", function () { enqueue(clearRoute); });
  els.back.addEventListener("click", function () { enqueue(outAndBack); });
  els.loop.addEventListener("click", function () { enqueue(function () { return addPoint(state.start); }); });
  els.share.addEventListener("click", share);
  els.snap.addEventListener("change", function () { state.snap = els.snap.checked; });

  function setUnits(name, silent) {
    var prevTarget = state.targetM ? state.targetM / u().m : null;
    state.units = name;
    document.querySelectorAll(".seg button").forEach(function (b) { b.classList.toggle("active", b.dataset.units === name); });
    if (prevTarget != null) els.target.value = +(state.targetM / u().m).toFixed(2);
    if (!silent) { render(); renderSaved(); }
  }
  document.querySelectorAll(".seg button").forEach(function (b) {
    b.addEventListener("click", function () { setUnits(b.dataset.units); });
  });

  els.target.addEventListener("input", function () {
    var v = parseFloat(els.target.value);
    state.targetM = v > 0 ? v * u().m : null;
    render();
  });

  // Opened from the presentation slide: the RunRoute link goes back to it.
  if (/[?&]from=slides\b/.test(location.search)) {
    const brand = document.querySelector('a.brand');
    if (brand) { brand.href = 'presentation.html'; brand.title = 'Back to the presentation'; }
  }

  renderSaved();
  if (!restoreFromHash()) render();
})();
