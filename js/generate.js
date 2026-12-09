/* RunRoute: "Generate a run for me"
 *
 * Given a start, a distance and preferences (shape, hills, surface), it tries
 * routes in 8 directions, resizes each until it is the right distance, then
 * scores them on distance accuracy, doubling back, hills and trail share.
 * The best 3 are offered; picking one loads it into the planner, where it can
 * be edited and shared like any other route.
 *
 * Trail vs road data: OpenFreeMap vector tiles (OpenMapTiles schema,
 * "transportation" layer). Routing and elevation reuse the planner's services.
 */
(function () {
  "use strict";
  var R = window.RunRoute;
  if (!R) return;

  var TILEJSON = "https://tiles.openfreemap.org/planet";
  var DATA_ZOOM = 13;
  var BEARINGS = [0, 45, 90, 135, 180, 225, 270, 315];
  var COLORS = ["#0b2a52", "#7c3aed", "#0f766e"];

  var $ = function (id) { return document.getElementById(id); };
  var els = {
    form: $("genForm"), start: $("genStart"), locate: $("genLocate"), dist: $("genDist"), unit: $("genUnit"),
    btn: $("genBtn"), status: $("genStatus"), results: $("genResults")
  };
  var myLocation = null;
  var picked = null; // { label, ll } from the address suggestions
  var previewLayer = L.layerGroup().addTo(R.map);
  var running = false;

  // ---------- small geo helpers ----------
  var toR = Math.PI / 180;
  function dest(p, bearingDeg, meters) {
    var d = meters / 6371008.8, b = bearingDeg * toR, la = p[0] * toR, lo = p[1] * toR;
    var la2 = Math.asin(Math.sin(la) * Math.cos(d) + Math.cos(la) * Math.sin(d) * Math.cos(b));
    var lo2 = lo + Math.atan2(Math.sin(b) * Math.sin(d) * Math.cos(la), Math.cos(d) - Math.sin(la) * Math.sin(la2));
    return [la2 / toR, ((lo2 / toR + 540) % 360) - 180];
  }
  function lengthOf(c) { var s = 0; for (var i = 1; i < c.length; i++) s += R.haversine(c[i - 1], c[i]); return s; }
  // sample a polyline every `step` meters -> [[lat,lng,dist], ...]
  function resample(c, step) {
    var out = [[c[0][0], c[0][1], 0]], acc = 0, next = step;
    for (var i = 1; i < c.length; i++) {
      var seg = R.haversine(c[i - 1], c[i]);
      while (seg > 0 && acc + seg >= next) {
        var t = (next - acc) / seg;
        out.push([c[i - 1][0] + (c[i][0] - c[i - 1][0]) * t, c[i - 1][1] + (c[i][1] - c[i - 1][1]) * t, next]);
        next += step;
      }
      acc += seg;
    }
    return out;
  }
  function pool(tasks, n) {
    var i = 0, results = new Array(tasks.length);
    function worker() {
      if (i >= tasks.length) return Promise.resolve();
      var k = i++;
      return tasks[k]().then(function (r) { results[k] = r; }, function () { results[k] = null; }).then(worker);
    }
    var ws = [];
    for (var j = 0; j < Math.min(n, tasks.length); j++) ws.push(worker());
    return Promise.all(ws).then(function () { return results; });
  }

  // ---------- trail / road map data ----------
  var tileUrl = null, tileCache = {};
  function getTileUrl() {
    if (tileUrl) return Promise.resolve(tileUrl);
    return R.fetchJSON(TILEJSON).then(function (j) { tileUrl = j.tiles[0]; return tileUrl; });
  }
  function loadDataTile(x, y) {
    var key = x + "/" + y;
    if (!tileCache[key]) {
      tileCache[key] = getTileUrl().then(function (tpl) {
        return fetch(tpl.replace("{z}", DATA_ZOOM).replace("{x}", x).replace("{y}", y));
      }).then(function (r) {
        if (!r.ok) throw new Error("tile " + r.status);
        return r.arrayBuffer();
      }).then(function (buf) {
        return MVT.readLines(buf, "transportation", DATA_ZOOM, x, y);
      });
      tileCache[key].catch(function () { delete tileCache[key]; });
    }
    return tileCache[key];
  }
  function kindOf(p) {
    if (p.class === "track") return "trail";
    if (p.class === "path" && p.subclass !== "steps") return "trail";
    if (p.class === "rail" || p.class === "transit" || p.class === "ferry" || p.class === "aerialway") return null;
    if (/^motorway/.test(p.class)) return null;
    if (/^(trunk|primary|secondary)/.test(p.class)) return "busy";
    return "road";
  }

  // Grid index of line segments for "what is near this point?" lookups
  function SegIndex() { this.cells = {}; this.trailPts = []; this.trailLines = []; }
  SegIndex.prototype.cell = function (lat, lng) { return Math.floor(lat / 0.0008) + ":" + Math.floor(lng / 0.0012); };
  SegIndex.prototype.add = function (a, b, kind) {
    var s = { a: a, b: b, kind: kind };
    var la0 = Math.floor(Math.min(a[0], b[0]) / 0.0008), la1 = Math.floor(Math.max(a[0], b[0]) / 0.0008);
    var lo0 = Math.floor(Math.min(a[1], b[1]) / 0.0012), lo1 = Math.floor(Math.max(a[1], b[1]) / 0.0012);
    if ((la1 - la0 + 1) * (lo1 - lo0 + 1) > 400) return;
    for (var i = la0; i <= la1; i++) for (var j = lo0; j <= lo1; j++) {
      var k = i + ":" + j;
      (this.cells[k] || (this.cells[k] = [])).push(s);
    }
  };
  function distToSeg(p, s) {
    var k = Math.cos(p[0] * toR) * 111320, m = 110540;
    var ax = (s.a[1] - p[1]) * k, ay = (s.a[0] - p[0]) * m, bx = (s.b[1] - p[1]) * k, by = (s.b[0] - p[0]) * m;
    var dx = bx - ax, dy = by - ay, L2 = dx * dx + dy * dy;
    var t = L2 ? Math.max(0, Math.min(1, -(ax * dx + ay * dy) / L2)) : 0;
    var x = ax + t * dx, y = ay + t * dy;
    return Math.sqrt(x * x + y * y);
  }
  // nearest segment kind within maxM meters
  SegIndex.prototype.kindAt = function (p, maxM) {
    var ci = Math.floor(p[0] / 0.0008), cj = Math.floor(p[1] / 0.0012), best = null, bd = maxM;
    for (var i = ci - 1; i <= ci + 1; i++) for (var j = cj - 1; j <= cj + 1; j++) {
      var list = this.cells[i + ":" + j];
      if (!list) continue;
      for (var n = 0; n < list.length; n++) {
        var d = distToSeg(p, list[n]);
        if (d < bd) { bd = d; best = list[n].kind; }
      }
    }
    return best;
  };

  function loadSurfaceData(center, radiusM) {
    var n = Math.pow(2, DATA_ZOOM);
    function tx(lng) { return Math.floor((lng + 180) / 360 * n); }
    function ty(lat) { var r = lat * toR; return Math.floor((1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n); }
    var nw = dest(dest(center, 0, radiusM), 270, radiusM), se = dest(dest(center, 180, radiusM), 90, radiusM);
    var x0 = tx(nw[1]), x1 = tx(se[1]), y0 = ty(nw[0]), y1 = ty(se[0]);
    // keep the download reasonable on long runs
    while ((x1 - x0 + 1) * (y1 - y0 + 1) > 25) { x0++; x1--; y0++; y1--; }
    var jobs = [];
    for (var x = x0; x <= x1; x++) for (var y = y0; y <= y1; y++) (function (x, y) { jobs.push(function () { return loadDataTile(x, y); }); })(x, y);
    return pool(jobs, 4).then(function (tiles) {
      var idx = new SegIndex(), got = 0;
      tiles.forEach(function (feats) {
        if (!feats) return;
        got++;
        feats.forEach(function (f) {
          var kind = kindOf(f.props);
          if (!kind) return;
          f.lines.forEach(function (line) {
            var li = kind === "trail" ? idx.trailLines.push(line) - 1 : -1;
            for (var i = 1; i < line.length; i++) {
              idx.add(line[i - 1], line[i], kind);
            }
            if (li >= 0) for (var k = 0; k < line.length; k++) idx.trailPts.push({ p: line[k], li: li, i: k });
          });
        });
      });
      if (!got) throw new Error("no surface data");
      return idx;
    });
  }

  // nearest trail point to p, preferring points on longer trails
  function nearestTrailPoint(idx, p, maxM) {
    var best = null, bs = Infinity;
    for (var i = 0; i < idx.trailPts.length; i++) {
      var e = idx.trailPts[i], d = R.haversine(p, e.p);
      if (d > maxM) continue;
      var line = idx.trailLines[e.li];
      var s = d / (1 + Math.min(3, lengthOf(line) / 800)); // long trails win ties
      if (s < bs) { bs = s; best = e; }
    }
    return best;
  }

  // walk `meters` along a trail line from point i, forward (dir=1) or backward (dir=-1)
  function alongTrail(line, i, dir, meters) {
    var acc = 0, k = i;
    while (k + dir >= 0 && k + dir < line.length && acc < meters) {
      acc += R.haversine(line[k], line[k + dir]);
      k += dir;
    }
    return { p: line[k], m: acc };
  }

  // ---------- routing ----------
  var VALHALLA = "https://valhalla1.openstreetmap.de";
  function wait(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }

  // A server that is too busy answers 429/5xx, and browsers often report a
  // 429 without CORS headers as a plain network error, so treat both as "busy".
  function isBusy(err) { return !!err && (/HTTP (429|5\d\d)/.test(err.message) || err.name === "TypeError"); }

  function fetchRetry(url, tries) {
    return R.fetchJSON(url).catch(function (err) {
      if (tries > 0 && isBusy(err)) return wait(tries > 1 ? 1500 : 3000).then(function () { return fetchRetry(url, tries - 1); });
      throw err;
    });
  }

  // Space out routing requests so free servers don't rate-limit us
  var nextSlot = 0;
  function throttle() {
    var now = Date.now(), at = Math.max(now, nextSlot);
    nextSlot = at + 300;
    return wait(at - now);
  }

  // Route with the main server; if it keeps refusing, switch to the backup for this run
  function route(opts, points) {
    // both servers refused more than once: stop now instead of waiting on every direction
    if (opts.giveUp) return Promise.reject(new Error("HTTP 429"));
    function backup() {
      return throttle().then(function () { return valhallaRoute(points); }).catch(function (err) {
        if (isBusy(err) && ++opts.backupBusy >= 2) opts.giveUp = true;
        throw err;
      });
    }
    opts.backupBusy = opts.backupBusy || 0;
    if (opts.useBackup) return backup();
    return throttle().then(function () { return osrmRoute(points); }).catch(function (err) {
      if (!isBusy(err)) throw err;
      opts.busy = (opts.busy || 0) + 1;
      if (opts.busy >= 2) opts.useBackup = true;
      return backup();
    });
  }

  function decodePolyline6(str) {
    var out = [], i = 0, lat = 0, lng = 0;
    while (i < str.length) {
      for (var k = 0; k < 2; k++) {
        var shift = 0, result = 0, b;
        do { b = str.charCodeAt(i++) - 63; result |= (b & 0x1f) << shift; shift += 5; } while (b >= 0x20);
        var d = (result & 1) ? ~(result >> 1) : (result >> 1);
        if (k === 0) lat += d; else lng += d;
      }
      out.push([lat / 1e6, lng / 1e6]);
    }
    return out;
  }

  function valhallaRoute(points) {
    var body = {
      locations: points.map(function (p) { return { lat: +p[0].toFixed(6), lon: +p[1].toFixed(6) }; }),
      costing: "pedestrian",
      directions_type: "none"
    };
    return fetchRetry(VALHALLA + "/route?json=" + encodeURIComponent(JSON.stringify(body)), 2).then(function (j) {
      if (!j.trip || !j.trip.legs || !j.trip.legs.length) throw new Error("no route");
      var legs = j.trip.legs.map(function (leg) { return decodePolyline6(leg.shape); });
      return { legs: legs, start: legs[0][0] };
    });
  }

  function osrmRoute(points) {
    var url = R.OSRM + "/route/v1/driving/" + points.map(function (p) { return p[1].toFixed(6) + "," + p[0].toFixed(6); }).join(";") +
      "?overview=false&steps=true&geometries=geojson";
    return fetchRetry(url, 1).then(function (j) {
      if (j.code !== "Ok" || !j.routes || !j.routes.length) throw new Error("no route");
      var legs = j.routes[0].legs.map(function (leg) {
        var c = [];
        leg.steps.forEach(function (s) {
          s.geometry.coordinates.forEach(function (q) {
            var pt = [q[1], q[0]], last = c[c.length - 1];
            if (!last || last[0] !== pt[0] || last[1] !== pt[1]) c.push(pt);
          });
        });
        return c;
      });
      var snappedStart = j.waypoints[0].location;
      return { legs: legs, start: [snappedStart[1], snappedStart[0]] };
    });
  }

  function waypointsFor(opts, bearing, size) {
    var S = opts.start;
    if (opts.shape === "out") return [dest(S, bearing, size)];
    var C = dest(S, bearing, size), phi = bearing + 180;
    return [1, 2, 3].map(function (k) { return dest(C, phi + 90 * k, size); });
  }

  // Trails mode: move each waypoint onto a nearby trail, then add a second
  // waypoint further along that same trail so the route has to run on it.
  function snapToTrails(opts, pts, size) {
    var idx = opts.idx;
    if (opts.surface !== "trails" || !idx || !idx.trailPts.length) return pts;
    var out = [], stretch = Math.min(size * 0.8, 1500);
    pts.forEach(function (p, n) {
      var e = nearestTrailPoint(idx, p, size * 0.6);
      if (!e) { out.push(p); return; }
      var line = idx.trailLines[e.li];
      var next = n + 1 < pts.length ? pts[n + 1] : opts.start;
      var fwd = alongTrail(line, e.i, 1, stretch), back = alongTrail(line, e.i, -1, stretch);
      var go = R.haversine(fwd.p, next) <= R.haversine(back.p, next) ? fwd : back;
      out.push(e.p);
      if (go.m > 120) out.push(go.p);
    });
    return out;
  }

  // Try one direction: resize until the distance is right (max 4 tries)
  function tryBearing(opts, bearing) {
    var target = opts.target;
    var size = opts.shape === "out" ? target / 2 / 1.25 : target / (2 * Math.PI * 1.3);
    var best = null, tries = 0;
    function attempt() {
      tries++;
      var wps = snapToTrails(opts, waypointsFor(opts, bearing, size), size);
      var pts = [opts.start].concat(wps);
      if (opts.shape !== "out") pts.push(opts.start);
      return route(opts, pts).then(function (r) {
        var all = [];
        r.legs.forEach(function (leg) { all = all.concat(all.length ? leg.slice(1) : leg); });
        var len = lengthOf(all) * (opts.shape === "out" ? 2 : 1);
        var cand = { bearing: bearing, legs: r.legs, start: r.start, coords: all, len: len, err: Math.abs(len - target) / target };
        if (!best || cand.err < best.err) best = cand;
        if (cand.err <= 0.02 || tries >= 4 || len < 1) return best;
        size *= Math.max(0.5, Math.min(1.8, target / len));
        return attempt();
      });
    }
    return attempt().catch(function (err) {
      if (isBusy(err)) opts.failedBusy = (opts.failedBusy || 0) + 1;
      return best;
    });
  }

  // ---------- scoring ----------
  function overlapShare(coords) {
    // share of the route that runs over ground already covered (out-and-back spurs)
    var pts = resample(coords, 25), grid = {}, hits = 0;
    pts.forEach(function (p, i) {
      var ci = Math.floor(p[0] / 0.00015), cj = Math.floor(p[1] / 0.0002), hit = false;
      for (var a = ci - 1; a <= ci + 1 && !hit; a++) for (var b = cj - 1; b <= cj + 1 && !hit; b++) {
        var list = grid[a + ":" + b];
        if (!list) continue;
        for (var n = 0; n < list.length; n++) {
          var q = pts[list[n]];
          if (p[2] - q[2] > 200 && R.haversine(p, q) < 15) { hit = true; break; }
        }
      }
      if (hit) hits++;
      var key = ci + ":" + cj;
      (grid[key] || (grid[key] = [])).push(i);
    });
    return pts.length ? hits / pts.length : 0;
  }

  function trailShare(idx, coords) {
    if (!idx) return null;
    var pts = resample(coords, 30), trail = 0, busy = 0, known = 0;
    pts.forEach(function (p) {
      var k = idx.kindAt(p, 25);
      if (k) { known++; if (k === "trail") trail++; else if (k === "busy") busy++; }
    });
    return known ? { trail: trail / known, busy: busy / known } : { trail: 0, busy: 0 };
  }

  function climb(coords) {
    var len = lengthOf(coords), step = Math.max(30, len / 300);
    var pts = resample(coords, step);
    return Promise.all(pts.map(function (p) { return R.elevationAt(p[0], p[1]); })).then(function (raw) {
      var w = Math.max(1, Math.round(60 / step)), gain = 0;
      var sm = raw.map(function (_, i) {
        var s = 0, n = 0;
        for (var j = Math.max(0, i - w); j <= Math.min(raw.length - 1, i + w); j++) { s += raw[j]; n++; }
        return s / n;
      });
      for (var i = 1; i < sm.length; i++) if (sm[i] > sm[i - 1]) gain += sm[i] - sm[i - 1];
      return gain;
    });
  }

  function score(opts, c) {
    var perMile = c.gain / (c.len / 1609.344) * 3.28084; // feet per mile
    var s = c.err * 25 + c.busy * 2.5; // busy main roads are no fun to run on
    if (opts.shape !== "out") s += c.overlap * 4;
    if (opts.hills === "flat") s += perMile / 40;
    else if (opts.hills === "hilly") s -= perMile / 40;
    if (c.trail != null) {
      if (opts.surface === "trails") s -= c.trail * 5;
      else if (opts.surface === "roads") s += c.trail * 5;
      else s += Math.abs(c.trail - 0.5) * 1.5;
    }
    return s;
  }

  // ---------- main ----------
  function resolveStart() {
    var q = els.start.value.trim();
    if (q && myLocation && q === "My location") return Promise.resolve(myLocation);
    if (q && picked && q === picked.label) return Promise.resolve(picked.ll);
    if (q) {
      return R.fetchJSON(R.NOMINATIM + "?format=jsonv2&limit=1&q=" + encodeURIComponent(q)).then(function (list) {
        if (!list.length) throw new Error("We couldn't find that address. Try adding the city.");
        return [+list[0].lat, +list[0].lon];
      });
    }
    var st = R.state.start, c = R.map.getCenter();
    return Promise.resolve(st ? [st.lat, st.lng] : [c.lat, c.lng]);
  }

  function readOpts() {
    function pick(name) { var el = document.querySelector('input[name="' + name + '"]:checked'); return el ? el.value : null; }
    return { shape: pick("genShape"), hills: pick("genHills"), surface: pick("genSurface") };
  }

  function setStatus(t) { els.status.textContent = t; els.status.hidden = !t; }

  function generate() {
    if (running) return;
    var val = parseFloat(els.dist.value);
    if (!(val > 0)) { setStatus("Enter how far you want to run."); els.dist.focus(); return; }
    var target = val * R.units().m;
    if (target > 50 * 1609.344) { setStatus("That's a long one! Try 50 miles or less."); return; }
    var opts = readOpts();
    opts.target = target;
    running = true;
    els.btn.disabled = true;
    els.results.innerHTML = "";
    previewLayer.clearLayers();
    R.setTarget(target);
    setStatus("Finding your start…");

    resolveStart().then(function (start) {
      opts.start = start;
      setStatus("Loading trails and roads nearby…");
      var radius = opts.shape === "out" ? target / 2 : target / Math.PI * 0.9;
      return loadSurfaceData(start, Math.min(radius, 15000) + 300).then(function (idx) { opts.idx = idx; }, function () {
        opts.idx = null;
        if (opts.surface !== "mix") R.toast("Trail info isn't available right now, so surface is ignored.");
      });
    }).then(function () {
      var done = 0;
      setStatus("Trying routes in 8 directions… 0/8");
      return pool(BEARINGS.map(function (b) {
        return function () {
          return tryBearing(opts, b).then(function (c) {
            done++;
            setStatus("Trying routes in 8 directions… " + done + "/8");
            return c;
          });
        };
      }), 2);
    }).then(function (cands) {
      cands = cands.filter(function (c) { return c && c.len > 0; });
      if (!cands.length) {
        throw new Error(opts.failedBusy
          ? "The free routing service is busy right now. Wait about 30 seconds, then tap Generate run again."
          : "Couldn't find roads or paths near that start. Try a street address in a town or city.");
      }
      setStatus("Checking hills and surfaces…");
      return pool(cands.map(function (c) {
        return function () {
          var full = opts.shape === "out" ? c.coords.concat(c.coords.slice().reverse().slice(1)) : c.coords;
          c.overlap = opts.shape === "out" ? 0 : overlapShare(full);
          var sh = trailShare(opts.idx, c.coords);
          c.trail = sh ? sh.trail : null;
          c.busy = sh ? sh.busy : 0;
          return climb(full).then(function (g) { c.gain = g; return c; }, function () { c.gain = 0; return c; });
        };
      }), 4);
    }).then(function (cands) {
      cands = cands.filter(Boolean);
      var close = cands.filter(function (c) { return c.err <= 0.08; });
      var pool2 = close.length ? close : cands;
      pool2.forEach(function (c) { c.score = score(opts, c); });
      pool2.sort(function (a, b) { return a.score - b.score; });
      // avoid offering near-copies
      var picks = [];
      pool2.forEach(function (c) {
        if (picks.length >= 3) return;
        var dup = picks.some(function (p) { return Math.abs(p.len - c.len) < 50 && Math.abs(p.gain - c.gain) < 3; });
        if (!dup) picks.push(c);
      });
      showResults(opts, picks, cands);
      setStatus("");
    }).catch(function (err) {
      console.error(err);
      setStatus(err && err.message && !isBusy(err) && !/HTTP|fetch/i.test(err.message) ? err.message
        : "The map services aren't answering right now. Check your connection, wait a moment, then try again.");
    }).then(function () {
      running = false;
      els.btn.disabled = false;
    });
  }

  function describe(opts, c, all) {
    var bits = [];
    var gains = all.map(function (x) { return x.gain; });
    var lo = Math.min.apply(null, gains), hi = Math.max.apply(null, gains);
    if (c.trail != null) {
      if (c.trail >= 0.5) bits.push("Mostly trails & paths");
      else if (c.trail >= 0.2) bits.push("Mix of roads & paths");
      else bits.push("Mostly roads");
    }
    if (hi - lo > 5) {
      if (c.gain <= lo + (hi - lo) * 0.25) bits.push("flattest nearby");
      else if (c.gain >= hi - (hi - lo) * 0.25) bits.push("hilliest nearby");
    }
    if (opts.shape !== "out" && c.overlap > 0.15) bits.push("some doubling back");
    return bits.join(" · ");
  }

  function compass(b) { return ["north", "northeast", "east", "southeast", "south", "southwest", "west", "northwest"][Math.round(b / 45) % 8]; }

  function showResults(opts, picks, all) {
    els.results.innerHTML = "";
    previewLayer.clearLayers();
    var shapeName = opts.shape === "out" ? "Out & back" : "Loop";
    var lines = [];
    picks.forEach(function (c, i) {
      var full = opts.shape === "out" ? c.coords : c.coords;
      var line = L.polyline(full, { color: COLORS[i], weight: 4, opacity: 0.55, dashArray: "6 6" }).addTo(previewLayer);
      lines.push(line);
      var li = document.createElement("li");
      var b = document.createElement("button");
      b.type = "button";
      b.className = "gen-card";
      b.innerHTML =
        '<span class="gen-swatch" style="background:' + COLORS[i] + '"></span>' +
        '<span class="gen-main"><span><strong>Option ' + (i + 1) + "</strong> · " + shapeName + " heading " + compass(c.bearing) + "</span>" +
        '<span class="gen-sub">' + R.fmtDist(c.len) + " " + R.units().label + " · ↑ " + R.fmtElev(c.gain) + " " + R.units().elevLabel +
        (c.trail != null ? " · " + Math.round(c.trail * 100) + "% trail/path" : "") + "</span>" +
        '<span class="gen-sub">' + describe(opts, c, all) + "</span></span>";
      b.addEventListener("click", function () { choose(opts, c, i, b); });
      li.appendChild(b);
      els.results.appendChild(li);
    });
    if (picks.length) {
      var bounds = L.latLngBounds([]);
      lines.forEach(function (l) { bounds.extend(l.getBounds()); });
      R.map.fitBounds(bounds, { padding: [30, 30] });
      choose(opts, picks[0], 0, els.results.querySelector(".gen-card"));
      if (opts.hills === "hilly" && picks[0].gain / (picks[0].len / 1609.344) * 3.28084 < 30) {
        R.toast("This area is pretty flat. These are the hilliest routes nearby.");
      }
    }
  }

  function choose(opts, c, i, btn) {
    els.results.querySelectorAll(".gen-card").forEach(function (b) { b.classList.toggle("active", b === btn); });
    R.enqueue(function () { R.setRoute(c.start, c.legs, opts.shape === "out"); });
  }

  // ---------- wire up ----------
  function syncUnit() { els.unit.textContent = R.units().label; }
  document.querySelectorAll(".seg button").forEach(function (b) { b.addEventListener("click", function () { setTimeout(syncUnit, 0); }); });
  syncUnit();

  els.form.addEventListener("submit", function (e) { e.preventDefault(); generate(); });
  els.locate.addEventListener("click", function () {
    if (!navigator.geolocation) { R.toast("Location isn't available in this browser."); return; }
    els.locate.disabled = true;
    navigator.geolocation.getCurrentPosition(function (pos) {
      myLocation = [pos.coords.latitude, pos.coords.longitude];
      els.start.value = "My location";
      els.locate.disabled = false;
      R.map.setView(myLocation, 15);
    }, function () {
      els.locate.disabled = false;
      R.toast("Couldn't get your location. Check location permission.");
    }, { enableHighAccuracy: true, timeout: 10000 });
  });
  els.start.addEventListener("input", function () { if (els.start.value !== "My location") myLocation = null; });

  // ---------- address suggestions as you type (Photon) ----------
  var PHOTON = "https://photon.komoot.io/api/";
  var sugBox = $("genSuggest"), sugTimer = null, sugSeq = 0, sugItems = [], sugActive = -1;

  function labelOf(pr) {
    var first = pr.name || "";
    var street = [pr.housenumber, pr.street].filter(Boolean).join(" ");
    if (street && street !== first) first = first ? first + ", " + street : street;
    var place = [pr.city || pr.town || pr.village || pr.county, pr.state, pr.country !== "United States" ? pr.country : null]
      .filter(Boolean).join(", ");
    return { main: first || place, sub: first ? place : "" };
  }
  function closeSug() { sugBox.hidden = true; sugBox.innerHTML = ""; sugItems = []; sugActive = -1; els.start.setAttribute("aria-expanded", "false"); }
  function highlight(i) {
    sugActive = i;
    Array.prototype.forEach.call(sugBox.children, function (li, k) { li.classList.toggle("active", k === i); li.setAttribute("aria-selected", k === i); });
  }
  function pick(item) {
    picked = item;
    els.start.value = item.label;
    myLocation = null;
    closeSug();
    R.map.setView(item.ll, 15);
  }
  function suggest() {
    var q = els.start.value.trim(), seq = ++sugSeq;
    if (q.length < 3 || q === "My location" || (picked && q === picked.label)) { closeSug(); return; }
    var c = R.map.getCenter();
    var url = PHOTON + "?limit=5&lang=en&q=" + encodeURIComponent(q) + "&lat=" + c.lat.toFixed(4) + "&lon=" + c.lng.toFixed(4);
    R.fetchJSON(url).then(function (j) {
      if (seq !== sugSeq) return; // a newer search replaced this one
      var seen = {};
      sugItems = (j.features || []).map(function (f) {
        var l = labelOf(f.properties);
        return { main: l.main, sub: l.sub, label: l.sub ? l.main + ", " + l.sub : l.main, ll: [f.geometry.coordinates[1], f.geometry.coordinates[0]] };
      }).filter(function (it) { if (!it.main || seen[it.label]) return false; seen[it.label] = 1; return true; });
      if (!sugItems.length) { closeSug(); return; }
      sugBox.innerHTML = "";
      sugItems.forEach(function (it, k) {
        var li = document.createElement("li");
        li.setAttribute("role", "option");
        li.id = "genSug" + k;
        var a = document.createElement("strong"); a.textContent = it.main;
        li.appendChild(a);
        if (it.sub) { var b = document.createElement("span"); b.textContent = it.sub; li.appendChild(b); }
        li.addEventListener("mousedown", function (e) { e.preventDefault(); pick(it); });
        sugBox.appendChild(li);
      });
      sugActive = -1;
      sugBox.hidden = false;
      els.start.setAttribute("aria-expanded", "true");
    }).catch(function () { if (seq === sugSeq) closeSug(); });
  }
  els.start.addEventListener("input", function () {
    if (picked && els.start.value !== picked.label) picked = null;
    clearTimeout(sugTimer);
    sugTimer = setTimeout(suggest, 300);
  });
  els.start.addEventListener("keydown", function (e) {
    if (sugBox.hidden || !sugItems.length) return;
    if (e.key === "ArrowDown") { e.preventDefault(); highlight((sugActive + 1) % sugItems.length); }
    else if (e.key === "ArrowUp") { e.preventDefault(); highlight((sugActive - 1 + sugItems.length) % sugItems.length); }
    else if (e.key === "Enter" && sugActive >= 0) { e.preventDefault(); pick(sugItems[sugActive]); }
    else if (e.key === "Escape") closeSug();
  });
  els.start.addEventListener("blur", function () { setTimeout(closeSug, 150); });
  if (R.state.targetM) els.dist.value = +(R.state.targetM / R.units().m).toFixed(2);
})();
