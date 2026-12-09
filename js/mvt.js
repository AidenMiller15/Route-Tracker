/* Minimal Mapbox Vector Tile reader: just enough to pull line features
 * (with their tags) out of one layer of a .pbf tile.
 * Exposes window.MVT.readLines(arrayBuffer, layerName, z, x, y)
 *   -> [{ props: {...}, lines: [[[lat,lng], ...], ...] }]
 */
(function (root) {
  "use strict";

  function Reader(buf) {
    this.b = new Uint8Array(buf);
    this.p = 0;
  }
  Reader.prototype.varint = function () {
    var b = this.b, r = 0, shift = 0, byte;
    do {
      byte = b[this.p++];
      if (shift < 28) r |= (byte & 0x7f) << shift;
      else r += (byte & 0x7f) * Math.pow(2, shift);
      shift += 7;
    } while (byte & 0x80);
    return r >>> 0 === r ? r : r; // may exceed 32 bits for large ids; fine for our use
  };
  Reader.prototype.skip = function (wire) {
    if (wire === 0) this.varint();
    else if (wire === 1) this.p += 8;
    else if (wire === 2) { var len = this.varint(); this.p += len; }
    else if (wire === 5) this.p += 4;
    else throw new Error("bad wire type " + wire);
  };
  Reader.prototype.sub = function () {
    var len = this.varint(), r = new Reader(this.b.buffer);
    r.b = this.b.subarray(this.p, this.p + len);
    r.p = 0;
    this.p += len;
    return r;
  };
  Reader.prototype.string = function () {
    var len = this.varint(), s = this.b.subarray(this.p, this.p + len);
    this.p += len;
    return new TextDecoder().decode(s);
  };
  Reader.prototype.packed = function () {
    var len = this.varint(), end = this.p + len, out = [];
    while (this.p < end) out.push(this.varint());
    return out;
  };
  Reader.prototype.done = function () { return this.p >= this.b.length; };

  function readValue(r) {
    var v = null;
    while (!r.done()) {
      var tag = r.varint(), f = tag >> 3, w = tag & 7;
      if (f === 1) v = r.string();
      else if (f === 2) { v = new DataView(r.b.buffer, r.b.byteOffset + r.p, 4).getFloat32(0, true); r.p += 4; }
      else if (f === 3) { v = new DataView(r.b.buffer, r.b.byteOffset + r.p, 8).getFloat64(0, true); r.p += 8; }
      else if (f === 4 || f === 5) v = r.varint();
      else if (f === 6) { var n = r.varint(); v = (n >>> 1) ^ -(n & 1); }
      else if (f === 7) v = !!r.varint();
      else r.skip(w);
    }
    return v;
  }

  function readLayer(r, wanted) {
    var name = null, feats = [], keys = [], vals = [], extent = 4096;
    while (!r.done()) {
      var tag = r.varint(), f = tag >> 3, w = tag & 7;
      if (f === 1) { name = r.string(); if (name !== wanted) return null; }
      else if (f === 2) feats.push(r.sub());
      else if (f === 3) keys.push(r.string());
      else if (f === 4) vals.push(readValue(r.sub()));
      else if (f === 5) extent = r.varint();
      else r.skip(w);
    }
    return name === wanted ? { feats: feats, keys: keys, vals: vals, extent: extent } : null;
  }

  function zz(n) { return (n >>> 1) ^ -(n & 1); }

  function readLines(buf, layerName, z, x, y) {
    var r = new Reader(buf), layer = null;
    while (!r.done()) {
      var tag = r.varint(), f = tag >> 3, w = tag & 7;
      if (f === 3) { var l = readLayer(r.sub(), layerName); if (l) layer = l; }
      else r.skip(w);
    }
    if (!layer) return [];
    var n = Math.pow(2, z), out = [];
    function toLatLng(px, py) {
      var gx = (x + px / layer.extent) / n, gy = (y + py / layer.extent) / n;
      var lng = gx * 360 - 180;
      var lat = Math.atan(Math.sinh(Math.PI * (1 - 2 * gy))) * 180 / Math.PI;
      return [lat, lng];
    }
    layer.feats.forEach(function (fr) {
      var tags = [], type = 0, geom = [];
      while (!fr.done()) {
        var t = fr.varint(), f = t >> 3, w = t & 7;
        if (f === 2) tags = fr.packed();
        else if (f === 3) type = fr.varint();
        else if (f === 4) geom = fr.packed();
        else fr.skip(w);
      }
      if (type !== 2) return; // lines only
      var props = {};
      for (var i = 0; i + 1 < tags.length; i += 2) props[layer.keys[tags[i]]] = layer.vals[tags[i + 1]];
      var lines = [], cur = null, cx = 0, cy = 0, k = 0;
      while (k < geom.length) {
        var cmd = geom[k] & 7, count = geom[k] >> 3;
        k++;
        if (cmd === 1 || cmd === 2) {
          for (var j = 0; j < count; j++) {
            cx += zz(geom[k++]); cy += zz(geom[k++]);
            if (cmd === 1) { cur = []; lines.push(cur); }
            cur.push(toLatLng(cx, cy));
          }
        }
      }
      out.push({ props: props, lines: lines });
    });
    return out;
  }

  root.MVT = { readLines: readLines };
})(typeof window !== "undefined" ? window : globalThis);
