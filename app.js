/* app.js – Site 3D field platform */
{
'use strict';
const $ = s => document.querySelector(s);
const esc = s => String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const fmt = (v, d = 2) => v == null || isNaN(v) ? '—' : (+v).toFixed(d);
const isMobile = Math.min(innerWidth, innerHeight) < 700 || /Mobi|Android/i.test(navigator.userAgent);
const toast = (m, ms = 2600) => { const t = $('#toast'); t.textContent = m; t.classList.add('on'); clearTimeout(toast.t); toast.t = setTimeout(() => t.classList.remove('on'), ms); };
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
const C = window.Core;
if (window.proj4) proj4.defs('ITM', C.ITM);

/* ---------------- storage (IndexedDB, falls back to memory) ---------------- */
const DB = (() => {
  let db = null; const mem = new Map();
  const withTO = (pr, ms, fb) => Promise.race([pr, new Promise(r => setTimeout(() => r(fb), ms))]);
  const open = () => withTO(new Promise(res => { try { const r = indexedDB.open('site3d', 1); r.onupgradeneeded = () => r.result.createObjectStore('projects', { keyPath: 'id' }); r.onsuccess = () => { db = r.result; res(); }; r.onerror = () => res(); r.onblocked = () => res(); } catch (e) { res(); } }), 1500);
  const tx = (mode, fn) => new Promise((res, rej) => { try { const t = db.transaction('projects', mode); const s = t.objectStore('projects'); const r = fn(s); t.oncomplete = () => res(r && r.result !== undefined ? r.result : r); t.onerror = () => rej(t.error); t.onabort = () => rej(t.error); } catch (e) { rej(e); } });
  const ready = open();
  const safe = async (fn, fb) => { await ready; if (!db) return fb(); try { return await withTO(fn(), 4000, '__to'); } catch (e) { console.warn('DB', e); db = null; return fb(); } };
  return {
    ready,
    all: () => safe(() => tx('readonly', s => s.getAll()), () => [...mem.values()]).then(r => r === '__to' ? [...mem.values()] : r),
    put: p => { mem.set(p.id, p); return safe(() => tx('readwrite', s => s.put(p)), () => {}); },
    del: id => { mem.delete(id); return safe(() => tx('readwrite', s => s.delete(id)), () => {}); },
  };
})();
window.addEventListener('error', e => { if (!e.message || e.message === 'Script error.') { console.warn('cross-origin script error', e); return; } toast('תקלה: ' + e.message, 6000); });
window.addEventListener('unhandledrejection', e => toast('תקלה: ' + ((e.reason && e.reason.message) || e.reason), 6000));

/* ---------------- state ---------------- */
const st = { proj: null, surf: {}, active: 'design', mode: 'real', gps: null, sim: false, follow: false, watch: null, avg: null, fix: null };

/* ---------------- three.js viewer ---------------- */
const canvas = $('#c');
let R; st.noGL = false;
try { R = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' }); }
catch (e) { st.noGL = true; console.warn('WebGL unavailable', e); R = { setPixelRatio() {}, setSize() {}, render() {}, capabilities: { getMaxAnisotropy: () => 1 }, shadowMap: {}, domElement: canvas }; }
R.setPixelRatio(Math.min(devicePixelRatio, isMobile ? 1.75 : 2)); R.outputEncoding = THREE.sRGBEncoding;
R.shadowMap.enabled = true; R.shadowMap.type = THREE.PCFSoftShadowMap; R.toneMapping = THREE.ACESFilmicToneMapping; R.toneMappingExposure = 1.05;
const scene = new THREE.Scene(); const HZ = new THREE.Color('#e6dccb'); scene.fog = new THREE.Fog(HZ, 900, 3000);
const cam = new THREE.PerspectiveCamera(50, 1, .3, 8000);
scene.add(new THREE.Mesh(new THREE.SphereGeometry(5000, 32, 16), new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false, fog: false,
  uniforms: { top: { value: new THREE.Color('#5d8fc6') }, hor: { value: HZ } },
  vertexShader: 'varying vec3 p;void main(){p=normalize(position);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
  fragmentShader: 'uniform vec3 top,hor;varying vec3 p;void main(){gl_FragColor=vec4(mix(hor,top,pow(clamp(p.y,0.,1.),.55)),1.);}' })));
scene.add(new THREE.HemisphereLight(0xcfe2ff, 0x8a7458, .55));
const sun = new THREE.DirectionalLight(0xfff1dc, 2.1); sun.castShadow = true; const smz = isMobile ? 2048 : 4096; sun.shadow.mapSize.set(smz, smz); sun.shadow.bias = -.0006; sun.shadow.normalBias = .6; scene.add(sun, sun.target);
const ctl = new THREE.OrbitControls(cam, canvas); ctl.enableDamping = true; ctl.dampingFactor = .08; ctl.screenSpacePanning = false; ctl.maxPolarAngle = Math.PI * .495; ctl.minDistance = 3; ctl.maxDistance = 4000;
let dirty = true; const ask = () => dirty = true; ctl.addEventListener('change', ask);
const world = new THREE.Group(); scene.add(world);
const U = { uMode: { value: 0 }, uZb: { value: 0 }, uExag: { value: 1 }, uZmin: { value: 0 }, uZmax: { value: 1 }, uInt: { value: .5 }, uTex: { value: 0 } };

const GLSL_NOISE = `
float h21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
float vn(vec2 p){vec2 i=floor(p),f=fract(p);vec2 u=f*f*(3.-2.*f);return mix(mix(h21(i),h21(i+vec2(1,0)),u.x),mix(h21(i+vec2(0,1)),h21(i+vec2(1,1)),u.x),u.y);}
float fbm(vec2 p){float s=0.,a=.5;for(int k=0;k<5;k++){s+=a*vn(p);p=p*2.03+17.1;a*=.5;}return s;}
vec3 ramp(float t){vec3 a=vec3(.16,.42,.38),b=vec3(.55,.70,.36),c=vec3(.93,.83,.45),d=vec3(.80,.47,.25),e=vec3(.95,.93,.90);
 return t<.25?mix(a,b,t*4.):t<.5?mix(b,c,(t-.25)*4.):t<.75?mix(c,d,(t-.5)*4.):mix(d,e,(t-.75)*4.);}`;
function terrainMaterial(map) {
  const m = new THREE.MeshStandardMaterial({ map: map || null, roughness: .95, metalness: 0 });
  m.extensions = { derivatives: true };
  m.onBeforeCompile = s => {
    Object.assign(s.uniforms, U);
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute float aD;varying float vD;varying vec3 vWP;varying vec3 vWN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvD=aD;vWP=(modelMatrix*vec4(transformed,1.)).xyz;vWN=normalize(mat3(modelMatrix)*objectNormal);');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vD;varying vec3 vWP;varying vec3 vWN;uniform float uMode,uZb,uExag,uZmin,uZmax,uInt,uTex;' + GLSL_NOISE)
      .replace('#include <map_fragment>', `#include <map_fragment>
      vec3 Nn=normalize(vWN);float sl=1.-abs(Nn.y);float elev=vWP.y/uExag+uZb;
      if(uMode<.5){
        if(uTex<.5){vec2 q=vWP.xz;float n1=fbm(q*.012),n2=fbm(q*.11),n3=vn(q*1.9);
          vec3 c=mix(vec3(.50,.42,.22),vec3(.25,.26,.13),smoothstep(.35,.72,n1+.25*n2));
          c=mix(c,vec3(.40,.24,.14),smoothstep(.6,.82,n1*.7+n2*.5)*.55);
          c=mix(c,vec3(.56,.52,.45),smoothstep(.14,.38,sl+.18*(n2-.5)));
          c=mix(c,vec3(.10,.13,.06),smoothstep(.74,.82,n2*.6+n3*.5)*(1.-smoothstep(.15,.35,sl)));
          diffuseColor.rgb=c*(.86+.28*n3);}
        float stp=smoothstep(.42,.62,sl);
        if(stp>0.){vec2 q=abs(Nn.x)>abs(Nn.z)?vWP.zy/vec2(1.,uExag):vWP.xy/vec2(1.,uExag);float row=floor(q.y/.6);q.x+=h21(vec2(row,3.1))*1.7;
          vec2 g=vec2(q.x/1.05,q.y/.6);vec2 cc=fract(g),ci=floor(g);float e=min(min(cc.x,1.-cc.x)*1.05,min(cc.y,1.-cc.y)*.6);
          vec3 sc=mix(vec3(.43,.38,.30),vec3(.70,.64,.52),h21(ci))*mix(.35,1.,smoothstep(.015,.07,e));diffuseColor.rgb=mix(diffuseColor.rgb,sc,stp);}
      }else if(uMode<1.5){
        float t=clamp((elev-uZmin)/max(.01,uZmax-uZmin),0.,1.);vec3 c=ramp(t);
        float fw=max(fwidth(elev),1e-4);
        float a1=abs(fract(elev/uInt+.5)-.5)*uInt, a5=abs(fract(elev/(uInt*5.)+.5)-.5)*uInt*5.;
        c=mix(c,c*.35,max((1.-smoothstep(0.,fw*1.1,a1))*.55,1.-smoothstep(0.,fw*1.8,a5)));
        diffuseColor.rgb=c;
      }else{
        float t=clamp(abs(vD)/4.,0.,1.);vec3 n=vec3(.82,.80,.75);
        vec3 c=vD<-.05?mix(n,vec3(.80,.18,.08),t):vD>.05?mix(n,vec3(.06,.32,.80),t):n;
        float fw=max(fwidth(vD),1e-4);c=mix(c,c*.45,(1.-smoothstep(0.,fw*1.2,abs(fract(vD/.5+.5)-.5)*.5))*step(.05,abs(vD))*.6);
        diffuseColor.rgb=c;
      }`);
  };
  return m;
}

function surfaceGeometry(S, other, zb, tex) {
  const pos = [], uv = [], dl = []; let idx;
  const push = (x, y, z) => { pos.push(x, z - zb, -y); if (tex) { if (tex.affine) { const a = tex.affine; uv.push(a[0] + a[1] * x + a[2] * y, a[3] + a[4] * x + a[5] * y); } else uv.push((x - tex.bbox[0]) / (tex.bbox[2] - tex.bbox[0]), (y - tex.bbox[1]) / (tex.bbox[3] - tex.bbox[1])); }
    let d = 0; if (other) { const h = other.heightAt(x, y); if (h != null) d = st.active === 'design' ? z - h : h - z; } dl.push(d); };
  if (S.kind === 'grid') {
    const { nx, ny, x0, y0, dx, dy, z } = S; idx = [];
    for (let i = 0; i < ny; i++) for (let j = 0; j < nx; j++) { const v = z[i * nx + j]; push(x0 + j * dx, y0 - i * dy, isNaN(v) ? zb : v); }
    for (let i = 0; i < ny - 1; i++) for (let j = 0; j < nx - 1; j++) { const a = i * nx + j, b = a + 1, c = a + nx, d = c + 1;
      if ([a, b, c, d].some(k => isNaN(z[k]))) continue;
      if ((z[a] - z[d]) ** 2 < (z[b] - z[c]) ** 2) idx.push(a, c, d, a, d, b); else idx.push(a, c, b, b, c, d); }
  } else {
    const { x, y, z, tris } = S; for (let i = 0; i < x.length; i++) push(x[i], y[i], z[i]);
    idx = new Uint32Array(tris.length);
    for (let k = 0; k < tris.length; k += 3) { const a = tris[k], b = tris[k + 1], c = tris[k + 2];
      const cr = (x[b] - x[a]) * (y[c] - y[a]) - (y[b] - y[a]) * (x[c] - x[a]); idx[k] = a; if (cr >= 0) { idx[k + 1] = b; idx[k + 2] = c; } else { idx[k + 1] = c; idx[k + 2] = b; } }
  }
  const G = new THREE.BufferGeometry();
  G.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); G.setAttribute('aD', new THREE.Float32BufferAttribute(dl, 1));
  if (tex) G.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  G.setIndex(Array.isArray(idx) ? new THREE.BufferAttribute(new Uint32Array(idx), 1) : new THREE.BufferAttribute(idx, 1)); G.computeVertexNormals(); G.computeBoundingBox();
  return G;
}

let meshes = {}, lineObj = null, decor = null, texObj = null, zb = 0, skirt = null;
const marker = new THREE.Group(); scene.add(marker); marker.visible = false;
{ const pin = new THREE.Mesh(new THREE.CylinderGeometry(.08, .02, 3, 8), new THREE.MeshStandardMaterial({ color: '#ff3b30' })); pin.position.y = 1.5; marker.add(pin);
  const head = new THREE.Mesh(new THREE.SphereGeometry(.45, 16, 12), new THREE.MeshStandardMaterial({ color: '#ff3b30', emissive: '#661010' })); head.position.y = 3.1; marker.add(head);
  const ring = new THREE.Mesh(new THREE.RingGeometry(.94, 1, 64), new THREE.MeshBasicMaterial({ color: '#ff3b30', transparent: true, opacity: .8, side: THREE.DoubleSide, depthTest: false }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = .15; ring.name = 'ring'; ring.renderOrder = 4; marker.add(ring);
  const disk = new THREE.Mesh(new THREE.CircleGeometry(1, 64), new THREE.MeshBasicMaterial({ color: '#ff3b30', transparent: true, opacity: .15, depthWrite: false, depthTest: false }));
  disk.rotation.x = -Math.PI / 2; disk.position.y = .12; disk.name = 'disk'; disk.renderOrder = 3; marker.add(disk); }
const flags = new THREE.Group(); scene.add(flags);

function clearWorld() { for (const k in meshes) { world.remove(meshes[k]); meshes[k].geometry.dispose(); } meshes = {};
  [lineObj, decor, skirt].forEach(o => o && world.remove(o)); lineObj = decor = skirt = null; }

async function loadTexture(t) { if (!t) return null; return new Promise(res => new THREE.TextureLoader().load(t.url, tx => { tx.encoding = THREE.sRGBEncoding; tx.anisotropy = R.capabilities.getMaxAnisotropy(); res(tx); }, undefined, () => res(null))); }

async function showProject(p) {
  st.proj = p; clearWorld(); st.surf = {};
  for (const k of ['design', 'existing']) if (p.surfaces[k]) st.surf[k] = C.Surface.fromJSON(p.surfaces[k]);
  st.active = st.surf.design ? 'design' : 'existing';
  const all = Object.values(st.surf); if (!all.length && !(p.lines || []).length) { $('#empty').style.display = 'grid'; } else $('#empty').style.display = 'none';
  zb = all.length ? Math.floor(Math.min(...all.map(s => s.zmin))) - 2 : 0; U.uZb.value = zb;
  U.uZmin.value = all.length ? Math.min(...all.map(s => s.zmin)) : 0; U.uZmax.value = all.length ? Math.max(...all.map(s => s.zmax)) : 1;
  U.uExag.value = p.settings.exag || 1; world.scale.y = U.uExag.value; U.uInt.value = p.settings.cint || .5;
  texObj = await loadTexture(p.texture); st.texInfo = p.texture; st.aer = false; U.uTex.value = texObj ? 1 : 0;
  buildMeshes(); buildLines(); buildDecor(); buildFlags(); updateUI(); frame(); ask();
}
function buildMeshes() {
  for (const k in meshes) { world.remove(meshes[k]); meshes[k].geometry.dispose(); } meshes = {};
  for (const k of ['design', 'existing']) { const S = st.surf[k]; if (!S) continue;
    const other = st.surf[k === 'design' ? 'existing' : 'design'];
    const prev = st.active; st.active = k; const G = surfaceGeometry(S, other, zb, texObj && st.texInfo); st.active = prev;
    const m = new THREE.Mesh(G, terrainMaterial(texObj)); m.receiveShadow = m.castShadow = true; m.visible = k === st.active; meshes[k] = m; world.add(m); }
  U.uMode.value = { real: 0, elev: 1, cf: 2 }[st.mode];
  if (skirt) world.remove(skirt); skirt = null;
}
function buildLines() {
  if (lineObj) world.remove(lineObj); lineObj = null; const L = st.proj.lines || []; if (!L.length) return;
  const pos = [], col = [], c = new THREE.Color(), S = st.surf[st.active];
  for (const l of L) { if (l.hidden) continue; c.set(l.color || '#fff'); const p = l.pts;
    for (let i = 0; i + 5 < p.length; i += 3) for (const o of [i, i + 3]) { let z = p[o + 2]; if (!z || Math.abs(z) < 1e-6) z = S ? (S.heightAt(p[o], p[o + 1]) ?? zb) : zb; pos.push(p[o], z - zb + .12, -p[o + 1]); col.push(c.r, c.g, c.b); } }
  const G = new THREE.BufferGeometry(); G.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3)); G.setAttribute('color', new THREE.Float32BufferAttribute(col, 3));
  lineObj = new THREE.LineSegments(G, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: .9 })); lineObj.renderOrder = 2; world.add(lineObj);
}
function buildDecor() {
  if (decor) world.remove(decor); decor = null; const d = st.proj.decor; if (!d) return; decor = new THREE.Group(); world.add(decor);
  const S = st.surf.existing || st.surf.design;
  if (d.bld) { const wm = new THREE.MeshStandardMaterial({ color: '#ece6d8', roughness: .85 }), rm = new THREE.MeshStandardMaterial({ color: '#d4cdbf', roughness: .9 });
    d.bld.forEach((b, n) => { const sh = new THREE.Shape(b.poly.map(p => new THREE.Vector2(p[0], p[1])));
      const fl = b.a > 170 || n % 3 == 0 ? 2 : 1, lo = b.zmin - zb - 1.2, hi = b.zmin - zb + (b.zmax - b.zmin) * .55 + fl * 3.1 + .4;
      const g = new THREE.ExtrudeGeometry(sh, { depth: hi - lo, bevelEnabled: false }); g.rotateX(-Math.PI / 2); g.translate(0, lo, 0);
      const m = new THREE.Mesh(g, [rm, wm]); m.castShadow = m.receiveShadow = true; decor.add(m); }); }
  if (d.trees && S) { const kinds = [{ geo: new THREE.IcosahedronGeometry(1, 1), col: '#7d8a5e', trunk: 1.3, r: 2.4, hh: 1.6 }, { geo: new THREE.ConeGeometry(1, 1, 7), col: '#3f5a35', trunk: 2.6, r: 2.3, hh: 7 }, { geo: new THREE.IcosahedronGeometry(1, 0), col: '#55623d', trunk: 0, r: 1.1, hh: .9 }];
    kinds[0].geo.translate(0, .25, 0); kinds[1].geo.translate(0, .5, 0);
    const m4 = new THREE.Matrix4(), q = new THREE.Quaternion(), sv = new THREE.Vector3(), pv = new THREE.Vector3(), col = new THREE.Color(), up = new THREE.Vector3(0, 1, 0);
    kinds.forEach((K, ti) => { const list = d.trees.filter(t => t[3] === ti); const im = new THREE.InstancedMesh(K.geo, new THREE.MeshStandardMaterial({ roughness: .95, flatShading: true }), list.length); im.castShadow = ti < 2; let n = 0;
      list.forEach(t => { const y = S.heightAt(t[0], t[1]); if (y == null) return; const s = t[2]; q.setFromAxisAngle(up, (t[0] * 13.7 + t[1]) % 6.28);
        if (ti == 1) { sv.set(K.r * s, K.hh * s, K.r * s); pv.set(t[0], y - zb + K.trunk * s, -t[1]); } else { sv.set(K.r * s, K.hh * s * 1.1, K.r * s); pv.set(t[0], y - zb + K.trunk * s + K.hh * s * .55, -t[1]); }
        m4.compose(pv, q, sv); im.setMatrixAt(n, m4); col.set(K.col).offsetHSL(0, 0, ((t[0] * 7.1 + t[1] * 3.3) % 1 - .5) * .08); im.setColorAt(n, col); n++; });
      im.count = n; decor.add(im); }); }
}
function buildFlags() {
  flags.clear(); const S = st.surf[st.active]; if (!st.proj) return;
  for (const c of st.proj.checks || []) { const h = S ? S.heightAt(c.x, c.y) : c.H; if (h == null) continue; const d = c.dZ == null ? null : Math.abs(c.dZ);
    const col = d == null ? '#cccccc' : d < .03 ? '#34c759' : d < .1 ? '#ffd60a' : '#ff3b30';
    const g = new THREE.Mesh(new THREE.CylinderGeometry(.06, .06, 2, 6), new THREE.MeshStandardMaterial({ color: '#f5f5f5' })); g.position.set(c.x, (h - zb) * world.scale.y + 1, -c.y);
    const f = new THREE.Mesh(new THREE.BoxGeometry(.7, .45, .03), new THREE.MeshStandardMaterial({ color: col })); f.position.set(c.x + .37, (h - zb) * world.scale.y + 1.75, -c.y);
    flags.add(g, f); }
  ask();
}
function frame() {
  const all = Object.values(st.surf); let bb;
  if (all.length) { bb = [Infinity, Infinity, -Infinity, -Infinity]; for (const s of all) { bb[0] = Math.min(bb[0], s.bbox[0]); bb[1] = Math.min(bb[1], s.bbox[1]); bb[2] = Math.max(bb[2], s.bbox[2]); bb[3] = Math.max(bb[3], s.bbox[3]); } }
  else bb = [-100, -100, 100, 100];
  const cx = (bb[0] + bb[2]) / 2, cy = (bb[1] + bb[3]) / 2, r = Math.max(30, Math.hypot(bb[2] - bb[0], bb[3] - bb[1]) / 2);
  const mid = all.length ? ((U.uZmin.value + U.uZmax.value) / 2 - zb) * world.scale.y : 0;
  ctl.target.set(cx, mid, -cy); cam.position.set(cx - r * .7, mid + r * .75, -cy + r * 1.05); ctl.update();
  sun.position.set(cx - r * .8, mid + r * 1.1, -cy + r); sun.target.position.set(cx, mid, -cy);
  Object.assign(sun.shadow.camera, { left: -r * 1.2, right: r * 1.2, top: r * 1.2, bottom: -r * 1.2, near: 1, far: r * 4 }); sun.shadow.camera.updateProjectionMatrix();
  scene.fog.near = r * 2.5; scene.fog.far = r * 7; ctl.maxDistance = r * 5; st.r = r; ask();
}
function setActive(k) { st.active = k; for (const m in meshes) meshes[m].visible = m === k; buildLines(); buildFlags(); updateField(); ask(); }

/* ---------------- picking (heightfield ray-march) ---------------- */
function pick(cx, cy) {
  const S = st.surf[st.active]; if (!S) return null; const r = canvas.getBoundingClientRect();
  const v = new THREE.Vector2((cx - r.left) / r.width * 2 - 1, -(cy - r.top) / r.height * 2 + 1); const rc = new THREE.Raycaster(); rc.setFromCamera(v, cam);
  const o = rc.ray.origin, d = rc.ray.direction, p = new THREE.Vector3(); let step = .5;
  for (let s = 0; s < st.r * 12; s += step) { p.copy(o).addScaledVector(d, s); const h = S.heightAt(p.x, -p.z); if (h != null && p.y <= (h - zb) * world.scale.y) return { x: p.x, y: -p.z, h }; step = Math.max(.4, s * .004); }
  return null;
}

/* ---------------- GPS / field ---------------- */
function toLocal(lat, lon) { const p = st.proj; if (!p.origin || p.crs !== 'ITM' || !window.proj4) return null; const [E, N] = proj4('WGS84', 'ITM', [lon, lat]); return { E, N, x: E - p.origin[0], y: N - p.origin[1] }; }
function onPos(pos) {
  const c = pos.coords, L = toLocal(c.latitude, c.longitude); if (!L) return;
  const s = st.proj.settings; const H = c.altitude == null ? null : c.altitude - (s.geoidN ?? 19) + (s.calib || 0);
  st.fix = { ...L, H, hAcc: c.accuracy, vAcc: c.altitudeAccuracy, t: pos.timestamp, sim: false };
  if (st.avg) st.avg.list.push(st.fix);
  updateField();
}
function startGPS() {
  if (st.proj.crs !== 'ITM') { toast('לפרויקט אין קואורדינטות רשת ישראל – אפשר רק סימולציה'); return false; }
  if (!('geolocation' in navigator)) { toast('הדפדפן לא תומך במיקום'); return false; }
  st.watch = navigator.geolocation.watchPosition(onPos, e => { toast(e.code === 1 ? 'אין הרשאת מיקום – אשר בהגדרות הדפדפן' : 'שגיאת GPS: ' + e.message, 4000); },
    { enableHighAccuracy: true, maximumAge: 0, timeout: 20000 });
  return true;
}
function stopGPS() { if (st.watch != null) navigator.geolocation.clearWatch(st.watch); st.watch = null; }
function heights(x, y) { return { d: st.surf.design ? st.surf.design.heightAt(x, y) : null, e: st.surf.existing ? st.surf.existing.heightAt(x, y) : null }; }
function updateField() {
  const f = st.fix; const box = $('#fieldvals'); if (!box) return;
  if (!f) { box.innerHTML = `<div class="wait">${st.sim ? 'הקש על המודל כדי לעמוד בנקודה' : 'מחפש לוויינים…'}</div>`; marker.visible = false; ask(); return; }
  const { d, e } = heights(f.x, f.y); const ref = d ?? e; const dz = f.H != null && ref != null ? f.H - ref : null;
  const good = f.hAcc != null && f.hAcc <= .05 && (f.vAcc == null || f.vAcc <= .08);
  box.innerHTML = `
    <div class="big"><span>הפרש גובה</span><b class="${dz == null ? '' : Math.abs(dz) < .03 ? 'ok' : Math.abs(dz) < .1 ? 'mid' : 'bad'}">${dz == null ? '—' : (dz > 0 ? '+' : '') + (dz * 100).toFixed(0) + ' ס"מ'}</b><small>${dz == null ? '' : dz > 0 ? 'גבוה מהתכנון' : 'נמוך מהתכנון'}</small></div>
    <table><tr><td>גובה מתוכנן</td><td>${fmt(d)}</td></tr><tr><td>קרקע קיימת</td><td>${fmt(e)}</td></tr>
    <tr><td>גובה GPS${st.proj.settings.calib ? ' (מכויל)' : ''}</td><td>${fmt(f.H)} <i>±${f.vAcc == null ? '?' : fmt(f.vAcc, 1)}</i></td></tr>
    <tr><td>מיקום (רשת ישראל)</td><td>${f.E ? fmt(f.E, 1) + ' / ' + fmt(f.N, 1) : fmt(f.x, 1) + ' / ' + fmt(f.y, 1)} <i>±${fmt(f.hAcc, 1)}</i></td></tr></table>
    ${f.sim ? '<p class="note">מצב סימולציה – "גובה GPS" הוא גובה הקרקע הקיימת בנקודה</p>' : good ? '<p class="note ok">דיוק RTK – אפשר לבקר</p>' : '<p class="note bad">דיוק טלפון: הגובה טועה בכמה מטרים. לביקורת אמיתית צריך מקלט RTK.</p>'}`;
  const S = st.surf[st.active]; const h = S ? S.heightAt(f.x, f.y) : null;
  marker.visible = true; marker.position.set(f.x, ((h ?? f.H ?? zb) - zb) * world.scale.y, -f.y);
  const rr = Math.max(.3, f.hAcc || .3); marker.getObjectByName('ring').scale.setScalar(rr); marker.getObjectByName('disk').scale.setScalar(rr);
  if (st.follow) { const dlt = new THREE.Vector3().subVectors(marker.position, ctl.target); ctl.target.add(dlt); cam.position.add(dlt); ctl.update(); }
  ask();
}


/* ---------------- aerial photo (Esri World Imagery tiles; needs the hosted site – the preview blocks remote images) ---------------- */
async function aerial() {
  const p = st.proj, btn = $('#aer');
  if (st.aer) { st.aer = false; btn.setAttribute('aria-pressed', 'false'); texObj = await loadTexture(p.texture); st.texInfo = p.texture; U.uTex.value = texObj ? 1 : 0; $('#attr').style.display = 'none'; buildMeshes(); buildLines(); ask(); return; }
  if (p.crs !== 'ITM' || !window.proj4) { toast('תצלום אוויר זמין רק לפרויקט בקואורדינטות רשת ישראל'); return; }
  const all = Object.values(st.surf); if (!all.length) return;
  const bb = [Math.min(...all.map(s => s.bbox[0])) - 15, Math.min(...all.map(s => s.bbox[1])) - 15, Math.max(...all.map(s => s.bbox[2])) + 15, Math.max(...all.map(s => s.bbox[3])) + 15];
  const o = p.origin, ll = (x, y) => proj4('ITM', 'WGS84', [x + o[0], y + o[1]]);
  const merc = (lon, lat, z) => { const n = 256 * 2 ** z, r = lat * Math.PI / 180; return [(lon + 180) / 360 * n, (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n]; };
  const cs = [[bb[0], bb[1]], [bb[2], bb[1]], [bb[2], bb[3]], [bb[0], bb[3]]].map(c => ll(c[0], c[1]));
  let z = 19, t;
  for (; z > 12; z--) { const P = cs.map(c => merc(c[0], c[1], z)); t = [Math.floor(Math.min(...P.map(q => q[0])) / 256), Math.floor(Math.min(...P.map(q => q[1])) / 256), Math.floor(Math.max(...P.map(q => q[0])) / 256), Math.floor(Math.max(...P.map(q => q[1])) / 256)]; if ((t[2] - t[0] + 1) * (t[3] - t[1] + 1) <= 36) break; }
  const cv = document.createElement('canvas'); cv.width = (t[2] - t[0] + 1) * 256; cv.height = (t[3] - t[1] + 1) * 256; const g = cv.getContext('2d');
  btn.disabled = true; toast('טוען תצלום אוויר…');
  let ok = 0, n = 0; const jobs = [];
  for (let ty = t[1]; ty <= t[3]; ty++) for (let tx = t[0]; tx <= t[2]; tx++) { n++; jobs.push(new Promise(res => { const im = new Image(); im.crossOrigin = 'anonymous';
    im.onload = () => { g.drawImage(im, (tx - t[0]) * 256, (ty - t[1]) * 256); ok++; res(); }; im.onerror = () => res(); setTimeout(res, 15000);
    im.src = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${ty}/${tx}`; })); }
  await Promise.all(jobs); btn.disabled = false;
  if (!ok) { toast('תצלום האוויר לא נטען. בתצוגה המקדימה הוא חסום – הוא יעבוד באתר המותקן.', 6000); return; }
  const uvOf = (x, y) => { const [lon, lat] = ll(x, y); const [px, py] = merc(lon, lat, z); return [(px - t[0] * 256) / cv.width, 1 - (py - t[1] * 256) / cv.height]; };
  const A = [[bb[0], bb[1]], [bb[2], bb[1]], [bb[0], bb[3]]].map(c => [c[0], c[1], ...uvOf(c[0], c[1])]);
  const solve = k => { const [p0, p1, p2] = A; const dx1 = p1[0] - p0[0], dy1 = p1[1] - p0[1], dx2 = p2[0] - p0[0], dy2 = p2[1] - p0[1], det = dx1 * dy2 - dx2 * dy1;
    const d1 = p1[k] - p0[k], d2 = p2[k] - p0[k]; const a1 = (d1 * dy2 - d2 * dy1) / det, a2 = (dx1 * d2 - dx2 * d1) / det; return [p0[k] - a1 * p0[0] - a2 * p0[1], a1, a2]; };
  const tex = new THREE.CanvasTexture(cv); tex.encoding = THREE.sRGBEncoding; tex.anisotropy = R.capabilities.getMaxAnisotropy();
  texObj = tex; st.texInfo = { affine: [...solve(2), ...solve(3)] }; st.aer = true; U.uTex.value = 1; btn.setAttribute('aria-pressed', 'true');
  if (st.mode !== 'real') $('#modeseg [data-v=real]').click();
  $('#attr').style.display = 'block'; buildMeshes(); buildLines(); ask(); toast(ok < n ? `נטענו ${ok} מתוך ${n} אריחים` : 'תצלום אוויר נטען');
}

/* ---------------- UI ---------------- */
function sheet(html, mount) { const s = $('#sheet'); $('#sheetb').innerHTML = html; s.classList.add('on'); if (mount) mount($('#sheetb')); }
function closeSheet() { $('#sheet').classList.remove('on'); }
$('#sheet .x').onclick = closeSheet;

async function renderHome() {
  fetch('projects/index.json', { cache: 'no-store' }).then(r => r.json()).catch(() => []).then(async ready => {
    const have = await DB.all().catch(() => []);
    ready = ready.filter(r => !have.some(p => p.bundled === r.id));
    $('#ready').innerHTML = ready.length ? '<h2 class="sub">פרויקטים מוכנים לפתיחה</h2>' + ready.map(r => `<button class="pcard rc" data-r="${esc(r.id)}"><b>${esc(r.name)}</b><span>${esc(r.note || '')} · לחץ לפתיחה</span></button>`).join('') : '';
    $('#ready').querySelectorAll('.rc').forEach(b => b.onclick = () => loadBundled(ready.find(r => r.id === b.dataset.r)));
  });
  const list = (await DB.all()).sort((a, b) => b.updated - a.updated);
  $('#plist').innerHTML = list.length ? list.map(p => `<button class="pcard" data-id="${esc(p.id)}"><b>${esc(p.name)}</b><span>${p.surfaces.design ? 'מתוכנן ' : ''}${p.surfaces.existing ? 'קיים ' : ''}${p.crs === 'ITM' ? '· רשת ישראל' : '· מקומי'} · ${(p.checks || []).length} נקודות ביקורת</span></button>`).join('')
    : '<p class="muted">עוד אין פרויקטים שמורים.</p>';
  $('#plist').querySelectorAll('.pcard').forEach(b => b.onclick = () => openProject(list.find(p => p.id === b.dataset.id)));
}
async function loadBundled(r) {
  toast('טוען את ' + r.name + '…');
  try {
    const text = await (await fetch(r.file)).text(); const d = C.parseDXF(text);
    const pts = C.dxfSamples(d, r.zLayers);
    const xs = pts.map(q => q[0]).sort((a, b) => a - b), ys = pts.map(q => q[1]).sort((a, b) => a - b);
    const origin = [Math.round(xs[xs.length >> 1] / 100) * 100, Math.round(ys[ys.length >> 1] / 100) * 100];
    const p = { id: uid(), bundled: r.id, name: r.name, created: Date.now(), updated: Date.now(), crs: looksITM(pts) ? 'ITM' : 'local', origin, surfaces: {}, lines: [], checks: [], settings: { geoidN: 19, calib: 0, exag: 1, cint: .25 } };
    p.surfaces[r.role || 'existing'] = C.buildTIN(pts, origin).toJSON();
    p.lines = d.lines.map(l => ({ layer: l.layer, color: l.color, pts: Float32Array.from(l.pts.flatMap(q => [q[0] - origin[0], q[1] - origin[1], q[2]])) }));
    await DB.put(p); await openProject(p);
  } catch (e) { toast('הטעינה נכשלה: ' + e.message, 5000); }
}
function go(view) { document.body.dataset.view = view; if (view === 'home') { stopGPS(); renderHome(); } resize(); }
async function openProject(p) { if (st.noGL) toast('הדפדפן הזה לא מציג תלת־ממד (WebGL כבוי). נסה דפדפן Chrome מעודכן.', 7000); go('proj'); $('#pname').textContent = p.name; await showProject(p); const h = $('#hint'); h.style.opacity = 1; clearTimeout(h.t); h.t = setTimeout(() => h.style.opacity = 0, 5000); }
async function save() { st.proj.updated = Date.now(); await DB.put(st.proj); }

function newProject() {
  sheet(`<h2>פרויקט חדש</h2><label>שם הפרויקט<input id="np" maxlength="60" placeholder="למשל: גבעת רונן – שלב א׳"></label><button class="pri" id="npok">צור</button>`, b => {
    const i = b.querySelector('#np'); i.focus();
    b.querySelector('#npok').onclick = async () => { const name = i.value.trim() || 'פרויקט ללא שם';
      const p = { id: uid(), name, created: Date.now(), updated: Date.now(), crs: null, origin: null, surfaces: {}, lines: [], checks: [], settings: { geoidN: 19, calib: 0, exag: 1, cint: .5 } };
      await DB.put(p); closeSheet(); await openProject(p); importFile(); };
  });
}

/* import */
function importFile() { const f = $('#file'); f.value = ''; f.click(); }
$('#file').onchange = async e => { const file = e.target.files[0]; if (!file) return; try { await handleFile(file); } catch (err) { toast('שגיאה: ' + err.message, 5000); console.error(err); } };
function looksITM(pts) { if (!pts.length) return false; const s = pts.slice(0, 200); return s.every(p => p[0] > 100000 && p[0] < 300000 && p[1] > 350000 && p[1] < 1400000); }
function ensureOrigin(pts) { const p = st.proj; if (p.origin) return; const xs = pts.map(q => q[0]).sort((a, b) => a - b), ys = pts.map(q => q[1]).sort((a, b) => a - b);
  p.origin = [Math.round(xs[xs.length >> 1] / 100) * 100, Math.round(ys[ys.length >> 1] / 100) * 100]; p.crs = looksITM(pts) ? 'ITM' : 'local'; }
const roleSel = (id, def) => `<select id="${id}"><option value="existing"${def === 'existing' ? ' selected' : ''}>קרקע קיימת (מדידה)</option><option value="design"${def === 'design' ? ' selected' : ''}>מתוכנן (תכנון)</option><option value="none">לא להשתמש</option></select>`;
async function handleFile(file) {
  const name = file.name.toLowerCase();
  if (name.endsWith('.dwg')) { sheet(`<h2>קובץ DWG</h2><p>DWG הוא פורמט סגור של Autodesk, והדפדפן לא יכול לקרוא אותו.</p><ol><li>בקש מהמודד/מתכנן גם <b>DXF</b> או <b>LandXML</b> (מ-Civil 3D: Export → LandXML).</li><li>או המר בעצמך עם <b>ODA File Converter</b> (חינמי, Windows/Mac) → פלט DXF ASCII.</li><li>אחרי ההמרה – ייבא כאן את ה-DXF.</li></ol>`); return; }
  const text = await file.text();
  if (name.endsWith('.xml') || name.endsWith('.landxml') || /<LandXML/i.test(text.slice(0, 500))) return importLandXML(text, file.name);
  if (name.endsWith('.dxf') || /^\s*0\s*\r?\n\s*SECTION/.test(text.slice(0, 50))) return importDXF(text, file.name);
  return importCSV(text, file.name);
}
function defaultRole() { return st.proj.surfaces.existing && !st.proj.surfaces.design ? 'design' : 'existing'; }
async function commitSurface(role, pts, tris) {
  if (role === 'none' || pts.length < 3) return;
  ensureOrigin(pts); toast('בונה משטח מ-' + pts.length.toLocaleString() + ' נקודות…');
  await new Promise(r => setTimeout(r, 30));
  const S = C.buildTIN(pts, st.proj.origin, tris); st.proj.surfaces[role] = S.toJSON();
}
function importCSV(text, fname) {
  const r = C.parseCSV(text);
  sheet(`<h2>${esc(fname)}</h2><p>${r.pts.length.toLocaleString()} נקודות · עמודות: E=${r.cols.E + 1}, N=${r.cols.N + 1}, Z=${r.cols.Z + 1} · ${r.order === 'ITM' ? 'רשת ישראל (ITM)' : 'קואורדינטות מקומיות'}</p>
    <label>שימוש${roleSel('role', defaultRole())}</label><button class="pri" id="go">בנה משטח</button>`, b => b.querySelector('#go').onclick = async () => {
      await commitSurface(b.querySelector('#role').value, r.pts); closeSheet(); await save(); await showProject(st.proj); toast('המשטח נוסף'); });
}
function importLandXML(text, fname) {
  const r = C.parseLandXML(text);
  if (!r.surfaces.length && r.points.length < 3) throw new Error('לא נמצאו משטחים או נקודות בקובץ');
  const items = r.surfaces.map((s, i) => ({ label: `משטח "${esc(s.name)}" – ${s.pts.length.toLocaleString()} נק׳, ${(s.tris.length / 3).toLocaleString()} משולשים`, pts: s.pts, tris: s.tris }));
  if (r.points.length >= 3) items.push({ label: `נקודות (CgPoints) – ${r.points.length}`, pts: r.points, tris: null });
  sheet(`<h2>${esc(fname)}</h2>${items.map((it, i) => `<div class="li"><span>${it.label}</span>${roleSel('r' + i, i === 0 ? defaultRole() : 'none')}</div>`).join('')}<button class="pri" id="go">ייבא</button>`, b => b.querySelector('#go').onclick = async () => {
    for (let i = 0; i < items.length; i++) await commitSurface(b.querySelector('#r' + i).value, items[i].pts, items[i].tris);
    closeSheet(); await save(); await showProject(st.proj); toast('יובא בהצלחה'); });
}
function importDXF(text, fname) {
  const d = C.parseDXF(text); const names = Object.keys(d.layers).sort();
  if (!names.length) throw new Error('לא נמצאו ישויות בקובץ');
  sheet(`<h2>${esc(fname)}</h2><p>${d.points.length} נקודות · ${d.lines.length} קווים · ${d.texts.length} טקסטי גובה · ${d.faces.length} משטחים</p>
   <label>שימוש בגבהים${roleSel('role', defaultRole())}</label>
   <div class="lt"><div class="lh"><span>שכבה</span><span>גבהים</span><span>קווים</span></div>${names.map((n, i) => { const L = d.layers[n]; const hasZ = L.z > 0 || L.text > 0;
     return `<div class="lr"><span><i style="background:${esc(L.color)}"></i>${esc(n)} <small>${L.count}${L.text ? ' · ' + L.text + ' גבהים' : ''}</small></span><input type="checkbox" data-z="${i}"${hasZ ? ' checked' : ''}><input type="checkbox" data-l="${i}" checked></div>`; }).join('')}</div>
   <button class="pri" id="go">ייבא</button>`, b => b.querySelector('#go').onclick = async () => {
      const zl = names.filter((n, i) => b.querySelector(`[data-z="${i}"]`).checked), ll = names.filter((n, i) => b.querySelector(`[data-l="${i}"]`).checked);
      const pts = C.dxfSamples(d, zl); const role = b.querySelector('#role').value;
      const allXY = pts.length ? pts : d.lines.flatMap(l => l.pts).concat(d.points.map(p => p.slice(0, 3)));
      if (!allXY.length) throw new Error('אין נתונים'); ensureOrigin(allXY);
      if (role !== 'none' && pts.length >= 3) await commitSurface(role, pts); else if (role !== 'none') toast('לא נמצאו מספיק נקודות גובה בשכבות שנבחרו', 4000);
      const o = st.proj.origin; st.proj.lines = (st.proj.lines || []).concat(d.lines.filter(l => ll.includes(l.layer)).map(l => ({ layer: l.layer, color: l.color, pts: Float32Array.from(l.pts.flatMap(p => [p[0] - o[0], p[1] - o[1], p[2]])) })));
      closeSheet(); await save(); await showProject(st.proj); toast('יובא בהצלחה'); });
}

/* checks list / export */
function checksCSV() { const p = st.proj, o = p.origin || [0, 0];
  const rows = [['#', 'תאריך', 'E', 'N', 'גובה GPS', 'מתוכנן', 'קיים', 'הפרש (ס"מ)', 'דיוק אופקי', 'דיוק אנכי', 'הערה']];
  (p.checks || []).forEach((c, i) => rows.push([i + 1, new Date(c.t).toLocaleString('he-IL'), (c.x + o[0]).toFixed(3), (c.y + o[1]).toFixed(3), fmt(c.H, 3), fmt(c.zd, 3), fmt(c.ze, 3), c.dZ == null ? '' : (c.dZ * 100).toFixed(1), fmt(c.hAcc, 2), fmt(c.vAcc, 2), c.note || '']));
  return '﻿' + rows.map(r => r.map(v => /[",\n]/.test(String(v)) ? '"' + String(v).replace(/"/g, '""') + '"' : v).join(',')).join('\n'); }
function showChecks() { const p = st.proj, L = p.checks || [];
  sheet(`<h2>נקודות ביקורת (${L.length})</h2>${L.length ? `<div class="scroll"><table class="ct"><tr><th>#</th><th>מתוכנן</th><th>GPS</th><th>הפרש</th><th>הערה</th></tr>${L.map((c, i) => `<tr data-i="${i}"><td>${i + 1}</td><td>${fmt(c.zd)}</td><td>${fmt(c.H)}</td><td class="${c.dZ == null ? '' : Math.abs(c.dZ) < .03 ? 'ok' : Math.abs(c.dZ) < .1 ? 'mid' : 'bad'}">${c.dZ == null ? '—' : (c.dZ * 100).toFixed(0)}</td><td>${esc(c.note || '')}${c.photo ? ' 📷' : ''}</td></tr>`).join('')}</table></div>
    <div class="row2"><button class="pri" id="dl">הורד CSV (Excel)</button><button id="cp">העתק</button></div>` : '<p class="muted">עדיין לא נשמרו נקודות. במצב שטח לחץ "שמור נקודה".</p>'}`, b => {
      const dl = b.querySelector('#dl'); if (dl) dl.onclick = () => { try { const a = document.createElement('a'); a.href = URL.createObjectURL(new Blob([checksCSV()], { type: 'text/csv' })); a.download = (p.name || 'project') + '-checks.csv'; document.body.appendChild(a); a.click(); a.remove(); } catch (e) { toast('הורדה חסומה – השתמש בהעתק'); } };
      const cp = b.querySelector('#cp'); if (cp) cp.onclick = async () => { try { await navigator.clipboard.writeText(checksCSV()); toast('הועתק'); } catch (e) { toast('ההעתקה נחסמה'); } };
      b.querySelectorAll('tr[data-i]').forEach(tr => tr.onclick = () => { const c = L[+tr.dataset.i]; closeSheet(); const S = st.surf[st.active]; const h = S?.heightAt(c.x, c.y) ?? zb;
        ctl.target.set(c.x, (h - zb) * world.scale.y, -c.y); cam.position.set(c.x - 25, (h - zb) * world.scale.y + 30, -c.y + 35); ctl.update(); ask(); });
    }); }
function savePoint() {
  const f = st.fix; if (!f) { toast('אין מיקום עדיין'); return; }
  sheet(`<h2>שמירת נקודת ביקורת</h2><label>הערה<input id="nt" maxlength="120" placeholder="למשל: פינת מגרש 12, ראש קיר"></label>
    <label class="ph">צילום (לא חובה)<input id="pf" type="file" accept="image/*" capture="environment"></label><button class="pri" id="ok">שמור</button>`, b => {
      b.querySelector('#ok').onclick = async () => { const { d, e } = heights(f.x, f.y); const ref = d ?? e;
        let photo = null; const file = b.querySelector('#pf').files[0];
        if (file) photo = await new Promise(res => { const img = new Image(); img.onload = () => { const s = Math.min(1, 900 / Math.max(img.width, img.height)); const cv = document.createElement('canvas'); cv.width = img.width * s; cv.height = img.height * s; cv.getContext('2d').drawImage(img, 0, 0, cv.width, cv.height); res(cv.toDataURL('image/jpeg', .75)); }; img.onerror = () => res(null); img.src = URL.createObjectURL(file); });
        st.proj.checks = st.proj.checks || []; st.proj.checks.push({ t: Date.now(), x: f.x, y: f.y, H: f.H, hAcc: f.hAcc, vAcc: f.vAcc, zd: d, ze: e, dZ: f.H != null && ref != null ? f.H - ref : null, note: b.querySelector('#nt').value.trim(), photo, sim: !!f.sim });
        await save(); closeSheet(); buildFlags(); toast('נשמרה נקודה ' + st.proj.checks.length); };
    });
}
function calibrate() {
  const f = st.fix; if (!f || f.H == null) { toast('צריך מיקום עם גובה כדי לכייל'); return; }
  const { d, e } = heights(f.x, f.y);
  sheet(`<h2>כיול גובה</h2><p>עמוד על נקודה שהגובה שלה ידוע (נקודת מודד, ראש מכסה, אבן שפה מסומנת) והנח את הטלפון עליה.</p>
    <label>גובה ידוע בנקודה<input id="kh" type="number" step="0.01" inputmode="decimal" value="${d != null ? d.toFixed(2) : e != null ? e.toFixed(2) : ''}"></label>
    <p class="muted">גובה GPS נוכחי: ${fmt(f.H - (st.proj.settings.calib || 0))} (לפני כיול)</p><div class="row2"><button class="pri" id="ok">כייל</button><button id="rs">אפס כיול</button></div>`, b => {
      b.querySelector('#ok').onclick = async () => { const k = parseFloat(b.querySelector('#kh').value); if (isNaN(k)) return; st.proj.settings.calib = k - (f.H - (st.proj.settings.calib || 0)); await save(); closeSheet(); toast('כויל: תיקון ' + st.proj.settings.calib.toFixed(2) + ' מ׳'); };
      b.querySelector('#rs').onclick = async () => { st.proj.settings.calib = 0; await save(); closeSheet(); toast('הכיול אופס'); };
    });
}
function averaging() {
  if (st.sim || !st.watch) { toast('מדידה ממוצעת זמינה רק עם GPS אמיתי'); return; }
  const btn = $('#avg'); st.avg = { list: [], t0: Date.now() }; btn.disabled = true; let left = 20;
  const tick = setInterval(() => { left--; btn.textContent = 'ממצע… ' + left; if (left > 0) return; clearInterval(tick); btn.disabled = false; btn.textContent = 'מדידה ממוצעת';
    const L = st.avg.list; st.avg = null; if (L.length < 3) { toast('מעט מדי קריאות'); return; }
    const m = k => L.reduce((s, f) => s + (f[k] ?? 0), 0) / L.length, sd = k => Math.sqrt(L.reduce((s, f) => s + ((f[k] ?? 0) - m(k)) ** 2, 0) / L.length);
    st.fix = { ...L[L.length - 1], x: m('x'), y: m('y'), E: m('E'), N: m('N'), H: L[0].H == null ? null : m('H'), hAcc: Math.max(Math.hypot(sd('x'), sd('y')), m('hAcc') / Math.sqrt(L.length)), vAcc: L[0].vAcc == null ? null : Math.max(sd('H'), m('vAcc') / Math.sqrt(L.length)) };
    stopGPS(); updateField(); toast(`ממוצע של ${L.length} קריאות – המיקום הוקפא. לחץ "GPS" להמשך`, 4500); $('#gps').setAttribute('aria-pressed', 'false'); }, 1000);
}
function settings() { const p = st.proj, s = p.settings;
  sheet(`<h2>הגדרות פרויקט</h2><label>שם<input id="sn" value="${esc(p.name)}" maxlength="60"></label>
   <label>הגבהה אנכית: <b id="exv">${s.exag || 1}×</b><input id="ex" type="range" min="1" max="4" step=".5" value="${s.exag || 1}"></label>
   <label>מרווח קווי גובה (מ׳)<select id="ci">${[.1, .25, .5, 1, 2, 5].map(v => `<option${v == (s.cint || .5) ? ' selected' : ''}>${v}</option>`).join('')}</select></label>
   <label>גאואיד – הפרש אליפסואיד/פני ים (מ׳)<input id="gn" type="number" step=".1" value="${s.geoidN ?? 19}"></label><p class="muted">בישראל בערך 17–21 מ׳. כיול בנקודה ידועה מתקן את זה ממילא.</p>
   <p class="muted">מערכת: ${p.crs === 'ITM' ? 'רשת ישראל החדשה (ITM)' : p.crs === 'local' ? 'מקומית (ללא GPS)' : '—'} ${p.origin ? '· ראשית ' + p.origin.join(' / ') : ''}</p>
   <div class="lt">${(p.lines || []).length ? [...new Set(p.lines.map(l => l.layer))].map((n, i) => `<div class="lr"><span>${esc(n)}</span><input type="checkbox" data-ly="${esc(n)}"${p.lines.some(l => l.layer === n && !l.hidden) ? ' checked' : ''}></div>`).join('') : ''}</div>
   <div class="row2"><button class="pri" id="ok">שמור</button><button class="danger" id="del">מחק פרויקט</button></div>`, b => {
     b.querySelector('#ex').oninput = e => b.querySelector('#exv').textContent = e.target.value + '×';
     b.querySelector('#ok').onclick = async () => { p.name = b.querySelector('#sn').value.trim() || p.name; s.exag = +b.querySelector('#ex').value; s.cint = +b.querySelector('#ci').value; s.geoidN = +b.querySelector('#gn').value;
       b.querySelectorAll('[data-ly]').forEach(c => p.lines.forEach(l => { if (l.layer === c.dataset.ly) l.hidden = !c.checked; }));
       await save(); closeSheet(); $('#pname').textContent = p.name; await showProject(p); };
     b.querySelector('#del').onclick = () => { b.querySelector('#del').textContent = 'לחץ שוב למחיקה סופית'; b.querySelector('#del').onclick = async () => { await DB.del(p.id); closeSheet(); go('home'); toast('הפרויקט נמחק'); }; };
   }); }

function updateUI() { const p = st.proj; const both = st.surf.design && st.surf.existing;
  $('#surfseg').style.display = both ? '' : 'none';
  $('#surfseg').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.v === st.active));
  $('#modeseg').querySelector('[data-v=cf]').style.display = both ? '' : 'none';
  $('#aer').style.display = p.crs === 'ITM' ? '' : 'none'; $('#aer').setAttribute('aria-pressed', !!st.aer);
  $('#field').classList.toggle('on', !!st.fieldOn); }
function seg(sel, fn) { $(sel).querySelectorAll('button').forEach(b => b.onclick = () => { $(sel).querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x === b)); fn(b.dataset.v); }); }
seg('#surfseg', v => setActive(v));
seg('#modeseg', v => { st.mode = v; U.uMode.value = { real: 0, elev: 1, cf: 2 }[v];
  $('#legend').innerHTML = v === 'elev' ? `<i class="grad"></i><span>${fmt(U.uZmin.value, 1)} – ${fmt(U.uZmax.value, 1)} מ׳ · קו כל ${U.uInt.value} מ׳</span>` : v === 'cf' ? '<span><i style="background:#cc2e14"></i>חפירה <i style="background:#1052cc"></i>מילוי · קו כל 0.5 מ׳</span>' : '';
  $('#legend').style.display = v === 'real' ? 'none' : 'flex'; ask(); });
$('#back').onclick = () => go('home');
$('#newp').onclick = newProject;
const dm = $('#demo'); if (dm) dm.onclick = loadDemo;
$('#imp').onclick = importFile; $('#imp2').onclick = importFile;
$('#chk').onclick = showChecks; $('#set').onclick = settings;
$('#fieldbtn').onclick = () => { st.fieldOn = !st.fieldOn; $('#fieldbtn').setAttribute('aria-pressed', st.fieldOn); if (!st.fieldOn) { stopGPS(); st.sim = false; st.fix = null; marker.visible = false; $('#gps').setAttribute('aria-pressed', 'false'); $('#sim').setAttribute('aria-pressed', 'false'); } updateUI(); updateField(); resize(); };
$('#gps').onclick = () => { if (st.watch != null) { stopGPS(); $('#gps').setAttribute('aria-pressed', 'false'); return; } st.sim = false; $('#sim').setAttribute('aria-pressed', 'false'); if (startGPS()) { $('#gps').setAttribute('aria-pressed', 'true'); st.fix = null; updateField(); } };
$('#sim').onclick = () => { st.sim = !st.sim; $('#sim').setAttribute('aria-pressed', st.sim); if (st.sim) { stopGPS(); $('#gps').setAttribute('aria-pressed', 'false'); st.fix = null; toast('הקש על המודל כדי "לעמוד" בנקודה'); } updateField(); };
$('#follow').onclick = () => { st.follow = !st.follow; $('#follow').setAttribute('aria-pressed', st.follow); updateField(); };
$('#aer').onclick = aerial; $('#cal').onclick = calibrate; $('#avg').onclick = averaging; $('#savept').onclick = savePoint;
$('#topv').onclick = () => { const t = ctl.target.clone(); cam.position.set(t.x, t.y + st.r * 2.2, t.z + .01); ctl.update(); ask(); };
$('#home').onclick = () => frame();
function lift(s) { const d = Math.max(1, cam.position.distanceTo(ctl.target) * .06) * s; cam.position.y += d; ctl.target.y += d * .35; ctl.update(); ask(); }
function hold(el, f) { let t; const g = () => { f(); t = setTimeout(g, 90); }; el.addEventListener('pointerdown', e => { e.preventDefault(); f(); t = setTimeout(g, 350); }); ['pointerup', 'pointerleave', 'pointercancel'].forEach(v => el.addEventListener(v, () => clearTimeout(t))); }
hold($('#up'), () => lift(1)); hold($('#down'), () => lift(-1));

let down = null; canvas.addEventListener('pointerdown', e => down = [e.clientX, e.clientY, performance.now()]);
canvas.addEventListener('pointerup', e => { if (!down || Math.hypot(e.clientX - down[0], e.clientY - down[1]) > 6 || performance.now() - down[2] > 500) return;
  const p = pick(e.clientX, e.clientY); if (!p) return;
  if (st.fieldOn && st.sim) { const ex = st.surf.existing?.heightAt(p.x, p.y) ?? p.h; const o = st.proj.origin; st.fix = { x: p.x, y: p.y, E: o && st.proj.crs === 'ITM' ? p.x + o[0] : null, N: o && st.proj.crs === 'ITM' ? p.y + o[1] : null, H: ex, hAcc: .02, vAcc: .02, t: Date.now(), sim: true }; updateField(); return; }
  const { d, e: ex } = heights(p.x, p.y); const o = st.proj.origin;
  const info = $('#info'); info.innerHTML = `<button class="x" aria-label="סגור">×</button><div class="hbig">${fmt(d ?? ex)}<small> מ׳ ${d != null ? 'מתוכנן' : 'קרקע'}</small></div><table><tr><td>מתוכנן</td><td>${fmt(d)}</td></tr><tr><td>קיים</td><td>${fmt(ex)}</td></tr>${d != null && ex != null ? `<tr><td>${d - ex >= 0 ? 'מילוי' : 'חפירה'}</td><td>${fmt(Math.abs(d - ex))} מ׳</td></tr>` : ''}${o && st.proj.crs === 'ITM' ? `<tr><td>E / N</td><td>${fmt(p.x + o[0], 1)} / ${fmt(p.y + o[1], 1)}</td></tr>` : ''}</table>`;
  info.style.display = 'block'; info.querySelector('.x').onclick = () => info.style.display = 'none'; });

function resize() { const w = canvas.clientWidth, h = canvas.clientHeight; if (!w || !h) return; R.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); ask(); }
addEventListener('resize', resize); new ResizeObserver(resize).observe(canvas);
const ng = $('#ng'), fw = new THREE.Vector3();
(function loop() { requestAnimationFrame(loop); if (ctl.update()) dirty = true;
  if (marker.visible) { const k = 1 + .08 * Math.sin(performance.now() / 250); marker.children[1].scale.setScalar(k); dirty = true; }
  if (dirty && document.body.dataset.view === 'proj') { cam.getWorldDirection(fw); ng.setAttribute('transform', `rotate(${Math.atan2(-fw.x, -fw.z) * 180 / Math.PI} 15 15)`); R.render(scene, cam); dirty = false; } })();

/* ---------------- demo project (Givat Ronen, local coords) ---------------- */
async function decodeHeights(url, zb0) { const img = await new Promise((res, rej) => { const i = new Image(); i.onload = () => res(i); i.onerror = rej; i.src = url; });
  const cv = document.createElement('canvas'); cv.width = img.width; cv.height = img.height; const g = cv.getContext('2d'); g.drawImage(img, 0, 0); const d = g.getImageData(0, 0, img.width, img.height).data;
  const z = new Float32Array(img.width * img.height); for (let k = 0; k < z.length; k++) z[k] = (d[k * 4] * 256 + d[k * 4 + 1]) / 500 + zb0; return { z, nx: img.width, ny: img.height }; }
async function loadDemo() {
  const ex = (await DB.all()).find(p => p.demo); if (ex) return openProject(ex);
  toast('טוען הדגמה…');
  try {
    const m = await (await fetch('demo/meta.json')).json();
    const [hE, hZ] = await Promise.all([decodeHeights('demo/hE.png', m.zb), decodeHeights('demo/hZ.png', m.zb)]);
    const grid = h => ({ kind: 'grid', nx: h.nx, ny: h.ny, x0: -m.w / 2, y0: m.h / 2, dx: m.w / (h.nx - 1), dy: m.h / (h.ny - 1), z: h.z });
    const flip = a => a.map(p => [p[0], -p[1]]);
    const lines = m.plots.map(p => ({ layer: 'מגרשים', color: '#ffffff', pts: Float32Array.from([...p.poly, p.poly[0]].flatMap(q => [q[0], -q[1], p.z])) }));
    lines.push({ layer: 'ציר כביש', color: '#ffd60a', pts: Float32Array.from(m.center.flatMap(c => [c[0], -c[1], c[2] + .05])) });
    const trees = await (await fetch('demo/trees.json')).json();
    const p = { id: uid(), demo: true, name: 'הדגמה: גבעת רונן', created: Date.now(), updated: Date.now(), crs: 'local', origin: [0, 0], surfaces: { design: grid(hZ), existing: grid(hE) }, lines,
      checks: [], settings: { geoidN: 19, calib: 0, exag: 1, cint: .5 }, texture: { url: 'demo/tex.jpg', bbox: [-m.w / 2, -m.h / 2, m.w / 2, m.h / 2] },
      decor: { trees: trees.map(t => [t[0], -t[1], t[2], t[3]]), bld: m.bld.map(b => ({ ...b, poly: flip(b.poly) })) } };
    await DB.put(p); openProject(p);
  } catch (e) { toast('טעינת ההדגמה נכשלה: ' + e.message, 5000); }
}

if ('serviceWorker' in navigator && location.protocol === 'https:' && !location.hostname.endsWith('claudeusercontent.com')) navigator.serviceWorker.register('sw.js').catch(() => {});
go('home');
}
