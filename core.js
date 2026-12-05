/* core.js – file parsing, surfaces (TIN / grid), height queries. No DOM, no three.js. */
(function (root) {
  'use strict';
  const NUM_RE = /^\s*[+±]?\s*(-?\d{1,4}(?:[.,]\d{1,3})?)\s*(?:m|מ'?)?\s*$/;

  /* ---------------- DXF (ASCII) ---------------- */
  const ACI = { 1: '#ff3b30', 2: '#ffd60a', 3: '#34c759', 4: '#32d1e6', 5: '#0a84ff', 6: '#ff2dd4', 7: '#ffffff', 8: '#8e8e93', 9: '#c7c7cc' };
  function aciColor(c) { c = Math.abs(+c || 7); return ACI[c] || ['#ff8c42', '#9b5de5', '#00bbf9', '#f15bb5', '#00f5d4', '#fee440'][c % 6]; }

  function parseDXF(text) {
    if (/^AC10\d\d/.test(text.slice(0, 6))) throw new Error('זה קובץ DWG ולא DXF');
    if (text.startsWith('AutoCAD Binary DXF')) throw new Error('DXF בינארי לא נתמך – שמור כ-DXF ASCII');
    const L = text.split(/\r?\n/);
    const pairs = [];
    for (let i = 0; i + 1 < L.length; i += 2) {
      const c = parseInt(L[i], 10);
      if (isNaN(c)) { i--; continue; }
      pairs.push([c, L[i + 1].trim()]);
    }
    const layerColor = {};
    // TABLES: layer colours
    let sec = null;
    const ents = [];
    let cur = null, tblLayer = null;
    for (let k = 0; k < pairs.length; k++) {
      const [c, v] = pairs[k];
      if (c === 0 && v === 'SECTION') { const n = pairs[k + 1]; sec = n && n[0] === 2 ? n[1] : null; continue; }
      if (c === 0 && v === 'ENDSEC') { sec = null; cur = null; continue; }
      if (sec === 'TABLES') {
        if (c === 0) tblLayer = v === 'LAYER' ? {} : null;
        else if (tblLayer) { if (c === 2) tblLayer.name = v; if (c === 62) { tblLayer.color = +v; if (tblLayer.name) layerColor[tblLayer.name] = aciColor(v); } }
      }
      if (sec === 'ENTITIES') {
        if (c === 0) { cur = { type: v, g: [] }; ents.push(cur); }
        else if (cur) cur.g.push([c, v]);
      }
    }
    const get = (e, c, d) => { for (const [k, v] of e.g) if (k === c) return v; return d; };
    const num = (e, c, d = 0) => { const v = get(e, c, null); return v == null ? d : parseFloat(v); };
    const out = { points: [], lines: [], faces: [], texts: [], layers: {} };
    const lay = e => { const n = get(e, 8, '0'); if (!out.layers[n]) out.layers[n] = { color: layerColor[n] || '#cccccc', count: 0, z: 0, text: 0 }; out.layers[n].count++; return n; };
    const colorOf = (e, n) => { const c = get(e, 62, null); return c != null && +c !== 256 && +c !== 0 ? aciColor(c) : (layerColor[n] || '#cccccc'); };
    for (let i = 0; i < ents.length; i++) {
      const e = ents[i], t = e.type;
      if (t === 'POINT') { const n = lay(e); out.points.push([num(e, 10), num(e, 20), num(e, 30), n]); }
      else if (t === 'LINE') { const n = lay(e); out.lines.push({ layer: n, color: colorOf(e, n), pts: [[num(e, 10), num(e, 20), num(e, 30)], [num(e, 11), num(e, 21), num(e, 31)]] }); }
      else if (t === 'LWPOLYLINE') {
        const n = lay(e), z = num(e, 38), pts = []; let x = null;
        for (const [k, v] of e.g) { if (k === 10) x = parseFloat(v); else if (k === 20 && x != null) { pts.push([x, parseFloat(v), z]); x = null; } }
        if ((+get(e, 70, 0)) & 1 && pts.length > 2) pts.push(pts[0].slice());
        if (pts.length > 1) out.lines.push({ layer: n, color: colorOf(e, n), pts });
      }
      else if (t === 'POLYLINE') {
        const n = lay(e), fl = +get(e, 70, 0), pts = [], base = num(e, 30);
        let j = i + 1;
        for (; j < ents.length && ents[j].type === 'VERTEX'; j++) {
          const v = ents[j], vf = +get(v, 70, 0);
          if (vf & 128 && !(vf & 64)) continue; // polyface face record
          pts.push([num(v, 10), num(v, 20), (fl & 8 || fl & 16 || fl & 64) ? num(v, 30) : base]);
        }
        i = j; // skip SEQEND
        if (fl & 1 && pts.length > 2) pts.push(pts[0].slice());
        if (pts.length > 1) out.lines.push({ layer: n, color: colorOf(e, n), pts });
      }
      else if (t === '3DFACE') {
        const n = lay(e);
        const p = [0, 1, 2, 3].map(q => [num(e, 10 + q), num(e, 20 + q), num(e, 30 + q)]);
        out.faces.push({ layer: n, p });
      }
      else if (t === 'TEXT' || t === 'MTEXT') {
        const n = lay(e);
        let s = get(e, 1, '') + e.g.filter(g => g[0] === 3).map(g => g[1]).join('');
        s = s.replace(/\\[A-Za-z][^;]*;/g, '').replace(/[{}]/g, '').replace(/\\P/g, ' ');
        const m = NUM_RE.exec(s);
        if (m) { out.texts.push({ x: num(e, 10), y: num(e, 20), z: num(e, 30), val: parseFloat(m[1].replace(',', '.')), layer: n }); out.layers[n].text++; }
      }
      else if (t === 'INSERT') {
        const n = lay(e), x = num(e, 10), y = num(e, 20), z = num(e, 30);
        let j = i + 1, found = false;
        for (; j < ents.length && (ents[j].type === 'ATTRIB' || ents[j].type === 'SEQEND'); j++) {
          if (ents[j].type !== 'ATTRIB' || found) continue;
          const m = NUM_RE.exec(get(ents[j], 1, ''));
          const tag = (get(ents[j], 2, '') || '').toUpperCase();
          if (m && !/^(NO|NUM|ID|PT|P|NAME|CODE)$/.test(tag)) { out.texts.push({ x, y, z, val: parseFloat(m[1].replace(',', '.')), layer: n, snap: true }); out.layers[n].text++; found = true; }
        }
        if (!found) out.points.push([x, y, z, n]);
        i = j - 1;
      }
    }
    for (const p of out.points) if (Math.abs(p[2]) > 1e-6) out.layers[p[3]].z++;
    for (const l of out.lines) for (const p of l.pts) if (Math.abs(p[2]) > 1e-6) { out.layers[l.layer].z++; break; }
    for (const f of out.faces) out.layers[f.layer].z++;
    return out;
  }

  /* Collect XYZ samples from a parsed DXF for chosen layers. Texts with heights snap to the nearest flat point. */
  function dxfSamples(d, layers) {
    const use = n => !layers || layers.includes(n);
    const pts = [];
    const flat = [];
    for (const p of d.points) if (use(p[3])) { if (Math.abs(p[2]) > 1e-6) pts.push([p[0], p[1], p[2]]); else flat.push(p); }
    for (const l of d.lines) if (use(l.layer)) for (const p of l.pts) if (Math.abs(p[2]) > 1e-6) pts.push(p);
    for (const f of d.faces) if (use(f.layer)) for (const p of f.p) pts.push(p);
    const texts = d.texts.filter(t => use(t.layer));
    if (texts.length) {
      const zs = texts.map(t => t.val).sort((a, b) => a - b), med = zs[zs.length >> 1];
      const ok = texts.filter(t => Math.abs(t.val - med) < 300);
      const H = new SpatialHash(flat.map(p => [p[0], p[1]]), 2);
      for (const t of ok) {
        let x = t.x, y = t.y;
        if (!t.snap && flat.length) { const k = H.nearest(x, y, 3); if (k >= 0) { x = flat[k][0]; y = flat[k][1]; } }
        pts.push([x, y, t.val]);
      }
    }
    return dedupe(pts, 0.01);
  }

  /* ---------------- LandXML ---------------- */
  function parseLandXML(text, DOMParserImpl) {
    const DP = DOMParserImpl || root.DOMParser;
    const doc = new DP().parseFromString(text, 'application/xml');
    const byTag = (el, t) => Array.from(el.getElementsByTagName(t));
    const surfaces = [];
    for (const s of byTag(doc, 'Surface')) {
      const ids = new Map(), P = [];
      for (const p of byTag(s, 'P')) {
        const v = p.textContent.trim().split(/\s+/).map(Number); // N E Z
        if (v.length < 3 || v.some(isNaN)) continue;
        ids.set(p.getAttribute('id'), P.length); P.push([v[1], v[0], v[2]]);
      }
      const tris = [];
      for (const f of byTag(s, 'F')) {
        if (f.getAttribute('i') === '1') continue;
        const v = f.textContent.trim().split(/\s+/).map(q => ids.get(q));
        if (v.length >= 3 && v.every(q => q !== undefined)) tris.push(v[0], v[1], v[2]);
      }
      if (P.length) surfaces.push({ name: s.getAttribute('name') || 'Surface', pts: P, tris });
    }
    const cg = byTag(doc, 'CgPoint').map(p => p.textContent.trim().split(/\s+/).map(Number)).filter(v => v.length >= 3 && !v.some(isNaN)).map(v => [v[1], v[0], v[2]]);
    return { surfaces, points: cg };
  }

  /* ---------------- CSV / TXT points ---------------- */
  function parseCSV(text) {
    const rows = [];
    for (const line of text.split(/\r?\n/)) {
      const f = line.trim().split(/[,;\t ]+/).filter(Boolean);
      const nums = f.map(x => parseFloat(x.replace(/[^\d.\-]/g, ''))).map((v, i) => (/^-?\d+(\.\d+)?$/.test(f[i].trim()) ? v : NaN));
      if (nums.filter(v => !isNaN(v)).length >= 3) rows.push(nums);
    }
    if (!rows.length) throw new Error('לא נמצאו שורות עם 3 מספרים');
    const nc = Math.max(...rows.map(r => r.length));
    const col = i => rows.map(r => r[i]).filter(v => !isNaN(v));
    const med = a => { const s = [...a].sort((x, y) => x - y); return s[s.length >> 1]; };
    const stats = [...Array(nc).keys()].map(i => { const c = col(i); return { i, n: c.length, med: c.length ? med(c) : NaN, frac: c.filter(v => v % 1 !== 0).length / Math.max(1, c.length) }; });
    let E = stats.find(s => s.med > 100000 && s.med < 300000 && s.n > rows.length * 0.8);
    let N = stats.find(s => s.med > 350000 && s.med < 1400000 && s.n > rows.length * 0.8);
    let Z, order;
    if (E && N) {
      Z = stats.find(s => s.i !== E.i && s.i !== N.i && s.i > Math.min(E.i, N.i) && s.med > -500 && s.med < 3000 && s.n > rows.length * 0.8)
        || stats.find(s => s.i !== E.i && s.i !== N.i && s.med > -500 && s.med < 3000);
      order = 'ITM';
    } else {
      // local coords: assume [id,] X Y Z – take last three numeric columns that are mostly fractional
      const cand = stats.filter(s => s.n > rows.length * 0.8);
      const last3 = cand.slice(-3);
      if (last3.length < 3) throw new Error('לא זוהו עמודות X Y Z');
      E = last3[0]; N = last3[1]; Z = last3[2]; order = 'local';
    }
    if (!Z) throw new Error('לא זוהתה עמודת גובה');
    const pts = rows.filter(r => !isNaN(r[E.i]) && !isNaN(r[N.i]) && !isNaN(r[Z.i])).map(r => [r[E.i], r[N.i], r[Z.i]]);
    return { pts: dedupe(pts, 0.005), cols: { E: E.i, N: N.i, Z: Z.i }, order };
  }

  /* ---------------- helpers ---------------- */
  function dedupe(pts, tol) {
    const seen = new Map(), out = [];
    for (const p of pts) { const k = Math.round(p[0] / tol) + ',' + Math.round(p[1] / tol); if (!seen.has(k)) { seen.set(k, 1); out.push(p); } }
    return out;
  }
  class SpatialHash {
    constructor(xy, cell) { this.c = cell; this.m = new Map(); this.xy = xy; xy.forEach((p, i) => { const k = this.key(p[0], p[1]); (this.m.get(k) || this.m.set(k, []).get(k)).push(i); }); }
    key(x, y) { return Math.floor(x / this.c) + '|' + Math.floor(y / this.c); }
    nearest(x, y, r) { let best = -1, bd = r * r; const n = Math.ceil(r / this.c); const cx = Math.floor(x / this.c), cy = Math.floor(y / this.c);
      for (let i = -n; i <= n; i++) for (let j = -n; j <= n; j++) { const a = this.m.get((cx + i) + '|' + (cy + j)); if (!a) continue; for (const k of a) { const d = (this.xy[k][0] - x) ** 2 + (this.xy[k][1] - y) ** 2; if (d < bd) { bd = d; best = k; } } }
      return best; }
  }

  /* Delaunay: uses global Delaunator when present, otherwise a simple Bowyer–Watson (fine for tests / small sets). */
  function delaunay(xy) {
    const D = root.Delaunator;
    if (D) { const flat = new Float64Array(xy.length * 2); xy.forEach((p, i) => { flat[2 * i] = p[0]; flat[2 * i + 1] = p[1]; }); return Array.from(new D(flat).triangles); }
    return bowyerWatson(xy);
  }
  function bowyerWatson(xy) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const [x, y] of xy) { minX = Math.min(minX, x); minY = Math.min(minY, y); maxX = Math.max(maxX, x); maxY = Math.max(maxY, y); }
    const d = Math.max(maxX - minX, maxY - minY) * 20, mx = (minX + maxX) / 2, my = (minY + maxY) / 2;
    const P = xy.concat([[mx - d, my - d], [mx + d, my - d], [mx, my + d]]); const n = xy.length;
    const circ = (a, b, c) => { const [ax, ay] = P[a], [bx, by] = P[b], [cx, cy] = P[c]; const D2 = 2 * (ax * (by - cy) + bx * (cy - ay) + cx * (ay - by));
      const ux = ((ax * ax + ay * ay) * (by - cy) + (bx * bx + by * by) * (cy - ay) + (cx * cx + cy * cy) * (ay - by)) / D2;
      const uy = ((ax * ax + ay * ay) * (cx - bx) + (bx * bx + by * by) * (ax - cx) + (cx * cx + cy * cy) * (bx - ax)) / D2; return [ux, uy, (ax - ux) ** 2 + (ay - uy) ** 2]; };
    let T = [[n, n + 1, n + 2, circ(n, n + 1, n + 2)]];
    for (let i = 0; i < n; i++) {
      const [x, y] = P[i]; const bad = [], keep = [];
      for (const t of T) ((x - t[3][0]) ** 2 + (y - t[3][1]) ** 2 < t[3][2] ? bad : keep).push(t);
      const edges = new Map();
      for (const t of bad) for (const [a, b] of [[t[0], t[1]], [t[1], t[2]], [t[2], t[0]]]) { const k = a < b ? a + ',' + b : b + ',' + a; edges.set(k, edges.has(k) ? null : [a, b]); }
      T = keep; for (const e of edges.values()) if (e) T.push([e[0], e[1], i, circ(e[0], e[1], i)]);
    }
    const out = []; for (const t of T) if (t[0] < n && t[1] < n && t[2] < n) out.push(t[0], t[1], t[2]); return out;
  }

  /* Build a TIN surface. pts in absolute coords [E,N,Z]; origin subtracted. */
  function buildTIN(pts, origin, tris, opts = {}) {
    const n = pts.length; const x = new Float32Array(n), y = new Float32Array(n), z = new Float32Array(n);
    pts.forEach((p, i) => { x[i] = p[0] - origin[0]; y[i] = p[1] - origin[1]; z[i] = p[2]; });
    let T = tris && tris.length ? tris : delaunay(pts.map((p, i) => [x[i], y[i]]));
    if (!(tris && tris.length) && opts.trim !== false) {
      const L = []; for (let k = 0; k < T.length; k += 3) { const a = T[k], b = T[k + 1], c = T[k + 2]; L.push(Math.max(Math.hypot(x[a] - x[b], y[a] - y[b]), Math.hypot(x[b] - x[c], y[b] - y[c]), Math.hypot(x[c] - x[a], y[c] - y[a]))); }
      const s = [...L].sort((p, q) => p - q), lim = (opts.maxEdge || s[Math.floor(s.length * 0.5)] * 6);
      const T2 = []; for (let k = 0; k < T.length; k += 3) if (L[k / 3] <= lim) T2.push(T[k], T[k + 1], T[k + 2]); T = T2;
    }
    return new Surface({ kind: 'tin', x, y, z, tris: Uint32Array.from(T) });
  }

  class Surface {
    constructor(o) { Object.assign(this, o); this._index(); }
    static fromJSON(o) { return new Surface(o); }
    toJSON() { const o = { kind: this.kind, name: this.name }; if (this.kind === 'tin') Object.assign(o, { x: this.x, y: this.y, z: this.z, tris: this.tris }); else Object.assign(o, { nx: this.nx, ny: this.ny, x0: this.x0, y0: this.y0, dx: this.dx, dy: this.dy, z: this.z }); return o; }
    _index() {
      let zmin = Infinity, zmax = -Infinity; for (const v of this.z) if (!isNaN(v)) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
      this.zmin = zmin; this.zmax = zmax;
      if (this.kind === 'grid') { this.bbox = [this.x0, this.y0 - (this.ny - 1) * this.dy, this.x0 + (this.nx - 1) * this.dx, this.y0]; return; }
      const { x, y, tris } = this; let a = Infinity, b = Infinity, c = -Infinity, d = -Infinity;
      for (let i = 0; i < x.length; i++) { a = Math.min(a, x[i]); b = Math.min(b, y[i]); c = Math.max(c, x[i]); d = Math.max(d, y[i]); }
      this.bbox = [a, b, c, d];
      const nt = tris.length / 3, cell = Math.max(0.5, Math.sqrt(((c - a) * (d - b)) / Math.max(1, nt)) * 2);
      this.cell = cell; this.gw = Math.ceil((c - a) / cell) + 1; this.gh = Math.ceil((d - b) / cell) + 1; this.grid = new Map();
      for (let t = 0; t < nt; t++) {
        const i = tris[3 * t], j = tris[3 * t + 1], k = tris[3 * t + 2];
        const x0 = Math.floor((Math.min(x[i], x[j], x[k]) - a) / cell), x1 = Math.floor((Math.max(x[i], x[j], x[k]) - a) / cell);
        const y0 = Math.floor((Math.min(y[i], y[j], y[k]) - b) / cell), y1 = Math.floor((Math.max(y[i], y[j], y[k]) - b) / cell);
        for (let u = x0; u <= x1; u++) for (let v = y0; v <= y1; v++) { const key = v * this.gw + u; const arr = this.grid.get(key); arr ? arr.push(t) : this.grid.set(key, [t]); }
      }
    }
    heightAt(px, py) {
      if (this.kind === 'grid') {
        const j = (px - this.x0) / this.dx, i = (this.y0 - py) / this.dy; if (j < 0 || i < 0 || j > this.nx - 1 || i > this.ny - 1) return null;
        const j0 = Math.min(this.nx - 2, j | 0), i0 = Math.min(this.ny - 2, i | 0), fj = j - j0, fi = i - i0, k = i0 * this.nx + j0, Z = this.z;
        const v = (Z[k] * (1 - fj) + Z[k + 1] * fj) * (1 - fi) + (Z[k + this.nx] * (1 - fj) + Z[k + this.nx + 1] * fj) * fi; return isNaN(v) ? null : v;
      }
      const [a, b, c, d] = this.bbox; if (px < a || py < b || px > c || py > d) return null;
      const arr = this.grid.get(Math.floor((py - b) / this.cell) * this.gw + Math.floor((px - a) / this.cell)); if (!arr) return null;
      const { x, y, z, tris } = this;
      for (const t of arr) {
        const i = tris[3 * t], j = tris[3 * t + 1], k = tris[3 * t + 2];
        const det = (y[j] - y[k]) * (x[i] - x[k]) + (x[k] - x[j]) * (y[i] - y[k]); if (Math.abs(det) < 1e-12) continue;
        const l1 = ((y[j] - y[k]) * (px - x[k]) + (x[k] - x[j]) * (py - y[k])) / det, l2 = ((y[k] - y[i]) * (px - x[k]) + (x[i] - x[k]) * (py - y[k])) / det, l3 = 1 - l1 - l2;
        if (l1 >= -1e-9 && l2 >= -1e-9 && l3 >= -1e-9) return l1 * z[i] + l2 * z[j] + l3 * z[k];
      }
      return null;
    }
  }

  const ITM = '+proj=tmerc +lat_0=31.7343936111111 +lon_0=35.2045169444444 +k=1.0000067 +x_0=219529.584 +y_0=626907.39 +ellps=GRS80 +towgs84=-24.0024,-17.1032,-17.8444,-0.33077,-1.85269,1.66969,5.4248 +units=m +no_defs';

  const api = { parseDXF, dxfSamples, parseLandXML, parseCSV, buildTIN, Surface, delaunay, SpatialHash, ITM, aciColor };
  if (typeof module !== 'undefined' && module.exports) module.exports = api; else root.Core = api;
})(typeof globalThis !== 'undefined' ? globalThis : this);
