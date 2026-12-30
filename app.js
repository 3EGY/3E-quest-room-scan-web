import {
  reconstruct, syntheticRoom, voxelDownsample,
  makeDXF, makeSVG, makeOBJ, makePLY
} from './core.js?v=0.3.1';

const $ = id => document.getElementById(id);
const planCanvas = $('plan');
const planCtx = planCanvas.getContext('2d');
const glCanvas = $('glCanvas');

let points = [];
const liveVoxels = new Map();
const LIVE_VOXEL_SIZE = 0.05;
let model = null;
let scanning = true;
let addWallMode = false;
let addWallFirstPoint = null;
let planTransform = null;

function log(message) {
  const el = $('log');
  const time = new Date().toLocaleTimeString('en-GB');
  el.textContent += `[${time}] ${message}\n`;
  el.scrollTop = el.scrollHeight;
  console.log(message);
}

function download(name, content, type = 'text/plain') {
  const blob = new Blob([content], { type });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

function materializeLivePoints() {
  const confirmed = [];
  const all = [];
  for (const cell of liveVoxels.values()) {
    const point = [cell[0] / cell[3], cell[1] / cell[3], cell[2] / cell[3]];
    all.push(point);
    if (cell[3] >= 2) confirmed.push(point);
  }
  return confirmed.length >= 300 ? confirmed : all;
}
function syncPointsFromLive() {
  if (liveVoxels.size) points = materializeLivePoints();
}

function processPoints() {
  syncPointsFromLive();
  if (points.length < 100) {
    log(`Not enough points to process: ${points.length}`);
    return;
  }
  const started = performance.now();
  const input = points.length > 45000 ? voxelDownsample(points, 0.065) : points;
  model = reconstruct(input, { voxelSize: 0.055 });
  log(`Processed ${points.length} points in ${Math.round(performance.now() - started)} ms: ` +
      `${model.walls.length} walls, ${model.openings.length} openings, height ${model.height.toFixed(2)} m`);
  if (model.regularization) {
    log(`Regularization: rawWalls=${model.regularization.rawWallCount}, ` +
        `selected=${model.regularization.selectedWallCount}, rejected=${model.regularization.rejectedWallCount}, ` +
        `dominantAngle=${model.regularization.dominantAngleDeg.toFixed(1)}deg`);
  }
  renderAll();
}

function renderAll() {
  renderStats();
  renderElements();
  drawPlan();
}

function renderStats() {
  if (!model) {
    $('stats').textContent = points.length ? `${points.length} نقطة جاهزة للمعالجة.` : 'لا توجد بيانات بعد.';
    return;
  }
  $('stats').innerHTML = [
    `النقاط الخام: <b>${points.length.toLocaleString('ar-EG')}</b>`,
    `بعد Voxel: <b>${model.stats.voxelPointCount.toLocaleString('ar-EG')}</b>`,
    `الحوائط: <b>${model.walls.filter(w => !w.deleted).length}</b>`,
    `الفتحات: <b>${model.openings.filter(o => !o.deleted).length}</b>`,
    `ارتفاع السقف: <b>${model.height.toFixed(2)} م</b>`,
    `مساحة الأرضية التقريبية: <b>${model.floorArea.toFixed(2)} م²</b>`
  ].join('<br>');
}

function elementLabel(el) {
  const names = { wall: 'حائط', door: 'باب', window: 'شباك', opening: 'فتحة' };
  const size = el.type === 'wall' ? el.length : el.width;
  return `${names[el.type] || el.type} — ${size.toFixed(2)} م — ثقة ${Math.round((el.confidence || 0.5) * 100)}٪`;
}

function renderElements() {
  const box = $('elements');
  box.innerHTML = '';
  if (!model) return;
  for (const el of [...model.walls, ...model.openings]) {
    const row = document.createElement('div');
    row.className = 'element' + (el.deleted ? ' deleted' : '');
    const text = document.createElement('span');
    text.textContent = elementLabel(el);
    const button = document.createElement('button');
    button.textContent = el.deleted ? 'استعادة' : 'حذف';
    button.onclick = () => { el.deleted = !el.deleted; renderAll(); };
    row.append(text, button);
    box.appendChild(row);
  }
}

function drawPlan() {
  const ctx = planCtx;
  const W = planCanvas.width, H = planCanvas.height;
  ctx.clearRect(0, 0, W, H);
  ctx.fillStyle = '#fbfdff';
  ctx.fillRect(0, 0, W, H);
  if (!points.length && !model) {
    ctx.fillStyle = '#64748b';
    ctx.font = '24px system-ui';
    ctx.textAlign = 'center';
    ctx.fillText('ابدأ المسح أو جرّب الغرفة الافتراضية', W / 2, H / 2);
    return;
  }
  const sample = voxelDownsample(points, 0.09);
  const coords = [
    ...sample.map(p => [p[0], p[2]]),
    ...(model?.walls.flatMap(w => [[w.x1, w.z1], [w.x2, w.z2]]) || [])
  ];
  if (!coords.length) return;
  let minX = Math.min(...coords.map(p => p[0])), maxX = Math.max(...coords.map(p => p[0]));
  let minZ = Math.min(...coords.map(p => p[1])), maxZ = Math.max(...coords.map(p => p[1]));
  const pad = 0.6;
  minX -= pad; maxX += pad; minZ -= pad; maxZ += pad;
  const scale = Math.min((W - 40) / (maxX - minX), (H - 40) / (maxZ - minZ));
  const X = x => 20 + (x - minX) * scale;
  const Y = z => 20 + (z - minZ) * scale;
  planTransform = { minX, minZ, scale };

  ctx.strokeStyle = '#e2e8f0';
  ctx.lineWidth = 1;
  for (let x = Math.ceil(minX * 2) / 2; x <= maxX; x += 0.5) {
    ctx.beginPath(); ctx.moveTo(X(x), Y(minZ)); ctx.lineTo(X(x), Y(maxZ)); ctx.stroke();
  }
  for (let z = Math.ceil(minZ * 2) / 2; z <= maxZ; z += 0.5) {
    ctx.beginPath(); ctx.moveTo(X(minX), Y(z)); ctx.lineTo(X(maxX), Y(z)); ctx.stroke();
  }
  ctx.fillStyle = '#94a3b8';
  for (const p of sample) ctx.fillRect(X(p[0]) - 1, Y(p[2]) - 1, 2, 2);
  if (!model) return;

  ctx.lineCap = 'round';
  for (const w of model.walls.filter(w => !w.deleted)) {
    ctx.strokeStyle = '#111827';
    ctx.lineWidth = 7;
    ctx.beginPath(); ctx.moveTo(X(w.x1), Y(w.z1)); ctx.lineTo(X(w.x2), Y(w.z2)); ctx.stroke();
    ctx.fillStyle = '#111827';
    ctx.font = '15px system-ui';
    ctx.textAlign = 'center';
    ctx.fillText(`${w.length.toFixed(2)} م`, X((w.x1 + w.x2) / 2), Y((w.z1 + w.z2) / 2) - 8);
  }
  const colours = { door: '#dc2626', window: '#0284c7', opening: '#d97706' };
  const names = { door: 'باب', window: 'شباك', opening: 'فتحة' };
  for (const o of model.openings.filter(o => !o.deleted)) {
    ctx.strokeStyle = colours[o.type] || '#d97706';
    ctx.lineWidth = 5;
    ctx.setLineDash([9, 6]);
    ctx.beginPath(); ctx.moveTo(X(o.x1), Y(o.z1)); ctx.lineTo(X(o.x2), Y(o.z2)); ctx.stroke();
    ctx.setLineDash([]);
    ctx.fillStyle = colours[o.type] || '#d97706';
    ctx.font = '14px system-ui';
    ctx.textAlign = 'center';
    ctx.fillText(`${names[o.type]} ${o.width.toFixed(2)} م`, X(o.centerX), Y(o.centerZ) + 20);
  }
  if (addWallFirstPoint) {
    ctx.fillStyle = '#dc2626';
    ctx.beginPath();
    ctx.arc(X(addWallFirstPoint[0]), Y(addWallFirstPoint[1]), 7, 0, Math.PI * 2);
    ctx.fill();
  }
}

planCanvas.addEventListener('click', event => {
  if (!addWallMode || !model || !planTransform) return;
  const rect = planCanvas.getBoundingClientRect();
  const px = (event.clientX - rect.left) * planCanvas.width / rect.width;
  const py = (event.clientY - rect.top) * planCanvas.height / rect.height;
  const x = planTransform.minX + (px - 20) / planTransform.scale;
  const z = planTransform.minZ + (py - 20) / planTransform.scale;
  if (!addWallFirstPoint) {
    addWallFirstPoint = [x, z];
    $('editHint').textContent = 'اختر نهاية الحائط';
    drawPlan();
    return;
  }
  const [x1, z1] = addWallFirstPoint;
  model.walls.push({
    id: `wall-manual-${Date.now()}`, type: 'wall',
    x1, z1, x2: x, z2: z,
    length: Math.hypot(x - x1, z - z1),
    confidence: 1, deleted: false, manual: true
  });
  addWallFirstPoint = null;
  addWallMode = false;
  $('editHint').textContent = '';
  renderAll();
});

$('demo').onclick = () => {
  liveVoxels.clear();
  points = syntheticRoom();
  log(`Loaded synthetic room: ${points.length} points`);
  processPoints();
};
$('process').onclick = processPoints;
$('clear').onclick = () => {
  points = []; liveVoxels.clear(); model = null; addWallFirstPoint = null;
  renderAll();
  log('Cleared scan data');
};
$('addWall').onclick = () => {
  if (!model) { log('Process a scan before adding a wall'); return; }
  addWallMode = true;
  addWallFirstPoint = null;
  $('editHint').textContent = 'اختر بداية الحائط';
};
$('maxDepth').oninput = e => { $('maxDepthValue').textContent = `${e.target.value} م`; };

document.querySelectorAll('[data-export]').forEach(button => {
  button.onclick = () => {
    syncPointsFromLive();
    const kind = button.dataset.export;
    if (kind === 'ply') {
      if (!points.length) return log('No points to export');
      return download('room-points.ply', makePLY(voxelDownsample(points, 0.04)));
    }
    if (kind === 'json') {
      return download('room-project.json', JSON.stringify({
        points: voxelDownsample(points, 0.04), model
      }, null, 2), 'application/json');
    }
    if (!model) return log('Process the scan before exporting a drawing');
    if (kind === 'dxf') download('room-plan.dxf', makeDXF(model));
    if (kind === 'svg') download('room-plan.svg', makeSVG(model, voxelDownsample(points, 0.09)), 'image/svg+xml');
    if (kind === 'obj') download('room-model.obj', makeOBJ(model));
  };
});

$('importJson').onchange = async event => {
  const file = event.target.files[0];
  if (!file) return;
  try {
    const data = JSON.parse(await file.text());
    liveVoxels.clear();
    points = Array.isArray(data.points) ? data.points : [];
    model = data.model || null;
    if (!model && points.length) processPoints(); else renderAll();
    log(`Imported ${points.length} points from ${file.name}`);
  } catch (error) {
    log(`Import failed: ${error.message}`);
  }
};

// ---------------- WebXR capture ----------------

const gl = glCanvas.getContext('webgl2', { alpha: true, antialias: false, xrCompatible: true }) ||
           glCanvas.getContext('webgl', { alpha: true, antialias: false, xrCompatible: true });
const isWebGL2 = !!window.WebGL2RenderingContext && gl instanceof WebGL2RenderingContext;

function compileShader(type, source) {
  const shader = gl.createShader(type);
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    throw new Error(gl.getShaderInfoLog(shader) || 'Shader compile failed');
  }
  return shader;
}
function makeProgram(vertexSource, fragmentSource) {
  const program = gl.createProgram();
  gl.attachShader(program, compileShader(gl.VERTEX_SHADER, vertexSource));
  gl.attachShader(program, compileShader(gl.FRAGMENT_SHADER, fragmentSource));
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    throw new Error(gl.getProgramInfoLog(program) || 'Program link failed');
  }
  return program;
}

let pointsProgram = null;
let pointsBuffer = null;
let depthPrograms = {};
let depthFramebuffer = null;
let depthColourTexture = null;
const DEPTH_GRID = 48;
let quadBuffer = null;

function initGL() {
  if (!gl) throw new Error('WebGL is not available');
  pointsProgram = makeProgram(`
    attribute vec3 position;
    uniform mat4 mvp;
    void main() {
      gl_Position = mvp * vec4(position, 1.0);
      gl_PointSize = 3.0;
    }`, `
    precision mediump float;
    void main() { gl_FragColor = vec4(0.05, 0.85, 0.95, 0.85); }`);
  pointsBuffer = gl.createBuffer();
  quadBuffer = gl.createBuffer();
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 3,-1, -1,3]), gl.STATIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);

  if (!isWebGL2) return;
  const vertex = `#version 300 es
    layout(location=0) in vec2 position;
    out vec2 vUv;
    void main() {
      vUv = position * 0.5 + 0.5;
      gl_Position = vec4(position, 0.0, 1.0);
    }`;
  const fragmentCommon = `
    precision highp float;
    in vec2 vUv;
    out vec4 outColour;
    uniform int formatMode; // 0 unsigned-short, 1 luminance-alpha, 2 float32
    uniform float rawToMeters;
    uniform float depthNear;
    vec4 packDepth(float z, float raw) {
      if (!(z > 0.05) || z > 12.0) return vec4(0.0);
      float v = clamp(z / 12.0, 0.0, 1.0) * 65535.0;
      float r = floor(v / 256.0);
      float g = v - r * 256.0;
      return vec4(r / 255.0, g / 255.0, clamp(raw, 0.0, 1.0), 1.0);
    }
    float convertDepth(vec4 texel) {
      if (formatMode == 0) {
        float d = texel.r;
        if (d <= 0.001 || d >= 0.9995) return 0.0;
        // Quest currently reports rawToMeters=1 with reverse-Z depth-buffer
        // values. Standard unsigned-short depth uses a small scale instead.
        if (rawToMeters < 0.01) return d * 65535.0 * rawToMeters;
        return depthNear / max(0.0001, 1.0 - d);
      }
      if (formatMode == 1) {
        float raw = texel.r * 255.0 + texel.g * 255.0 * 256.0;
        return raw * rawToMeters;
      }
      return texel.r * rawToMeters;
    }`;
  const depthMain = samplerDecl => `#version 300 es
    ${fragmentCommon}
    ${samplerDecl}
    uniform ivec2 depthSize;
    uniform int gridSize;
    uniform int imageIndex;
    void main() {
      // texelFetch avoids filtering an external depth texture. Row 0 of the
      // Quest depth texture is the bottom of the view, matching FragCoord.
      ivec2 outCoord = ivec2(gl_FragCoord.xy);
      ivec2 texelCoord = ivec2((vec2(outCoord) + 0.5) / float(gridSize) * vec2(depthSize));
      texelCoord = clamp(texelCoord, ivec2(0), depthSize - ivec2(1));
      vec4 texel = FETCH_TEXEL;
      outColour = packDepth(convertDepth(texel), texel.r);
    }`;
  depthPrograms.array = makeProgram(vertex,
    depthMain('uniform highp sampler2DArray depthTexture;')
      .replace('FETCH_TEXEL', 'texelFetch(depthTexture, ivec3(texelCoord, imageIndex), 0)'));
  depthPrograms.plane = makeProgram(vertex,
    depthMain('uniform highp sampler2D depthTexture;')
      .replace('FETCH_TEXEL', 'texelFetch(depthTexture, texelCoord, 0)'));

  depthColourTexture = gl.createTexture();
  gl.bindTexture(gl.TEXTURE_2D, depthColourTexture);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA8, DEPTH_GRID, DEPTH_GRID, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
  depthFramebuffer = gl.createFramebuffer();
  gl.bindFramebuffer(gl.FRAMEBUFFER, depthFramebuffer);
  gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, depthColourTexture, 0);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
}

function matMultiply(a, b) {
  const out = new Float32Array(16);
  for (let c = 0; c < 4; c++) {
    for (let r = 0; r < 4; r++) {
      let sum = 0;
      for (let k = 0; k < 4; k++) sum += a[k * 4 + r] * b[c * 4 + k];
      out[c * 4 + r] = sum;
    }
  }
  return out;
}
function matInvert(m) {
  const a = m;
  const b00=a[0]*a[5]-a[1]*a[4], b01=a[0]*a[6]-a[2]*a[4], b02=a[0]*a[7]-a[3]*a[4];
  const b03=a[1]*a[6]-a[2]*a[5], b04=a[1]*a[7]-a[3]*a[5], b05=a[2]*a[7]-a[3]*a[6];
  const b06=a[8]*a[13]-a[9]*a[12], b07=a[8]*a[14]-a[10]*a[12], b08=a[8]*a[15]-a[11]*a[12];
  const b09=a[9]*a[14]-a[10]*a[13], b10=a[9]*a[15]-a[11]*a[13], b11=a[10]*a[15]-a[11]*a[14];
  let det=b00*b11-b01*b10+b02*b09+b03*b08-b04*b07+b05*b06;
  if (!det) return null;
  det=1/det;
  const out=new Float32Array(16);
  out[0]=(a[5]*b11-a[6]*b10+a[7]*b09)*det;
  out[1]=(a[2]*b10-a[1]*b11-a[3]*b09)*det;
  out[2]=(a[13]*b05-a[14]*b04+a[15]*b03)*det;
  out[3]=(a[10]*b04-a[9]*b05-a[11]*b03)*det;
  out[4]=(a[6]*b08-a[4]*b11-a[7]*b07)*det;
  out[5]=(a[0]*b11-a[2]*b08+a[3]*b07)*det;
  out[6]=(a[14]*b02-a[12]*b05-a[15]*b01)*det;
  out[7]=(a[8]*b05-a[10]*b02+a[11]*b01)*det;
  out[8]=(a[4]*b10-a[5]*b08+a[7]*b06)*det;
  out[9]=(a[1]*b08-a[0]*b10-a[3]*b06)*det;
  out[10]=(a[12]*b04-a[13]*b02+a[15]*b00)*det;
  out[11]=(a[9]*b02-a[8]*b04-a[11]*b00)*det;
  out[12]=(a[5]*b07-a[4]*b09-a[6]*b06)*det;
  out[13]=(a[0]*b09-a[1]*b07+a[2]*b06)*det;
  out[14]=(a[13]*b01-a[12]*b03-a[14]*b00)*det;
  out[15]=(a[8]*b03-a[9]*b01+a[10]*b00)*det;
  return out;
}
function transformPoint(m, p) {
  const x=p[0], y=p[1], z=p[2];
  const w=m[3]*x+m[7]*y+m[11]*z+m[15] || 1;
  return [
    (m[0]*x+m[4]*y+m[8]*z+m[12])/w,
    (m[1]*x+m[5]*y+m[9]*z+m[13])/w,
    (m[2]*x+m[6]*y+m[10]*z+m[14])/w
  ];
}

let xrSession = null;
let xrRefSpace = null;
let xrBinding = null;
let hitSources = [];
let lastDepthCapture = 0;
let lastHitCapture = 0;
let lastPointUpload = 0;
let depthDiagnosticLogged = false;

function addPoint(p, weight = 1) {
  if (!p.every(Number.isFinite) || liveVoxels.size > 70000) return;
  const key = `${Math.floor(p[0] / LIVE_VOXEL_SIZE)},${Math.floor(p[1] / LIVE_VOXEL_SIZE)},${Math.floor(p[2] / LIVE_VOXEL_SIZE)}`;
  const cell = liveVoxels.get(key);
  if (cell) {
    cell[0] += p[0] * weight; cell[1] += p[1] * weight; cell[2] += p[2] * weight; cell[3] += weight;
  } else {
    liveVoxels.set(key, [p[0] * weight, p[1] * weight, p[2] * weight, weight]);
  }
}

function unprojectDepth(view, u, vTop, depthMeters) {
  const invProj = matInvert(view.projectionMatrix);
  if (!invProj) return null;
  const ndcX = u * 2 - 1;
  const ndcY = 1 - vTop * 2;
  let p = transformPoint(invProj, [ndcX, ndcY, -1]);
  if (Math.abs(p[2]) < EPS) return null;
  const scale = -depthMeters / p[2];
  p = [p[0] * scale, p[1] * scale, p[2] * scale];
  return transformPoint(view.transform.matrix, p);
}
const EPS = 1e-9;

function captureCpuDepth(frame, view) {
  const info = frame.getDepthInformation?.(view);
  if (!info?.getDepthInMeters) return 0;
  const maxDepth = Number($('maxDepth').value);
  let added = 0;
  const grid = 44;
  for (let iy = 0; iy < grid; iy++) {
    for (let ix = 0; ix < grid; ix++) {
      const u = (ix + 0.5) / grid;
      const v = (iy + 0.5) / grid;
      const d = info.getDepthInMeters(u, v);
      if (d > 0.3 && d < maxDepth) {
        const p = unprojectDepth(view, u, v, d);
        if (p) { addPoint(p); added++; }
      }
    }
  }
  return added;
}

let depthCaptureCount = 0;
function captureGpuDepth(view) {
  if (!isWebGL2 || !xrBinding?.getDepthInformation) return 0;
  const info = xrBinding.getDepthInformation(view);
  if (!info?.texture) return 0;
  if (!depthDiagnosticLogged) {
    depthDiagnosticLogged = true;
    const uv = info.normDepthBufferFromNormView?.matrix;
    log(`Depth info: textureType=${info.textureType || 'unknown'}, imageIndex=${info.imageIndex}, ` +
        `${info.width}x${info.height}, rawToMeters=${info.rawValueToMeters}, depthNear=${info.depthNear}, ` +
        `format=${xrSession.depthDataFormat}, usage=${xrSession.depthUsage}`);
    if (uv) log(`Depth uvTransform: ${[...uv].map(v => Number(v).toFixed(3)).join(', ')}`);
  }
  const isArray = info.textureType === 'texture-array' || info.imageIndex !== undefined;
  const program = isArray ? depthPrograms.array : depthPrograms.plane;
  if (!program) return 0;

  gl.bindFramebuffer(gl.FRAMEBUFFER, depthFramebuffer);
  gl.viewport(0, 0, DEPTH_GRID, DEPTH_GRID);
  gl.disable(gl.DEPTH_TEST);
  gl.disable(gl.BLEND);
  gl.useProgram(program);
  gl.activeTexture(gl.TEXTURE0);
  gl.bindTexture(isArray ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D, info.texture);
  gl.uniform1i(gl.getUniformLocation(program, 'depthTexture'), 0);
  gl.uniform1i(gl.getUniformLocation(program, 'imageIndex'), info.imageIndex || 0);
  gl.uniform2i(gl.getUniformLocation(program, 'depthSize'), info.width || 320, info.height || 320);
  gl.uniform1i(gl.getUniformLocation(program, 'gridSize'), DEPTH_GRID);
  const formatMode = xrSession.depthDataFormat === 'luminance-alpha' ? 1 :
                     xrSession.depthDataFormat === 'float32' ? 2 : 0;
  gl.uniform1i(gl.getUniformLocation(program, 'formatMode'), formatMode);
  gl.uniform1f(gl.getUniformLocation(program, 'rawToMeters'), info.rawValueToMeters ?? 1);
  gl.uniform1f(gl.getUniformLocation(program, 'depthNear'), info.depthNear || xrSession.renderState.depthNear || 0.1);
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuffer);
  gl.enableVertexAttribArray(0);
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 0, 0);
  gl.drawArrays(gl.TRIANGLES, 0, 3);
  const pixels = new Uint8Array(DEPTH_GRID * DEPTH_GRID * 4);
  gl.readPixels(0, 0, DEPTH_GRID, DEPTH_GRID, gl.RGBA, gl.UNSIGNED_BYTE, pixels);

  // Restore every piece of GL state touched above before XR rendering.
  gl.disableVertexAttribArray(0);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  gl.bindTexture(isArray ? gl.TEXTURE_2D_ARRAY : gl.TEXTURE_2D, null);
  gl.bindFramebuffer(gl.FRAMEBUFFER, null);
  gl.enable(gl.DEPTH_TEST);

  const depths = new Float32Array(DEPTH_GRID * DEPTH_GRID);
  const rawValues = [];
  for (let i = 0; i < depths.length; i++) {
    const o = i * 4;
    depths[i] = pixels[o + 3] ? ((pixels[o] << 8) | pixels[o + 1]) / 65535 * 12 : 0;
    if (pixels[o + 3]) rawValues.push(pixels[o + 2] / 255);
  }
  depthCaptureCount++;
  if (depthCaptureCount === 1 || depthCaptureCount === 10) {
    const sorted = [...depths].filter(d => d > 0).sort((a, b) => a - b);
    const rawSorted = rawValues.sort((a, b) => a - b);
    const pick = (arr, q) => arr.length ? arr[Math.floor(q * (arr.length - 1))].toFixed(3) : 'none';
    log(`Depth capture ${depthCaptureCount}: valid=${sorted.length}/${depths.length}, ` +
        `z p10/p50/p90=${pick(sorted, .1)}/${pick(sorted, .5)}/${pick(sorted, .9)} m, ` +
        `raw p10/p50/p90=${pick(rawSorted, .1)}/${pick(rawSorted, .5)}/${pick(rawSorted, .9)}`);
  }
  const maxDepth = Number($('maxDepth').value);
  let added = 0;
  for (let y = 0; y < DEPTH_GRID; y++) {
    for (let x = 0; x < DEPTH_GRID; x++) {
      const d = depths[y * DEPTH_GRID + x];
      if (!(d > 0.35 && d < maxDepth)) continue;
      const neighbours = [
        depths[y * DEPTH_GRID + Math.max(0, x - 1)],
        depths[y * DEPTH_GRID + Math.min(DEPTH_GRID - 1, x + 1)],
        depths[Math.max(0, y - 1) * DEPTH_GRID + x],
        depths[Math.min(DEPTH_GRID - 1, y + 1) * DEPTH_GRID + x]
      ].filter(v => v > 0);
      if (neighbours.length < 2 || neighbours.some(v => Math.abs(v - d) > 0.32)) continue;
      const u = (x + 0.5) / DEPTH_GRID;
      const vTop = 1 - (y + 0.5) / DEPTH_GRID;
      const p = unprojectDepth(view, u, vTop, d);
      if (p) { addPoint(p); added++; }
    }
  }
  return added;
}

async function refreshHitSources() {
  if (!xrSession?.requestHitTestSource) return;
  for (const source of hitSources) source.cancel?.();
  hitSources = [];
  try {
    const viewerSpace = await xrSession.requestReferenceSpace('viewer');
    hitSources.push(await xrSession.requestHitTestSource({ space: viewerSpace }));
  } catch (error) {
    log(`Viewer hit-test unavailable: ${error.message}`);
  }
  for (const input of xrSession.inputSources) {
    try {
      hitSources.push(await xrSession.requestHitTestSource({ space: input.targetRaySpace }));
    } catch (error) {
      log(`Controller hit-test unavailable: ${error.message}`);
    }
  }
  log(`Hit-test sources ready: ${hitSources.length}`);
}

function captureHitTests(frame) {
  let added = 0;
  for (const source of hitSources) {
    const results = frame.getHitTestResults(source);
    if (!results.length) continue;
    const pose = results[0].getPose(xrRefSpace);
    if (pose) {
      const p = pose.transform.position;
      addPoint([p.x, p.y, p.z], 3);
      added++;
    }
  }
  return added;
}

function uploadPointCloud(time) {
  if (time - lastPointUpload < 1000) return;
  lastPointUpload = time;
  // Only confirmed voxels are displayed. Stride sampling keeps the whole
  // room visible instead of showing only the oldest points.
  const confirmed = [];
  for (const cell of liveVoxels.values()) {
    if (cell[3] >= 2) confirmed.push([cell[0] / cell[3], cell[1] / cell[3], cell[2] / cell[3]]);
  }
  const maxDisplay = 14000;
  const stride = Math.max(1, Math.ceil(confirmed.length / maxDisplay));
  const sample = confirmed.filter((_, i) => i % stride === 0);
  const data = new Float32Array(sample.length * 3);
  sample.forEach((p, i) => data.set(p, i * 3));
  gl.bindBuffer(gl.ARRAY_BUFFER, pointsBuffer);
  gl.bufferData(gl.ARRAY_BUFFER, data, gl.DYNAMIC_DRAW);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
  pointsBuffer.count = sample.length;
}

let lastCapturePose = null;
function shouldCaptureDepth(pose, time) {
  if (time - lastDepthCapture < 300) return false;
  const pos = pose.transform.position;
  const ori = pose.transform.orientation;
  if (!lastCapturePose || time - lastDepthCapture > 1200) {
    lastCapturePose = { x: pos.x, y: pos.y, z: pos.z, qx: ori.x, qy: ori.y, qz: ori.z, qw: ori.w };
    return true;
  }
  const moved = Math.hypot(pos.x - lastCapturePose.x, pos.y - lastCapturePose.y, pos.z - lastCapturePose.z);
  const dot = Math.abs(ori.x * lastCapturePose.qx + ori.y * lastCapturePose.qy +
                       ori.z * lastCapturePose.qz + ori.w * lastCapturePose.qw);
  if (moved > 0.035 || dot < 0.9993) {
    lastCapturePose = { x: pos.x, y: pos.y, z: pos.z, qx: ori.x, qy: ori.y, qz: ori.z, qw: ori.w };
    return true;
  }
  return false;
}

function onXRFrame(time, frame) {
  const session = frame.session;
  session.requestAnimationFrame(onXRFrame);
  const pose = frame.getViewerPose(xrRefSpace);
  if (!pose) return;

  if (scanning && shouldCaptureDepth(pose, time)) {
    lastDepthCapture = time;
    try {
      const view = pose.views[0];
      const added = session.depthUsage === 'cpu-optimized'
        ? captureCpuDepth(frame, view)
        : captureGpuDepth(view);
    } catch (error) {
      log(`Depth capture error: ${error.message}`);
      scanning = false;
    }
  }
  if (scanning && time - lastHitCapture > 100) {
    lastHitCapture = time;
    try { captureHitTests(frame); } catch (error) { log(`Hit-test error: ${error.message}`); }
  }

  uploadPointCloud(time);
  const baseLayer = session.renderState.baseLayer;
  gl.bindFramebuffer(gl.FRAMEBUFFER, baseLayer.framebuffer);
  gl.enable(gl.DEPTH_TEST);
  gl.clearColor(0, 0, 0, 0);
  gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
  gl.useProgram(pointsProgram);
  const positionLocation = gl.getAttribLocation(pointsProgram, 'position');
  gl.bindBuffer(gl.ARRAY_BUFFER, pointsBuffer);
  gl.enableVertexAttribArray(positionLocation);
  gl.vertexAttribPointer(positionLocation, 3, gl.FLOAT, false, 0, 0);
  for (const view of pose.views) {
    const viewport = baseLayer.getViewport(view);
    gl.viewport(viewport.x, viewport.y, viewport.width, viewport.height);
    const viewInverse = matInvert(view.transform.matrix);
    if (!viewInverse) continue;
    const mvp = matMultiply(view.projectionMatrix, viewInverse);
    gl.uniformMatrix4fv(gl.getUniformLocation(pointsProgram, 'mvp'), false, mvp);
    if (pointsBuffer.count) gl.drawArrays(gl.POINTS, 0, pointsBuffer.count);
  }
  gl.disableVertexAttribArray(positionLocation);
  gl.bindBuffer(gl.ARRAY_BUFFER, null);
}

async function startXR() {
  try {
    if (!window.isSecureContext) throw new Error('WebXR requires HTTPS or localhost');
    if (!navigator.xr) throw new Error('navigator.xr is not available in this browser');
    initGL();
    if (gl.makeXRCompatible) await gl.makeXRCompatible();
    const supported = await navigator.xr.isSessionSupported('immersive-ar');
    if (!supported) throw new Error('immersive-ar is not supported on this device/browser');

    xrSession = await navigator.xr.requestSession('immersive-ar', {
      optionalFeatures: ['local-floor', 'hit-test', 'depth-sensing'],
      depthSensing: {
        usagePreference: ['gpu-optimized', 'cpu-optimized'],
        dataFormatPreference: ['unsigned-short', 'luminance-alpha', 'float32'],
        matchDepthView: true
      }
    });
    scanning = true;
    depthDiagnosticLogged = false;
    depthCaptureCount = 0;
    lastCapturePose = null;
    lastDepthCapture = 0;
    if (!liveVoxels.size && points.length) {
      for (const point of points) addPoint(point, 2);
    }
    log(`XR session started. Features: ${(xrSession.enabledFeatures || []).join(', ') || 'unknown'}`);
    log(`Depth usage=${xrSession.depthUsage || 'none'}, format=${xrSession.depthDataFormat || 'none'}`);

    try { xrRefSpace = await xrSession.requestReferenceSpace('local-floor'); }
    catch { xrRefSpace = await xrSession.requestReferenceSpace('local'); }

    xrBinding = window.XRWebGLBinding ? new XRWebGLBinding(xrSession, gl) : null;
    const baseLayer = new XRWebGLLayer(xrSession, gl, { alpha: true, antialias: false });
    await xrSession.updateRenderState({ baseLayer, depthNear: 0.1 });

    await refreshHitSources();
    xrSession.addEventListener('inputsourceschange', refreshHitSources);
    xrSession.addEventListener('select', () => {
      scanning = !scanning;
      log(scanning ? 'Scanning resumed' : `Scanning paused at ${liveVoxels.size} voxels`);
    });
    xrSession.addEventListener('squeeze', () => {
      log('Grip pressed: ending XR session');
      xrSession?.end();
    });
    xrSession.addEventListener('end', () => {
      const endedSession = xrSession;
      xrSession = null;
      xrBinding = null;
      for (const source of hitSources) source.cancel?.();
      hitSources = [];
      syncPointsFromLive();
      log(`XR session ended: ${liveVoxels.size} voxels, ${points.length} confirmed points`);
      $('support').textContent = 'انتهى المسح. جارٍ تجهيز المسقط…';
      // Let the browser restore the 2D page before reconstruction starts.
      setTimeout(() => {
        try {
          processPoints();
          $('support').textContent = 'اكتملت المعالجة. راجع المسقط والسجل ثم صدّر النتيجة.';
        } catch (error) {
          log(`Processing failed: ${error.stack || error.message}`);
          $('support').textContent = 'حدث خطأ أثناء المعالجة؛ النقاط محفوظة ويمكن تصدير JSON.';
        }
      }, 80);
    });
    xrSession.requestAnimationFrame(onXRFrame);
  } catch (error) {
    log(`Could not start XR: ${error.name || ''} ${error.message}`);
    alert(`تعذر بدء المسح: ${error.message}`);
  }
}

glCanvas.addEventListener('webglcontextlost', event => {
  event.preventDefault();
  log('WebGL context lost');
  $('support').textContent = 'فُقد سياق WebGL. أغلق الصفحة وافتحها من جديد، ثم جرّب إصدار 0.3.1.';
});
$('startXr').onclick = startXR;

(async () => {
  const support = $('support');
  if (!window.isSecureContext) {
    support.textContent = 'تنبيه: الصفحة ليست HTTPS؛ WebXR لن يعمل إلا عبر HTTPS أو localhost. التجربة الافتراضية تعمل الآن.';
  } else if (!navigator.xr) {
    support.textContent = 'هذا المتصفح لا يعرض WebXR. افتح الصفحة من متصفح Quest، أو استخدم الغرفة الافتراضية هنا.';
  } else {
    try {
      const supported = await navigator.xr.isSessionSupported('immersive-ar');
      support.textContent = supported
        ? 'WebXR immersive-ar متاح على هذا الجهاز. يمكنك بدء المسح.'
        : 'WebXR موجود لكن immersive-ar غير متاح على هذا الجهاز/المتصفح.';
      $('startXr').disabled = !supported;
    } catch (error) {
      support.textContent = `تعذر فحص WebXR: ${error.message}`;
    }
  }
  drawPlan();
  log(`Ready v0.3.1. WebGL2=${isWebGL2}, secureContext=${window.isSecureContext}`);
})();
