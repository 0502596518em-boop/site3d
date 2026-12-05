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
R.shadowMap.enabled = true; R.shadowMap.type = THREE.PCFSoftShadowMap; R.toneMapping = THREE.ACESFilmicToneMapping; R.toneMappingExposure = .95;
const scene = new THREE.Scene(); const HZ = new THREE.Color('#e6dccb'); scene.fog = new THREE.Fog(HZ, 900, 3000);
const cam = new THREE.PerspectiveCamera(50, 1, .3, 8000);
scene.add(new THREE.Mesh(new THREE.SphereGeometry(5000, 32, 16), new THREE.ShaderMaterial({ side: THREE.BackSide, depthWrite: false, fog: false,
  uniforms: { top: { value: new THREE.Color('#5d8fc6') }, hor: { value: HZ } },
  vertexShader: 'varying vec3 p;void main(){p=normalize(position);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}',
  fragmentShader: 'uniform vec3 top,hor;varying vec3 p;void main(){gl_FragColor=vec4(mix(hor,top,pow(clamp(p.y,0.,1.),.55)),1.);}' })));
scene.add(new THREE.HemisphereLight(0xcfe2ff, 0x8a7458, .55));
const sun = new THREE.DirectionalLight(0xfff1dc, 1.6); sun.castShadow = true; const smz = isMobile ? 2048 : 4096; sun.shadow.mapSize.set(smz, smz); sun.shadow.bias = -.0006; sun.shadow.normalBias = .6; scene.add(sun, sun.target);
const ctl = new THREE.OrbitControls(cam, canvas); ctl.enableDamping = true; ctl.dampingFactor = .08; ctl.screenSpacePanning = false; ctl.maxPolarAngle = Math.PI * .495; ctl.minDistance = 3; ctl.maxDistance = 4000;
let dirty = true; const ask = () => dirty = true; ctl.addEventListener('change', ask);
const world = new THREE.Group(); scene.add(world);
const U = { uMode: { value: 0 }, uZb: { value: 0 }, uExag: { value: 1 }, uZmin: { value: 0 }, uZmax: { value: 1 }, uInt: { value: .5 } };

const GLSL_RAMP = `
float h21(vec2 p){p=fract(p*vec2(123.34,456.21));p+=dot(p,p+45.32);return fract(p.x*p.y);}
vec3 ramp(float t){vec3 a=vec3(.16,.42,.38),b=vec3(.55,.70,.36),c=vec3(.93,.83,.45),d=vec3(.80,.47,.25),e=vec3(.95,.93,.90);
 return t<.25?mix(a,b,t*4.):t<.5?mix(b,c,(t-.25)*4.):t<.75?mix(c,d,(t-.5)*4.):mix(d,e,(t-.75)*4.);}`;
function terrainMaterial(map, lines) {
  const m = new THREE.MeshStandardMaterial({ map, roughness: .95, metalness: 0 });
  m.extensions = { derivatives: true };
  m.onBeforeCompile = s => {
    Object.assign(s.uniforms, U); s.uniforms.uLines = { value: lines };
    s.vertexShader = s.vertexShader.replace('#include <common>', '#include <common>\nattribute float aD;varying float vD;varying vec3 vWP;varying vec3 vWN;')
      .replace('#include <begin_vertex>', '#include <begin_vertex>\nvD=aD;vWP=(modelMatrix*vec4(transformed,1.)).xyz;vWN=normalize(mat3(modelMatrix)*objectNormal);');
    s.fragmentShader = s.fragmentShader.replace('#include <common>', '#include <common>\nvarying float vD;varying vec3 vWP;varying vec3 vWN;uniform float uMode,uZb,uExag,uZmin,uZmax,uInt;uniform sampler2D uLines;' + GLSL_RAMP)
      .replace('#include <map_fragment>', `#include <map_fragment>
      vec3 Nn=normalize(vWN);float sl=1.-abs(Nn.y);float elev=vWP.y/uExag+uZb;
      if(uMode<.5){
        float stp=smoothstep(.45,.65,sl);
        if(stp>0.){vec2 q=abs(Nn.x)>abs(Nn.z)?vWP.zy/vec2(1.,uExag):vWP.xy/vec2(1.,uExag);float row=floor(q.y/.6);q.x+=h21(vec2(row,3.1))*1.7;
          vec2 g=vec2(q.x/1.05,q.y/.6);vec2 cc=fract(g),ci=floor(g);float e=min(min(cc.x,1.-cc.x)*1.05,min(cc.y,1.-cc.y)*.6);
          vec3 sc=mix(vec3(.43,.38,.30),vec3(.70,.64,.52),h21(ci))*mix(.35,1.,smoothstep(.015,.07,e));diffuseColor.rgb=mix(diffuseColor.rgb,sc,stp);}
      }else if(uMode<1.5){
        float t=clamp((elev-uZmin)/max(.01,uZmax-uZmin),0.,1.);vec3 c=ramp(t);float fw=max(fwidth(elev),1e-4);
        float a1=abs(fract(elev/uInt+.5)-.5)*uInt,a5=abs(fract(elev/(uInt*5.)+.5)-.5)*uInt*5.;
        c=mix(c,c*.35,max((1.-smoothstep(0.,fw*1.1,a1))*.55,1.-smoothstep(0.,fw*1.8,a5)));diffuseColor.rgb=c;
      }else{
        float t=clamp(abs(vD)/4.,0.,1.);vec3 n=vec3(.82,.80,.75);vec3 c=vD<-.05?mix(n,vec3(.80,.18,.08),t):vD>.05?mix(n,vec3(.06,.32,.80),t):n;
        float fw=max(fwidth(vD),1e-4);c=mix(c,c*.45,(1.-smoothstep(0.,fw*1.2,abs(fract(vD/.5+.5)-.5)*.5))*step(.05,abs(vD))*.6);diffuseColor.rgb=c;
      }
      vec4 LL=sRGBToLinear(texture2D(uLines,vUv));diffuseColor.rgb=mix(diffuseColor.rgb,LL.rgb,LL.a);`);
  };
  return m;
}

/* --- regular display grid sampled from any surface; gaps outside the data are filled from the nearest data --- */
function displayGrid(S, bb, cell) {
  const nx = Math.max(2, Math.round((bb[2] - bb[0]) / cell) + 1), ny = Math.max(2, Math.round((bb[3] - bb[1]) / cell) + 1);
  const dx = (bb[2] - bb[0]) / (nx - 1), dy = (bb[3] - bb[1]) / (ny - 1), N = nx * ny;
  const z = new Float32Array(N), ok = new Uint8Array(N), seen = new Uint8Array(N), q = new Int32Array(N); let qt = 0;
  for (let i = 0; i < ny; i++) for (let j = 0; j < nx; j++) { const k = i * nx + j, h = S.heightAt(bb[0] + j * dx, bb[3] - i * dy); if (h != null && isFinite(h)) { z[k] = h; ok[k] = seen[k] = 1; q[qt++] = k; } }
  if (!qt) z.fill(S.zmin || 0);
  for (let qh = 0; qh < qt; qh++) { const k = q[qh], i = (k / nx) | 0, j = k - i * nx;
    for (const n of [j > 0 ? k - 1 : -1, j < nx - 1 ? k + 1 : -1, i > 0 ? k - nx : -1, i < ny - 1 ? k + nx : -1]) if (n >= 0 && !seen[n]) { seen[n] = 1; z[n] = z[k]; q[qt++] = n; } }
  for (let it = 0; it < 8; it++) for (let i = 1; i < ny - 1; i++) for (let j = 1; j < nx - 1; j++) { const k = i * nx + j; if (!ok[k]) z[k] = (z[k - 1] + z[k + 1] + z[k - nx] + z[k + nx]) / 4; }
  return { nx, ny, dx, dy, z, ok, bb };
}
function gridGeometry(g, other, sign) {
  const { nx, ny, dx, dy, z, bb } = g, N = nx * ny, pos = new Float32Array(N * 3), uv = new Float32Array(N * 2), dl = new Float32Array(N);
  for (let i = 0; i < ny; i++) for (let j = 0; j < nx; j++) { const k = i * nx + j, x = bb[0] + j * dx, y = bb[3] - i * dy;
    pos[k * 3] = x; pos[k * 3 + 1] = z[k] - zb; pos[k * 3 + 2] = -y; uv[k * 2] = j / (nx - 1); uv[k * 2 + 1] = 1 - i / (ny - 1);
    if (other && g.ok[k]) { const h = other.heightAt(x, y); if (h != null) dl[k] = sign * (z[k] - h); } }
  const idx = new Uint32Array((nx - 1) * (ny - 1) * 6); let p = 0;
  for (let i = 0; i < ny - 1; i++) for (let j = 0; j < nx - 1; j++) { const a = i * nx + j, b = a + 1, c = a + nx, d = c + 1;
    if ((z[a] - z[d]) ** 2 < (z[b] - z[c]) ** 2) { idx[p++] = a; idx[p++] = c; idx[p++] = d; idx[p++] = a; idx[p++] = d; idx[p++] = b; } else { idx[p++] = a; idx[p++] = c; idx[p++] = b; idx[p++] = b; idx[p++] = c; idx[p++] = d; } }
  const G = new THREE.BufferGeometry(); G.setAttribute('position', new THREE.BufferAttribute(pos, 3)); G.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  G.setAttribute('aD', new THREE.BufferAttribute(dl, 1)); G.setIndex(new THREE.BufferAttribute(idx, 1)); G.computeVertexNormals(); return G;
}
/* --- ground texture painted in canvas: dry soil, scrub, rock on slopes, soft shading --- */
function hash2(x, y) { const s = Math.sin(x * 127.1 + y * 311.7) * 43758.5453; return s - Math.floor(s); }
function vnoise(x, y) { const xi = Math.floor(x), yi = Math.floor(y), xf = x - xi, yf = y - yi, u = xf * xf * (3 - 2 * xf), v = yf * yf * (3 - 2 * yf);
  const a = hash2(xi, yi), b = hash2(xi + 1, yi), c = hash2(xi, yi + 1), d = hash2(xi + 1, yi + 1); return a + (b - a) * u + (c - a) * v + (a - b - c + d) * u * v; }
function fbm2(x, y) { return vnoise(x, y) * .5 + vnoise(x * 2.1 + 5, y * 2.1 + 3) * .3 + vnoise(x * 4.3 + 9, y * 4.3 + 1) * .2; }
function texSize(g) { const W = Math.min(2048, Math.max(768, Math.round((g.nx - 1) * 6))); return [W, Math.max(2, Math.round(W * (g.bb[3] - g.bb[1]) / (g.bb[2] - g.bb[0])))]; }
function groundCanvas(g) {
  const { nx, ny, dx, dy, z, ok, bb } = g; const small = document.createElement('canvas'); small.width = nx; small.height = ny;
  const sc = small.getContext('2d'), id = sc.createImageData(nx, ny), D = id.data;
  for (let i = 0; i < ny; i++) for (let j = 0; j < nx; j++) { const k = i * nx + j, x = bb[0] + j * dx, y = bb[3] - i * dy;
    const gx = (z[i * nx + Math.min(nx - 1, j + 1)] - z[i * nx + Math.max(0, j - 1)]) / (2 * dx), gy = (z[Math.min(ny - 1, i + 1) * nx + j] - z[Math.max(0, i - 1) * nx + j]) / (2 * dy);
    const sl = Math.hypot(gx, gy), n1 = fbm2(x / 45, y / 45), n2 = fbm2(x / 9, y / 9);
    let r = 168 + (n1 - .5) * 46, gg = 148 + (n1 - .5) * 40, b = 108 + (n1 - .5) * 26;               // dry soil / straw
    const ol = Math.max(0, Math.min(1, (n2 - .45) * 2.2)); r += (112 - r) * ol * .5; gg += (112 - gg) * ol * .5; b += (72 - b) * ol * .5; // olive scrub patches
    const rk = Math.max(0, Math.min(1, (sl - .45) * 1.6 + (n2 - .5) * .4)); r += (184 - r) * rk; gg += (176 - gg) * rk; b += (160 - b) * rk; // rock on slopes
    const lap = (i > 1 && j > 1 && i < ny - 2 && j < nx - 2) ? z[k] - (z[k - 2] + z[k + 2] + z[k - 2 * nx] + z[k + 2 * nx]) / 4 : 0;
    const shade = Math.max(.78, Math.min(1.1, 1 + lap * .35 - gx * .06 + gy * .06)) * (ok[k] ? 1 : .93);
    D[k * 4] = r * shade; D[k * 4 + 1] = gg * shade; D[k * 4 + 2] = b * shade; D[k * 4 + 3] = 255; }
  sc.putImageData(id, 0, 0);
  const [W, H] = texSize(g); const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const c = cv.getContext('2d');
  c.imageSmoothingEnabled = true; c.imageSmoothingQuality = 'high'; c.drawImage(small, 0, 0, W, H);
  // grain
  const t = document.createElement('canvas'); t.width = t.height = 128; const tc = t.getContext('2d'), td = tc.createImageData(128, 128);
  for (let k = 0; k < 128 * 128; k++) { const v = 128 + (Math.random() - .5) * 90; td.data[k * 4] = td.data[k * 4 + 1] = td.data[k * 4 + 2] = v; td.data[k * 4 + 3] = 255; }
  tc.putImageData(td, 0, 0); c.globalAlpha = .22; c.globalCompositeOperation = 'overlay'; c.fillStyle = c.createPattern(t, 'repeat'); c.fillRect(0, 0, W, H);
  // pebbles + shrubs
  c.globalCompositeOperation = 'source-over'; const mpp = (bb[2] - bb[0]) / W, area = (bb[2] - bb[0]) * (bb[3] - bb[1]);
  for (let n = 0; n < Math.min(40000, area * 1.2); n++) { const px = Math.random() * W, py = Math.random() * H; c.globalAlpha = .35; c.fillStyle = Math.random() < .5 ? '#e8e0cc' : '#8c7a5c'; c.fillRect(px, py, Math.max(1, .08 / mpp), Math.max(1, .08 / mpp)); }
  for (let n = 0; n < Math.min(9000, area / 12); n++) { const px = Math.random() * W, py = Math.random() * H; const j = Math.min(nx - 1, Math.round(px / W * (nx - 1))), i = Math.min(ny - 1, Math.round(py / H * (ny - 1)));
    if (fbm2((bb[0] + px * mpp) / 9, (bb[3] - py * mpp) / 9) < .5) continue; const rr = Math.max(1.5, (.22 + Math.random() * .45) / mpp);
    c.globalAlpha = .25; c.fillStyle = '#3a3420'; c.beginPath(); c.arc(px + rr * .5, py + rr * .4, rr * .9, 0, 7); c.fill();
    c.globalAlpha = .9; c.fillStyle = ['#5f6b3c', '#6e7745', '#4f5a33'][n % 3]; c.beginPath(); c.arc(px, py, rr, 0, 7); c.fill(); }
  c.globalAlpha = 1; return cv;
}
function linesCanvas(g, lines) {
  const [W, H] = texSize(g); const cv = document.createElement('canvas'); cv.width = W; cv.height = H; const c = cv.getContext('2d'), bb = g.bb;
  const X = x => (x - bb[0]) / (bb[2] - bb[0]) * W, Y = y => (bb[3] - y) / (bb[3] - bb[1]) * H, ppm = W / (bb[2] - bb[0]), wpx = m => Math.max(2, m * ppm);
  c.lineJoin = c.lineCap = 'round';
  for (const l of lines || []) { if (l.hidden) continue; const p = l.pts, name = (l.layer || '').toUpperCase();
    const plot = /PLOT|מגרש|גבול|BOUND|PARCEL/.test(name), cont = /CONT|קו.?גובה/.test(name);
    c.strokeStyle = plot ? '#ffffff' : (l.color || '#ffffff'); c.globalAlpha = cont ? .55 : .95; c.lineWidth = plot ? wpx(.5) : cont ? wpx(.1) : wpx(.2);
    c.beginPath(); for (let i = 0; i < p.length; i += 3) { const x = X(p[i]), y = Y(p[i + 1]); i ? c.lineTo(x, y) : c.moveTo(x, y); } c.stroke();
    if (plot) { c.strokeStyle = '#18c254'; c.lineWidth = wpx(.28); c.stroke(); } }
  c.globalAlpha = 1; return cv;
}
const canvasTex = cv => { const t = new THREE.CanvasTexture(cv); t.encoding = THREE.sRGBEncoding; t.anisotropy = R.capabilities.getMaxAnisotropy(); return t; };

let meshes = {}, lineObj = null, decor = null, zb = 0, skirt = null, ground = null, tex = {}, linesTex = null;
const marker = new THREE.Group(); scene.add(marker); marker.visible = false;
{ const pin = new THREE.Mesh(new THREE.CylinderGeometry(.08, .02, 3, 8), new THREE.MeshStandardMaterial({ color: '#ff3b30' })); pin.position.y = 1.5; marker.add(pin);
  const head = new THREE.Mesh(new THREE.SphereGeometry(.45, 16, 12), new THREE.MeshStandardMaterial({ color: '#ff3b30', emissive: '#661010' })); head.position.y = 3.1; marker.add(head);
  const ring = new THREE.Mesh(new THREE.RingGeometry(.94, 1, 64), new THREE.MeshBasicMaterial({ color: '#ff3b30', transparent: true, opacity: .8, side: THREE.DoubleSide, depthTest: false }));
  ring.rotation.x = -Math.PI / 2; ring.position.y = .15; ring.name = 'ring'; ring.renderOrder = 4; marker.add(ring);
  const disk = new THREE.Mesh(new THREE.CircleGeometry(1, 64), new THREE.MeshBasicMaterial({ color: '#ff3b30', transparent: true, opacity: .15, depthWrite: false, depthTest: false }));
  disk.rotation.x = -Math.PI / 2; disk.position.y = .12; disk.name = 'disk'; disk.renderOrder = 3; marker.add(disk); }
const flags = new THREE.Group(); scene.add(flags);

function clearWorld() { for (const k in meshes) { world.remove(meshes[k]); meshes[k].geometry.dispose(); } meshes = {};
  [lineObj, decor, skirt, ground].forEach(o => o && world.remove(o)); lineObj = decor = skirt = ground = null; }

async function loadImage(url) { return new Promise(res => { const i = new Image(); i.onload = () => res(i); i.onerror = () => res(null); i.src = url; }); }

async function showProject(p) {
  st.proj = p; clearWorld(); st.surf = {};
  for (const k of ['design', 'existing']) if (p.surfaces[k]) st.surf[k] = C.Surface.fromJSON(p.surfaces[k]);
  st.active = st.surf.design ? 'design' : 'existing';
  const all = Object.values(st.surf); $('#empty').style.display = !all.length ? 'grid' : 'none';
  zb = all.length ? Math.floor(Math.min(...all.map(s => s.zmin))) - 2 : 0; U.uZb.value = zb;
  U.uZmin.value = all.length ? Math.min(...all.map(s => s.zmin)) : 0; U.uZmax.value = all.length ? Math.max(...all.map(s => s.zmax)) : 1;
  U.uExag.value = p.settings.exag || 1; world.scale.y = U.uExag.value; U.uInt.value = p.settings.cint || .5;
  if (all.length) { const b = [Math.min(...all.map(s => s.bbox[0])), Math.min(...all.map(s => s.bbox[1])), Math.max(...all.map(s => s.bbox[2])), Math.max(...all.map(s => s.bbox[3]))];
    const m = Math.max(4, Math.max(b[2] - b[0], b[3] - b[1]) * .06); st.bb = [b[0] - m, b[1] - m, b[2] + m, b[3] + m];
    const A = (st.bb[2] - st.bb[0]) * (st.bb[3] - st.bb[1]); st.cell = Math.max(.25, Math.sqrt(A / 110000)); }
  st.img = p.texture ? await loadImage(p.texture.url) : null; st.aer = false;
  buildMeshes(); buildDecor(); buildFlags(); updateUI(); frame(); ask();
}
function paintImage(cv, img, ibb) { const c = cv.getContext('2d'), bb = st.bb, W = cv.width, H = cv.height;
  c.drawImage(img, (ibb[0] - bb[0]) / (bb[2] - bb[0]) * W, (bb[3] - ibb[3]) / (bb[3] - bb[1]) * H, (ibb[2] - ibb[0]) / (bb[2] - bb[0]) * W, (ibb[3] - ibb[1]) / (bb[3] - bb[1]) * H); }
function buildMeshes() {
  for (const k in meshes) { world.remove(meshes[k]); meshes[k].geometry.dispose(); } meshes = {}; tex = {}; linesTex = null;
  if (!st.bb) return; st.dg = {};
  let g0 = null;
  for (const k of ['design', 'existing']) { const S = st.surf[k]; if (!S) continue;
    const other = st.surf[k === 'design' ? 'existing' : 'design'];
    const g = displayGrid(S, st.bb, st.cell); st.dg[k] = g; g0 = g0 || g;
    const cv = groundCanvas(g); if (st.img) paintImage(cv, st.img, st.proj.texture.bbox);
    tex[k] = canvasTex(cv);
    if (!linesTex) linesTex = canvasTex(linesCanvas(g, st.proj.lines));
    const m = new THREE.Mesh(gridGeometry(g, other, k === 'design' ? 1 : -1), terrainMaterial(tex[k], linesTex)); m.receiveShadow = m.castShadow = true; m.visible = k === st.active; meshes[k] = m; world.add(m); }
  U.uMode.value = { real: 0, elev: 1, cf: 2 }[st.mode];
  buildSkirt();
}
function buildLines() { buildMeshes(); }
function buildSkirt() {
  [skirt, ground].forEach(o => o && world.remove(o)); skirt = ground = null; const g = st.dg && st.dg[st.active]; if (!g) return;
  const { nx, ny, z, bb, dx, dy } = g, base = (U.uZmin.value - zb) - Math.max(3, (U.uZmax.value - U.uZmin.value) * .4);
  const sc = document.createElement('canvas'); sc.width = 32; sc.height = 256; const q = sc.getContext('2d'); const cols = ['#b9a47c', '#a58c64', '#cdbb98', '#9c8058', '#c2ad86', '#8d6e4c'];
  let y = 0, n = 0; while (y < 256) { const hh = 8 + hash2(n, 3) * 26; q.fillStyle = cols[(hash2(n, 7) * cols.length) | 0]; q.fillRect(0, y, 32, hh); y += hh; n++; }
  const stx = canvasTex(sc); stx.wrapS = stx.wrapT = THREE.RepeatWrapping; const sm = new THREE.MeshStandardMaterial({ map: stx, roughness: 1, side: THREE.DoubleSide });
  const P = (i, j) => [bb[0] + j * dx, z[i * nx + j] - zb, -(bb[3] - i * dy)];
  const edges = [[...Array(nx).keys()].map(j => [0, j]), [...Array(ny).keys()].map(i => [i, nx - 1]), [...Array(nx).keys()].map(j => [ny - 1, nx - 1 - j]), [...Array(ny).keys()].map(i => [ny - 1 - i, 0])];
  skirt = new THREE.Group(); const sz = Math.max(4, (U.uZmax.value - U.uZmin.value) * .6);
  for (const e of edges) { const p = [], u = [], ix = []; let L = 0, prev = null;
    e.forEach(([i, j], m) => { const v = P(i, j); if (prev) L += Math.hypot(v[0] - prev[0], v[2] - prev[2]); prev = v; p.push(v[0], v[1], v[2], v[0], base, v[2]); u.push(L / sz, (v[1] - base) / sz, L / sz, 0); if (m) { const b = m * 2; ix.push(b - 2, b - 1, b, b, b - 1, b + 1); } });
    const g2 = new THREE.BufferGeometry(); g2.setAttribute('position', new THREE.Float32BufferAttribute(p, 3)); g2.setAttribute('uv', new THREE.Float32BufferAttribute(u, 2)); g2.setIndex(ix); g2.computeVertexNormals();
    const mm = new THREE.Mesh(g2, sm); mm.castShadow = true; skirt.add(mm); }
  world.add(skirt);
  ground = new THREE.Mesh(new THREE.PlaneGeometry(st.r * 30 || 3000, st.r * 30 || 3000), new THREE.MeshStandardMaterial({ color: '#d9cfbf', roughness: 1 }));
  ground.rotation.x = -Math.PI / 2; ground.position.set((bb[0] + bb[2]) / 2, base - .02, -(bb[1] + bb[3]) / 2); ground.receiveShadow = true; world.add(ground);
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
  const all = Object.values(st.surf); const bb = st.bb && all.length ? st.bb : [-100, -100, 100, 100];
  const cx = (bb[0] + bb[2]) / 2, cy = (bb[1] + bb[3]) / 2, r = Math.max(30, Math.hypot(bb[2] - bb[0], bb[3] - bb[1]) / 2);
  const mid = all.length ? ((U.uZmin.value + U.uZmax.value) / 2 - zb) * world.scale.y : 0;
  const asp = Math.min(1, cam.aspect || 1), f = 1 / Math.pow(asp, .55); ctl.target.set(cx, mid, -cy); cam.position.set(cx - r * .62 * f, mid + r * .78 * f, -cy + r * .95 * f); ctl.update();
  sun.position.set(cx - r * .8, mid + r * 1.1, -cy + r); sun.target.position.set(cx, mid, -cy);
  Object.assign(sun.shadow.camera, { left: -r * 1.2, right: r * 1.2, top: r * 1.2, bottom: -r * 1.2, near: 1, far: r * 4 }); sun.shadow.camera.updateProjectionMatrix();
  scene.fog.near = r * 2.5; scene.fog.far = r * 7; ctl.maxDistance = r * 5; st.r = r; ask();
}
function setActive(k) { st.active = k; for (const m in meshes) meshes[m].visible = m === k; buildSkirt(); buildFlags(); updateField(); ask(); }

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
    <div class="big"><span>הפרש גובה</span><b class="${dz == null ? '' : Math.abs(dz) < .03 ? 'ok' : Math.abs(dz) < .1 ? 'mid' : 'bad'}">${dz == null ? '—' : (dz > 0 ? '+' : '') + (dz * 100).toFixed(0) + ' ס"מ'}</b><small>${dz == null ? '' : Math.abs(dz) < .005 ? 'תואם' : dz > 0 ? (d != null ? 'גבוה מהתכנון' : 'גבוה מהמדידה') : (d != null ? 'נמוך מהתכנון' : 'נמוך מהמדידה')}</small></div>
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
  if (st.aer) { st.aer = false; btn.setAttribute('aria-pressed', 'false'); for (const k in meshes) { meshes[k].material.map = tex[k]; meshes[k].material.needsUpdate = true; } $('#attr').style.display = 'none'; ask(); return; }
  if (p.crs !== 'ITM' || !window.proj4) { toast('תצלום אוויר זמין רק לפרויקט בקואורדינטות רשת ישראל'); return; }
  if (!st.bb) return; const bb = st.bb;
  const o = p.origin, ll = (x, y) => proj4('ITM', 'WGS84', [x + o[0], y + o[1]]);
  const merc = (lon, lat, z) => { const n = 256 * 2 ** z, r = lat * Math.PI / 180; return [(lon + 180) / 360 * n, (1 - Math.log(Math.tan(r) + 1 / Math.cos(r)) / Math.PI) / 2 * n]; };
  const cs = [[bb[0], bb[1]], [bb[2], bb[1]], [bb[2], bb[3]], [bb[0], bb[3]]].map(c => ll(c[0], c[1]));
  let z = 19, t;
  for (; z > 12; z--) { const P = cs.map(c => merc(c[0], c[1], z)); t = [Math.floor(Math.min(...P.map(q => q[0])) / 256), Math.floor(Math.min(...P.map(q => q[1])) / 256), Math.floor(Math.max(...P.map(q => q[0])) / 256), Math.floor(Math.max(...P.map(q => q[1])) / 256)]; if ((t[2] - t[0] + 1) * (t[3] - t[1] + 1) <= 36) break; }
  const tcv = document.createElement('canvas'); tcv.width = (t[2] - t[0] + 1) * 256; tcv.height = (t[3] - t[1] + 1) * 256; const g = tcv.getContext('2d');
  btn.disabled = true; toast('טוען תצלום אוויר…');
  let ok = 0, n = 0; const jobs = [];
  for (let ty = t[1]; ty <= t[3]; ty++) for (let tx = t[0]; tx <= t[2]; tx++) { n++; jobs.push(new Promise(res => { const im = new Image(); im.crossOrigin = 'anonymous';
    im.onload = () => { g.drawImage(im, (tx - t[0]) * 256, (ty - t[1]) * 256); ok++; res(); }; im.onerror = () => res(); setTimeout(res, 15000);
    im.src = `https://server.arcgisonline.com/ArcGIS/rest/services/World_Imagery/MapServer/tile/${z}/${ty}/${tx}`; })); }
  await Promise.all(jobs); btn.disabled = false;
  if (!ok) { toast('תצלום האוויר לא נטען – בדוק חיבור לאינטרנט.', 6000); return; }
  const g0 = st.dg[st.active] || Object.values(st.dg)[0]; const [W, H] = texSize(g0);
  const out = document.createElement('canvas'); out.width = W; out.height = H; const oc = out.getContext('2d');
  // affine: output pixel -> tile-canvas pixel, from three corners
  const pix = (x, y) => { const [lon, lat] = ll(x, y); const [px, py] = merc(lon, lat, z); return [px - t[0] * 256, py - t[1] * 256]; };
  const a0 = pix(bb[0], bb[3]), a1 = pix(bb[2], bb[3]), a2 = pix(bb[0], bb[1]);
  const m = [(a1[0] - a0[0]) / W, (a1[1] - a0[1]) / W, (a2[0] - a0[0]) / H, (a2[1] - a0[1]) / H, a0[0], a0[1]];
  const det = m[0] * m[3] - m[2] * m[1]; const inv = [m[3] / det, -m[1] / det, -m[2] / det, m[0] / det];
  oc.setTransform(inv[0], inv[1], inv[2], inv[3], -(inv[0] * m[4] + inv[2] * m[5]), -(inv[1] * m[4] + inv[3] * m[5]));
  oc.drawImage(tcv, 0, 0); oc.setTransform(1, 0, 0, 1, 0, 0);
  const at = canvasTex(out); for (const k in meshes) { meshes[k].material.map = at; meshes[k].material.needsUpdate = true; }
  st.aer = true; btn.setAttribute('aria-pressed', 'true'); if (st.mode !== 'real') $('#modeseg [data-v=real]').click();
  $('#attr').style.display = 'block'; ask(); toast(ok < n ? `נטענו ${ok} מתוך ${n} אריחים` : 'תצלום אוויר נטען');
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
$('#file').onchange = async e => { const file = e.target.files[0]; if (!file) return; try { await handleFile(file); } catch (err) { console.error(err); explain('לא הצלחתי לקרוא את הקובץ', `"${esc(file.name)}": ${esc(err.message)}`); } };
function looksITM(pts) { if (!pts.length) return false; const s = pts.slice(0, 200); return s.every(p => p[0] > 100000 && p[0] < 300000 && p[1] > 350000 && p[1] < 1400000); }
function ensureOrigin(pts) { const p = st.proj; if (p.origin) return; const xs = pts.map(q => q[0]).sort((a, b) => a - b), ys = pts.map(q => q[1]).sort((a, b) => a - b);
  p.origin = [Math.round(xs[xs.length >> 1] / 100) * 100, Math.round(ys[ys.length >> 1] / 100) * 100]; p.crs = looksITM(pts) ? 'ITM' : 'local'; }
const roleSel = (id, def) => `<select id="${id}"><option value="existing"${def === 'existing' ? ' selected' : ''}>קרקע קיימת (מדידה)</option><option value="design"${def === 'design' ? ' selected' : ''}>מתוכנן (תכנון)</option><option value="none">לא להשתמש</option></select>`;
const HELP = `<p>הקבצים שהאפליקציה קוראת: <b>DXF</b> (מהמודד או מאוטוקאד), <b>LandXML</b>, או קובץ נקודות <b>CSV/TXT</b> (E, N, גובה).</p><p>יש לך רק PDF / DWFx / DWG? שלח אותו ל-Claude והוא ימיר אותו ל-DXF.</p>`;
function explain(title, msg) { sheet(`<h2>${title}</h2><p>${msg}</p>${HELP}`); }
async function handleFile(file) {
  const name = file.name.toLowerCase(), ext = name.split('.').pop();
  if (['dwl', 'dwl2', 'bak', 'sv$', 'lck', 'lock'].includes(ext) || file.size < 300) { explain('זה קובץ זמני, בלי נתונים', `"${esc(file.name)}" הוא קובץ נעילה/גיבוי זמני של אוטוקאד (${file.size} בייט). אין בו מדידה. בחר את קובץ ה-DXF.`); return; }
  if (['pdf', 'dwfx', 'dwf', 'xps'].includes(ext)) { explain('זה קובץ הדפסה', `"${esc(file.name)}" הוא קובץ הדפסה (כמו תמונה של השרטוט). הגבהים כתובים בו כציור ולא כמספרים, ולכן האפליקציה לא יכולה לקרוא אותם.`); return; }
  if (['png', 'jpg', 'jpeg', 'heic', 'webp', 'tif', 'tiff', 'doc', 'docx', 'xls', 'xlsx', 'zip', 'rar'].includes(ext)) { explain('סוג קובץ לא נתמך', `"${esc(file.name)}" אינו קובץ מדידה.`); return; }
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
  $('#aer').style.display = $('#gm').style.display = p.crs === 'ITM' ? '' : 'none'; $('#aer').setAttribute('aria-pressed', !!st.aer);
  $('#field').classList.toggle('on', !!st.fieldOn); }
function seg(sel, fn) { $(sel).querySelectorAll('button').forEach(b => b.onclick = () => { $(sel).querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x === b)); fn(b.dataset.v); }); }
seg('#surfseg', v => setActive(v));
seg('#modeseg', v => { st.mode = v; U.uMode.value = { real: 0, elev: 1, cf: 2 }[v];
  $('#legend').innerHTML = v === 'elev' ? `<i class="grad"></i><span><bdi dir="ltr">${fmt(U.uZmin.value, 1)} … ${fmt(U.uZmax.value, 1)}</bdi> מ׳ · קו כל ${U.uInt.value} מ׳</span>` : v === 'cf' ? '<span><i style="background:#cc2e14"></i>חפירה <i style="background:#1052cc"></i>מילוי · קו כל 0.5 מ׳</span>' : '';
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
$('#aer').onclick = aerial;
$('#gm').onclick = () => { const p = st.proj; if (p.crs !== 'ITM' || !st.bb) { toast('צריך פרויקט בקואורדינטות רשת ישראל'); return; }
  const E = Math.round((st.bb[0] + st.bb[2]) / 2 + p.origin[0]), N = Math.round((st.bb[1] + st.bb[3]) / 2 + p.origin[1]);
  const a = document.createElement('a'); a.href = `https://www.govmap.gov.il/?c=${E},${N}&z=10&b=2`; a.target = '_blank'; a.rel = 'noopener'; document.body.appendChild(a); a.click(); a.remove(); }; $('#cal').onclick = calibrate; $('#avg').onclick = averaging; $('#savept').onclick = savePoint;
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
