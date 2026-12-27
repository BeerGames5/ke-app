"use strict";

// =====================================================================
//  3D-model dat meegroeit met de print (WebGL2, geen bibliotheken)
//
//  ke_model.py op de printer maakt van de gcode een compact bestand (.kem)
//  met alle lijnen, op printvolgorde, plus de plek van elke lijn in het
//  gcode-bestand. Klipper meldt bij welke byte hij is; daarmee weten we
//  precies welke lijnen er al liggen.
// =====================================================================

const KIND = { OUTER: 0, INNER: 1, SKIN: 2, FILL: 3, SUPPORT: 4, SKIRT: 5 };
const BED = 220;

class KeModel {
  static async parse(buf) {
    const dv = new DataView(buf);
    if (dv.getUint32(0, false) !== 0x4b454d31) throw new Error("Onbekend modelbestand");
    const hlen = dv.getUint32(4, true);
    const head = JSON.parse(new TextDecoder().decode(new Uint8Array(buf, 8, hlen)));
    if (!("DecompressionStream" in window)) throw new Error("Voor het 3D-model is iOS 16.4 of nieuwer nodig");
    const raw = await new Response(
      new Blob([new Uint8Array(buf, 8 + hlen)]).stream().pipeThrough(new DecompressionStream("deflate"))).arrayBuffer();
    return new KeModel(head, raw);
  }

  constructor(head, raw) {
    const { nl, np, nv } = head;
    let pos = 0;
    const take = (T, n) => { const a = new T(raw.slice(pos, pos + n * T.BYTES_PER_ELEMENT)); pos += a.byteLength; return a; };
    this.head = head;
    this.layerZ = take(Float32Array, nl);
    this.layerPoly = take(Uint32Array, nl + 1);
    this.polyOff = take(Uint32Array, np);
    this.polyVert = take(Uint32Array, np + 1);
    this.polyKind = take(Uint8Array, np);
    const pts = take(Int16Array, nv * 2);
    for (let i = 2; i < pts.length; i++) pts[i] += pts[i - 2];   // verschillen optellen
    this.pts = pts;
    this.layers = nl;
    this.build();
  }

  // Twee reeksen: de buitenkant (altijd zichtbaar) en de binnenkant, die we
  // alleen bij de bovenste lagen tekenen. Dat scheelt veel rekenwerk.
  build() {
    const { layers, layerPoly, polyVert, polyKind, pts, layerZ } = this;
    const np = polyKind.length;
    this.pre = [new Uint32Array(np + 1), new Uint32Array(np + 1)];
    for (let p = 0; p < np; p++) {
      const segs = polyVert[p + 1] - polyVert[p] - 1;
      const g = this.group(p);
      this.pre[g][p + 1] = this.pre[g][p] + segs;
      this.pre[1 - g][p + 1] = this.pre[1 - g][p];
    }
    this.data = [0, 1].map((g) => new Int16Array(this.pre[g][np] * 7));
    const at = [0, 0];
    for (let l = 0; l < layers; l++) {
      const z = Math.round(layerZ[l] * 100);
      const h = Math.max(5, Math.min(60, z - (l ? Math.round(layerZ[l - 1] * 100) : 0)));
      for (let p = layerPoly[l]; p < layerPoly[l + 1]; p++) {
        const g = this.group(p), d = this.data[g];
        let o = at[g];
        for (let v = polyVert[p]; v < polyVert[p + 1] - 1; v++) {
          d[o++] = pts[v * 2]; d[o++] = pts[v * 2 + 1]; d[o++] = pts[v * 2 + 2]; d[o++] = pts[v * 2 + 3];
          d[o++] = z; d[o++] = h; d[o++] = polyKind[p];
        }
        at[g] = o;
      }
    }
    this.pts = null; // niet meer nodig, geheugen vrijgeven
  }

  group(p) { const k = this.polyKind[p]; return k === KIND.INNER || k === KIND.FILL ? 1 : 0; }

  // Plek in het gcode-bestand -> hoeveel lijnen er liggen.
  headAt(filePos) {
    const off = this.polyOff, n = off.length;
    let lo = 0, hi = n;
    while (lo < hi) { const m = (lo + hi) >> 1; if (off[m] <= filePos) lo = m + 1; else hi = m; }
    if (lo >= n) return { poly: n, frac: 0 };
    const from = lo ? off[lo - 1] : Math.max(0, off[0] - 200);
    return { poly: lo, frac: Math.max(0, Math.min(1, (filePos - from) / Math.max(1, off[lo] - from))) };
  }

  layerOf(poly) {
    const lp = this.layerPoly;
    let lo = 0, hi = this.layers - 1;
    while (lo < hi) { const m = (lo + hi + 1) >> 1; if (lp[m] <= poly) lo = m; else hi = m - 1; }
    return lo;
  }

  // Aantal lijnstukjes (met breukdeel) per reeks.
  counts(h) {
    const out = [this.pre[0][h.poly], this.pre[1][h.poly]];
    if (h.poly < this.polyOff.length) {
      const g = this.group(h.poly);
      out[g] += (this.pre[g][h.poly + 1] - this.pre[g][h.poly]) * h.frac;
    }
    return out;
  }
}

// ---------------------------------------------------------------------
//  Shaders
// ---------------------------------------------------------------------
const VS_BEAD = `#version 300 es
precision highp float; precision highp int;
layout(location=0) in vec4 aSeg;   // x0 y0 x1 y1 (1/100 mm)
layout(location=1) in vec3 aZ;     // z, laaghoogte, soort
uniform mat4 uMvp; uniform float uHead; uniform float uBase; uniform float uGlow;
out vec3 vPos; out vec3 vCol; out float vHot;
uniform vec3 uPal[7];
void main() {
  float id = float(gl_InstanceID) + uBase;
  vec2 a = aSeg.xy * .01, b = aSeg.zw * .01;
  b = mix(a, b, clamp(uHead - id, 0., 1.));
  vec2 d = b - a; float l = length(d);
  d = l > 1e-5 ? d / l : vec2(1., 0.);
  vec2 n = vec2(-d.y, d.x);
  int prof = gl_VertexID / 2; bool end = (gl_VertexID & 1) == 1;
  float side = (prof < 2) ? -1. : 1.;
  float up = (prof == 1 || prof == 2) ? 1. : 0.;
  float w = up > .5 ? .13 : .235;
  vec2 xy = (end ? b + d * .16 : a - d * .16) + n * side * w;
  vec3 p = vec3(xy, aZ.x * .01 - (1. - up) * aZ.y * .01);
  vPos = p; vCol = uPal[int(aZ.z)];
  vHot = uGlow * exp(-(uHead - id) / 90.);
  gl_Position = uMvp * vec4(p, 1.);
}`;
const FS_BEAD = `#version 300 es
precision highp float;
in vec3 vPos; in vec3 vCol; in float vHot; out vec4 o;
uniform vec3 uEye; uniform vec3 uShade;
void main() {
  vec3 n = normalize(cross(dFdx(vPos), dFdy(vPos)));
  vec3 v = normalize(uEye - vPos);
  if (dot(n, v) < 0.) n = -n;
  float key = max(dot(n, normalize(vec3(-.45, -.65, .9))), 0.);
  vec3 c = mix(uShade, vCol, clamp(.16 + .95 * key, 0., 1.));
  c = mix(c, vec3(.09, .1, .13), clamp(vHot * 1.4, 0., 1.));
  o = vec4(c, 1.);
}`;
const VS_LINE = `#version 300 es
precision highp float;
layout(location=0) in vec4 aSeg; layout(location=1) in vec3 aZ;
uniform mat4 uMvp; out float vShow;
void main() {
  vec2 p = (gl_VertexID == 0 ? aSeg.xy : aSeg.zw) * .01;
  vShow = aZ.z < .5 ? 1. : 0.;
  gl_Position = vShow > .5 ? uMvp * vec4(p, aZ.x * .01, 1.) : vec4(2., 2., 2., 1.);
}`;
const FS_FLAT = `#version 300 es
precision mediump float; uniform vec4 uCol; out vec4 o; void main() { o = uCol; }`;
const VS_FLAT = `#version 300 es
precision highp float; layout(location=0) in vec3 aPos; uniform mat4 uMvp; uniform vec3 uMove;
void main() { gl_Position = uMvp * vec4(aPos + uMove, 1.); }`;

function mat4mul(a, b) {
  const o = new Float32Array(16);
  for (let c = 0; c < 4; c++) for (let r = 0; r < 4; r++) {
    let s = 0;
    for (let k = 0; k < 4; k++) s += a[k * 4 + r] * b[c * 4 + k];
    o[c * 4 + r] = s;
  }
  return o;
}

// ---------------------------------------------------------------------
//  Weergave: draaien met één vinger, zoomen/schuiven met twee
// ---------------------------------------------------------------------
class ModelView {
  constructor(canvas) {
    this.canvas = canvas;
    this.model = null;
    this.live = false;        // volgt de printer
    this.layer = null;        // gekozen laag, null = volg printer / alles
    this.filePos = 0;
    this.shownPos = null;
    this.nozzle = null;
    this.showInside = false;
    this.ghost = true;
    this.yaw = -0.62; this.pitch = 0.52; this.zoom = 1; this.pan = [0, 0];
    this.dirty = true;
    this.onChange = null;
    this.gl = canvas.getContext("webgl2", { antialias: true, alpha: true, premultipliedAlpha: true });
    if (!this.gl) throw new Error("Deze browser kan geen 3D tonen");
    canvas.addEventListener("webglcontextlost", (e) => { e.preventDefault(); this.lost = true; });
    canvas.addEventListener("webglcontextrestored", () => { this.lost = false; this.init(); if (this.model) this.upload(); this.touch(); });
    this.init();
    this.bindInput();
    new ResizeObserver(() => this.touch()).observe(canvas);
    this.loop = this.loop.bind(this);
    requestAnimationFrame(this.loop);
  }

  init() {
    const gl = this.gl;
    const prog = (vs, fs) => {
      const p = gl.createProgram();
      for (const [t, s] of [[gl.VERTEX_SHADER, vs], [gl.FRAGMENT_SHADER, fs]]) {
        const sh = gl.createShader(t);
        gl.shaderSource(sh, s); gl.compileShader(sh);
        if (!gl.getShaderParameter(sh, gl.COMPILE_STATUS) && !gl.isContextLost()) throw new Error(gl.getShaderInfoLog(sh));
        gl.attachShader(p, sh);
      }
      gl.linkProgram(p);
      const u = {};
      for (let i = 0; i < (gl.getProgramParameter(p, gl.ACTIVE_UNIFORMS) || 0); i++) {
        const n = gl.getActiveUniform(p, i).name;
        u[n] = gl.getUniformLocation(p, n);
      }
      return { p, u };
    };
    this.bead = prog(VS_BEAD, FS_BEAD);
    this.line = prog(VS_LINE, FS_FLAT);
    this.flat = prog(VS_FLAT, FS_FLAT);

    const grid = [];
    for (let i = 0; i <= BED; i += 20) grid.push(i, 0, 0, i, BED, 0, 0, i, 0, BED, i, 0);
    this.gridN = grid.length / 3;
    this.gridBuf = this.buffer(new Float32Array(grid));
    this.plateBuf = this.buffer(new Float32Array([0, 0, -0.15, BED, 0, -0.15, 0, BED, -0.15, BED, BED, -0.15]));
    const cone = [];
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2, b = ((i + 1) / 12) * Math.PI * 2, r = 4;
      cone.push(0, 0, 0, Math.cos(a) * r, Math.sin(a) * r, 8, Math.cos(b) * r, Math.sin(b) * r, 8);
      cone.push(0, 0, 8, Math.cos(a) * r, Math.sin(a) * r, 8, Math.cos(b) * r, Math.sin(b) * r, 8);
    }
    this.coneN = cone.length / 3;
    this.coneBuf = this.buffer(new Float32Array(cone));
  }

  buffer(data) {
    const gl = this.gl, b = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, b);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    return b;
  }

  setModel(model) {
    this.model = model;
    this.layer = null;
    this.shownPos = null;
    if (model) this.upload();
    this.reset();
  }

  upload() {
    for (const b of this.bufs || []) this.gl.deleteBuffer(b);
    this.bufs = this.model.data.map((d) => this.buffer(d));
  }

  reset() {
    this.yaw = -0.62; this.pitch = 0.52; this.zoom = 1; this.pan = [0, 0];
    this.touch();
  }

  touch() { this.dirty = true; }

  setLive(filePos, nozzle) {
    this.live = true;
    if (filePos !== this.filePos) { this.filePos = filePos; this.dirty = true; }
    this.nozzle = nozzle;
    if (this.shownPos == null || filePos < this.shownPos) this.shownPos = filePos;
  }

  // Welke laag is in beeld?
  head() {
    const m = this.model;
    const all = { poly: m.polyOff.length, frac: 0 };
    let h = this.live ? m.headAt(this.shownPos ?? this.filePos) : all;
    if (this.layer != null) {
      const end = m.layerPoly[this.layer + 1];
      h = { poly: end, frac: 0 };      // ook lagen die nog geprint moeten worden
    }
    return h;
  }

  get liveLayer() { return this.model && this.live ? this.model.layerOf(Math.min(this.model.headAt(this.filePos).poly, this.model.polyOff.length - 1)) : null; }

  bindInput() {
    const c = this.canvas, pts = new Map();
    let last = null, lastTap = 0, moved = 0;
    const info = () => {
      const p = [...pts.values()];
      const mx = p.reduce((s, q) => s + q[0], 0) / p.length, my = p.reduce((s, q) => s + q[1], 0) / p.length;
      return { mx, my, d: p.length > 1 ? Math.hypot(p[0][0] - p[1][0], p[0][1] - p[1][1]) : 0, n: p.length };
    };
    c.addEventListener("pointerdown", (e) => { c.setPointerCapture(e.pointerId); pts.set(e.pointerId, [e.clientX, e.clientY]); last = info(); moved = 0; });
    c.addEventListener("pointermove", (e) => {
      if (!pts.has(e.pointerId)) return;
      pts.set(e.pointerId, [e.clientX, e.clientY]);
      const now = info(), dx = now.mx - last.mx, dy = now.my - last.my;
      moved += Math.abs(dx) + Math.abs(dy);
      if (now.n === last.n) {
        if (now.n === 1) {
          this.yaw -= dx * 0.009;
          this.pitch = Math.max(0.03, Math.min(1.55, this.pitch + dy * 0.008));
        } else {
          this.zoom = Math.max(0.5, Math.min(14, this.zoom * (last.d ? now.d / last.d : 1)));
          this.pan[0] += dx / c.clientHeight; this.pan[1] += dy / c.clientHeight;
        }
      }
      last = now;
      this.touch();
    });
    const up = (e) => {
      pts.delete(e.pointerId);
      if (pts.size) { last = info(); return; }
      if (moved < 6 && e.type === "pointerup") {
        const t = performance.now();
        if (t - lastTap < 320) this.reset();
        lastTap = t;
      }
    };
    c.addEventListener("pointerup", up);
    c.addEventListener("pointercancel", up);
    c.addEventListener("wheel", (e) => {
      e.preventDefault();
      this.zoom = Math.max(0.5, Math.min(14, this.zoom * Math.exp(-e.deltaY * 0.0012)));
      this.touch();
    }, { passive: false });
  }

  loop(t) {
    requestAnimationFrame(this.loop);
    if (this.lost || !this.model || !this.canvas.clientWidth || document.hidden) { this.lastT = t; return; }
    const dt = Math.min(0.2, (t - (this.lastT || t)) / 1000);
    this.lastT = t;
    if (this.live && this.shownPos != null && this.shownPos < this.filePos) {
      // Vloeiend meelopen; na een grote sprong (app net geopend) snel bijwerken.
      const gap = this.filePos - this.shownPos;
      this.shownPos += Math.max(gap * Math.min(1, dt * (gap > 50000 ? 5 : 1.6)), Math.min(gap, 1));
      this.dirty = true;
    }
    if (!this.dirty) return;
    this.dirty = false;
    this.draw();
    if (this.onChange) this.onChange();
  }

  camera(w, h) {
    const b = this.model.head.bbox;
    const top = this.model.layerZ[this.model.layers - 1];
    const cx = (b[0] + b[2]) / 2, cy = (b[1] + b[3]) / 2, cz = top * 0.42;
    const r = Math.max(12, Math.hypot(b[2] - b[0], b[3] - b[1], top) / 2);
    const fov = 0.62, asp = w / h;
    const dist = this.fit([b[0] - cx, b[2] - cx], [b[1] - cy, b[3] - cy], [-cz, top - cz], 1 / Math.tan(fov / 2), asp) / this.zoom;
    const cp = Math.cos(this.pitch), sp = Math.sin(this.pitch), cw = Math.cos(this.yaw), sw = Math.sin(this.yaw);
    const back = [sw * cp, -cw * cp, sp];
    const right = [cw, sw, 0];
    const up = [back[1] * right[2] - back[2] * right[1], back[2] * right[0] - back[0] * right[2], back[0] * right[1] - back[1] * right[0]];
    const eye = [cx + back[0] * dist, cy + back[1] * dist, cz + back[2] * dist];
    const dot = (a) => -(a[0] * eye[0] + a[1] * eye[1] + a[2] * eye[2]);
    const view = new Float32Array([
      right[0], up[0], back[0], 0, right[1], up[1], back[1], 0, right[2], up[2], back[2], 0, dot(right), dot(up), dot(back), 1]);
    const near = Math.max(0.5, dist - r * 3 - 200), far = dist + r * 3 + 400, f = 1 / Math.tan(fov / 2);
    const proj = new Float32Array([
      f / asp, 0, 0, 0, 0, f, 0, 0,
      -this.pan[0] * 2 / asp, this.pan[1] * 2, (far + near) / (near - far), -1, 0, 0, (2 * far * near) / (near - far), 0]);
    return { mvp: mat4mul(proj, view), eye };
  }

  // Afstand waarbij het hele model net in beeld past, in de standaardstand.
  // Vast, zodat het model tijdens het draaien niet groter en kleiner wordt.
  fit(xs, ys, zs, f, asp) {
    const cp = Math.cos(0.52), sp = Math.sin(0.52), cw = Math.cos(-0.62), sw = Math.sin(-0.62);
    let d = 30;
    for (const x of xs) for (const y of ys) for (const z of zs) {
      const right = x * cw + y * sw, back = (x * sw - y * cw) * cp + z * sp, up = (-x * sw + y * cw) * sp + z * cp;
      d = Math.max(d, back + Math.abs(right) * f / asp * 1.1, back + Math.abs(up) * f * 1.16);
    }
    return d;
  }

  segAttribs(buf, from) {
    const gl = this.gl;
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.enableVertexAttribArray(0); gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(0, 4, gl.SHORT, false, 14, from * 14);
    gl.vertexAttribPointer(1, 3, gl.SHORT, false, 14, from * 14 + 8);
    gl.vertexAttribDivisor(0, 1); gl.vertexAttribDivisor(1, 1);
  }

  drawBeads(g, from, to) {
    const gl = this.gl, n = Math.ceil(to) - from;
    if (n <= 0) return;
    this.segAttribs(this.bufs[g], from);
    gl.uniform1f(this.bead.u.uBase, from);
    gl.uniform1f(this.bead.u.uHead, to);
    gl.drawArraysInstanced(gl.TRIANGLE_STRIP, 0, 8, n);
  }

  drawFlat(buf, n, mode, col, mvp, move = [0, 0, 0]) {
    const gl = this.gl;
    gl.useProgram(this.flat.p);
    gl.uniformMatrix4fv(this.flat.u.uMvp, false, mvp);
    gl.uniform4fv(this.flat.u.uCol, col);
    gl.uniform3fv(this.flat.u.uMove, move);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.disableVertexAttribArray(1);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.vertexAttribDivisor(0, 0);
    gl.drawArrays(mode, 0, n);
  }

  draw() {
    const gl = this.gl, c = this.canvas, m = this.model, T = Theme.now;
    const col = (k, a = 1) => [...T[k].map((x) => x / 255 * a), a];
    const dpr = Math.min(2, window.devicePixelRatio || 1);
    const w = Math.max(1, Math.round(c.clientWidth * dpr)), h = Math.max(1, Math.round(c.clientHeight * dpr));
    if (c.width !== w || c.height !== h) { c.width = w; c.height = h; }
    gl.viewport(0, 0, w, h);
    gl.clearColor(0, 0, 0, 0);
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    gl.enable(gl.DEPTH_TEST);
    gl.enable(gl.BLEND);
    gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
    const { mvp, eye } = this.camera(w, h);

    this.drawFlat(this.plateBuf, 4, gl.TRIANGLE_STRIP, col("plate", 0.75), mvp);
    this.drawFlat(this.gridBuf, this.gridN, gl.LINES, col("grid"), mvp);

    const hd = this.head(), cnt = m.counts(hd);
    const layer = m.layerOf(Math.max(0, hd.frac > 0 ? hd.poly : hd.poly - 1));
    gl.useProgram(this.bead.p);
    gl.uniformMatrix4fv(this.bead.u.uMvp, false, mvp);
    gl.uniform3fv(this.bead.u.uEye, eye);
    gl.uniform3fv(this.bead.u.uShade, col("shade").slice(0, 3));
    gl.uniform3fv(this.bead.u["uPal[0]"], ["outer", "inner", "skin", "fill", "aid", "aid", "aid"].flatMap((k) => col(k).slice(0, 3)));
    gl.uniform1f(this.bead.u.uGlow, this.live && this.layer == null && hd.poly < m.polyOff.length ? 1 : 0);
    this.drawBeads(0, 0, cnt[0]);
    this.drawBeads(1, this.showInside ? 0 : m.pre[1][m.layerPoly[Math.max(0, layer - 1)]], cnt[1]);

    // Wat nog moet komen: dun en doorschijnend.
    const left = m.pre[0][m.polyOff.length] - Math.ceil(cnt[0]);
    if (this.ghost && this.live && this.layer == null && left > 0) {
      gl.useProgram(this.line.p);
      gl.uniformMatrix4fv(this.line.u.uMvp, false, mvp);
      const a = Math.max(0.05, Math.min(0.22, 12 / m.layers));
      gl.uniform4fv(this.line.u.uCol, col("shade", a));
      gl.depthMask(false);
      this.segAttribs(this.bufs[0], Math.ceil(cnt[0]));
      gl.drawArraysInstanced(gl.LINES, 0, 2, left);
      gl.depthMask(true);
    }
    if (this.live && this.layer == null && this.nozzle && hd.poly < m.polyOff.length) {
      this.drawFlat(this.coneBuf, this.coneN, gl.TRIANGLES, [0, 0, 0, 1], mvp, this.nozzle);
    }
    this.shownLayer = layer;
  }
}

window.KeModel = KeModel;
window.ModelView = ModelView;
