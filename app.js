/* ─────────────────────────────────────────────────────────────
   얼굴나이 랩 · 한국 시술 견적 대시보드 · app.js
   사진은 이 파일 안에서만 처리됩니다 (서버 전송 없음).
   - 얼굴 인식: MediaPipe Face Landmarker (공개 CDN, 사진 데이터는 전송하지 않음)
   - 실패 시: 피부색 영역 기반 간이 측정으로 자동 대체
   - 보정: 얼굴 타원 안쪽 피부에만 적용. 눈·눈썹·입술·콧구멍은 마스크로 제외.
   ───────────────────────────────────────────────────────────── */
(() => {
'use strict';

const CDN_VISION = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/vision_bundle.mjs';
const CDN_WASM   = 'https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14/wasm';
const MODEL_URL  = 'https://storage.googleapis.com/mediapipe-models/face_landmarker/face_landmarker/float16/1/face_landmarker.task';

/* 분석(측정)은 얼굴 폭 300px 기준으로 고정 — 캘리브레이션 유지 */
const ANALYSIS_FACE_W = 300;
const ANALYSIS_MAX    = 900;
/* 렌더(보정·미리보기)는 훨씬 높은 해상도로 — 확대해도 뭉개지지 않게 */
const RENDER_FACE_W   = 640;
const RENDER_MAX      = 1400;
const RENDER_MAX_UP   = 1.7;

const CAL = {
  wrForehead: [3.2, 22],
  wrGlabella: [4.0, 20],
  dark:       [0.95, 0.72],
  crow:       [6.0, 24],
  fold:       [5.2, 20],
  tex:        [6.8, 18.5],
  jawSharp:   [3.0, 14],
  jowl:       [0.90, 1.05]
};

const WEIGHT = { forehead: .26, eye: .30, cheek: .24, jaw: .20 };

const REGION_INFO = {
  forehead: { name: '이마·미간', sub: '표정 주름' },
  eye:      { name: '눈가',      sub: '그늘·잔주름' },
  cheek:    { name: '팔자·볼',   sub: '그늘·탄력' },
  jaw:      { name: '턱선',      sub: '윤곽·처짐' }
};

/* 대시보드 시술 목록 — 한국 평균 시장가(만 원) 기준 참고용 */
const TREATMENTS = [
  { key: 'eye',     icon: '👁️', name: '눈밑 지방재배치·개선',       price: 50, delta: 2 },
  { key: 'botox',   icon: '💉', name: '이마·미간 주름 보톡스',      price: 8,  delta: 2 },
  { key: 'lifting', icon: '✨', name: '턱선·팔자 슈링크 리프팅',    price: 15, delta: 2 },
  { key: 'tone',    icon: '🌟', name: '기미·잡티 피코토닝(3회)',    price: 30, delta: 1 }
];

const DEBUG = /[?&]debug=1/.test(location.search);
const els = {};
const S = {
  src: null, face: null, rois: null, masks: null, metrics: null, scores: null,
  baseAge: 0, toggles: { eye: false, botox: false, lifting: false, tone: false },
  actualAge: null, mode: 'mesh', afterCache: null, afterKey: '',
  clip: 0, busy: false, sample: false, lm: null
};

/* ── 유틸 ── */
const clamp = (v, a, b) => (v < a ? a : v > b ? b : v);
const lerp = (a, b, t) => a + (b - a) * t;
const smooth = (a, b, t) => { const x = clamp((t - a) / (b - a || 1e-6), 0, 1); return x * x * (3 - 2 * x); };
function norm(v, range, invert) {
  const [a, b] = range;
  const t = clamp((v - a) / (b - a), 0, 1);
  return invert ? 1 - t : t;
}
function mkCanvas(w, h, read) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w));
  c.height = Math.max(1, Math.round(h));
  if (read) c.getContext('2d', { willReadFrequently: true });
  return c;
}
function withTimeout(promise, ms) {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(v => { clearTimeout(t); resolve(v); }, e => { clearTimeout(t); reject(e); });
  });
}
function roundRect(ctx, x, y, w, h, r) {
  const rr = Math.min(r, w / 2, h / 2);
  ctx.beginPath(); ctx.moveTo(x + rr, y);
  ctx.arcTo(x + w, y, x + w, y + h, rr);
  ctx.arcTo(x + w, y + h, x, y + h, rr);
  ctx.arcTo(x, y + h, x, y, rr);
  ctx.arcTo(x, y, x + w, y, rr);
  ctx.closePath();
}
function polyPath(ctx, pts) {
  ctx.beginPath();
  pts.forEach((p, i) => (i ? ctx.lineTo(p.x, p.y) : ctx.moveTo(p.x, p.y)));
  ctx.closePath();
}
function centroid(pts) {
  let x = 0, y = 0;
  pts.forEach(p => { x += p.x; y += p.y; });
  return { x: x / pts.length, y: y / pts.length };
}
const tick = (ms) => new Promise(r => setTimeout(r, ms));

/* ── 1. 이미지 ── */
async function loadImageFromBlob(blob) {
  if (window.createImageBitmap) {
    try { return await createImageBitmap(blob, { imageOrientation: 'from-image' }); } catch (e) {}
    try { return await createImageBitmap(blob); } catch (e) {}
  }
  return await new Promise((resolve, reject) => {
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.onload = () => { URL.revokeObjectURL(url); resolve(img); };
    img.onerror = () => { URL.revokeObjectURL(url); reject(new Error('decode')); };
    img.src = url;
  });
}
function drawToSource(img, maxDim) {
  const iw = img.width || img.naturalWidth;
  const ih = img.height || img.naturalHeight;
  const scale = Math.min(1, maxDim / Math.max(iw, ih));
  const W = Math.round(iw * scale), H = Math.round(ih * scale);
  const c = mkCanvas(W, H, true);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(img, 0, 0, W, H);
  return c;
}
function resizeCanvas(srcCanvas, W, H) {
  const c = mkCanvas(W, H, true);
  const ctx = c.getContext('2d');
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(srcCanvas, 0, 0, W, H);
  return c;
}

/* ── 2. 얼굴 찾기 ── */
let landmarkerPromise = null;
async function getLandmarker() {
  if (landmarkerPromise) return landmarkerPromise;
  landmarkerPromise = (async () => {
    const vision = await import(CDN_VISION);
    const fileset = await vision.FilesetResolver.forVisionTasks(CDN_WASM);
    const opts = (delegate) => ({
      baseOptions: { modelAssetPath: MODEL_URL, delegate },
      runningMode: 'IMAGE',
      numFaces: 1
    });
    try { return await vision.FaceLandmarker.createFromOptions(fileset, opts('GPU')); }
    catch (e) { return await vision.FaceLandmarker.createFromOptions(fileset, opts('CPU')); }
  })();
  landmarkerPromise.catch(() => { landmarkerPromise = null; });
  return landmarkerPromise;
}
async function detectLandmarks(canvas) {
  const lm = await withTimeout(getLandmarker(), 16000);
  const res = lm.detect(canvas);
  const pts = res && res.faceLandmarks && res.faceLandmarks[0];
  return pts && pts.length > 400 ? pts : null;
}
function isSkin(r, g, b) {
  const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
  if (r > 95 && g > 40 && b > 20 && mx - mn > 15 && Math.abs(r - g) > 12 && r > g && r > b) return true;
  if (r > 150 && g > 110 && b > 90 && mx - mn > 8 && r > g && g > b - 4) return true;
  if (r > 55 && r <= 150 && r >= g && g >= b - 6 && r - b > 12 && r - g > 4) return true;
  return false;
}
function detectFaceBySkin(canvas) {
  const W = canvas.width, H = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const colHist = new Float32Array(W), rowHist = new Float32Array(H);
  const step = Math.max(1, Math.round(Math.min(W, H) / 220));
  let total = 0;
  for (let y = 0; y < H; y += step) {
    for (let x = 0; x < W; x += step) {
      const p = (y * W + x) * 4;
      if (isSkin(d[p], d[p + 1], d[p + 2])) { colHist[x]++; rowHist[y]++; total++; }
    }
  }
  if (total < (W * H) / (step * step) * 0.012) return null;
  const bounds = (hist, len) => {
    const sum = hist.reduce((a, b) => a + b, 0);
    let acc = 0, lo = 0;
    for (let i = 0; i < len; i++) { acc += hist[i]; if (acc >= sum * 0.06) { lo = i; break; } }
    acc = 0;
    let hi = len - 1;
    for (let i = len - 1; i >= 0; i--) { acc += hist[i]; if (acc >= sum * 0.06) { hi = i; break; } }
    return [lo, hi];
  };
  const [x0, x1] = bounds(colHist, W);
  const [y0, y1] = bounds(rowHist, H);
  let w = x1 - x0, h = y1 - y0;
  if (w < W * 0.12 || h < H * 0.12) return null;
  if (h > w * 1.45) h = w * 1.45;
  return { cx: x0 + w / 2, cy: y0 + h / 2, w, h, top: y0, bottom: y0 + h, src: 'skin' };
}
function faceBoxFromLandmarks(lm, W, H) {
  const idx = [234, 454, 127, 356, 172, 397, 58, 288, 10, 152];
  let x0 = Infinity, x1 = -Infinity, y0 = Infinity, y1 = -Infinity;
  idx.forEach(i => {
    const x = lm[i].x * W, y = lm[i].y * H;
    x0 = Math.min(x0, x); x1 = Math.max(x1, x);
    y0 = Math.min(y0, y); y1 = Math.max(y1, y);
  });
  const w = Math.max(1, x1 - x0), h = Math.max(1, y1 - y0);
  return { cx: (x0 + x1) / 2, cy: (y0 + y1) / 2, w, h, top: y0, bottom: y1, src: 'mesh' };
}

/* ── 3. 얼굴 폭 기준 정규화 ── */
function normalizeToFace(canvasA, faceA, targetW, maxDim, maxUp) {
  let scale = clamp(targetW / faceA.w, 0.1, maxUp || 4);
  let W = Math.round(canvasA.width * scale);
  let H = Math.round(canvasA.height * scale);
  const cap = Math.max(W, H) > maxDim ? maxDim / Math.max(W, H) : 1;
  W = Math.round(W * cap); H = Math.round(H * cap);
  const c = resizeCanvas(canvasA, W, H);
  const k = scale * cap;
  return {
    canvas: c,
    k,
    face: { cx: faceA.cx * k, cy: faceA.cy * k, w: faceA.w * k, h: faceA.h * k, top: faceA.top * k, bottom: faceA.bottom * k }
  };
}

/* ── 4. 부위 영역 ── */
const rect = (cx, cy, w, h) => ({ x0: cx - w / 2, y0: cy - h / 2, x1: cx + w / 2, y1: cy + h / 2 });
const midRect = (a, b, w, h) => rect((a.x + b.x) / 2, (a.y + b.y) / 2, w, h);

function roisFromLandmarks(lm, W, H, face) {
  const P = (i) => ({ x: lm[i].x * W, y: lm[i].y * H });
  const mid = (a, b) => ({ x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 });
  const fw = face.w, fh = face.h, cx = face.cx;
  const p10 = P(10), p152 = P(152);
  const browY = (P(105).y + P(334).y) / 2;
  const noseY = P(168).y;
  const mouthY = (P(0).y + P(17).y) / 2;
  const chinY = p152.y;
  const topY = Math.min(p10.y, browY - fh * 0.16);
  const foreSpan = Math.max(fh * 0.12, browY - topY);

  const eyeLc = mid(P(33), P(133));
  const eyeRc = mid(P(263), P(362));
  const outL = Math.sign(eyeLc.x - cx) || -1;
  const outR = Math.sign(eyeRc.x - cx) || 1;
  const lidL = P(145), lidR = P(374);

  const rois = {
    forehead: {
      x0: cx - fw * 0.25, x1: cx + fw * 0.25,
      y0: topY + foreSpan * 0.30,
      y1: browY - foreSpan * 0.18
    },
    glabella: rect(P(168).x, noseY - fh * 0.045, fw * 0.085, fh * 0.075),
    eyeL: rect(lidL.x, lidL.y + fh * 0.055, fw * 0.14, fh * 0.040),
    eyeR: rect(lidR.x, lidR.y + fh * 0.055, fw * 0.14, fh * 0.040),
    crowL: rect(eyeLc.x + outL * fw * 0.155, eyeLc.y + fh * 0.020, fw * 0.06, fh * 0.05),
    crowR: rect(eyeRc.x + outR * fw * 0.155, eyeRc.y + fh * 0.020, fw * 0.06, fh * 0.05),
    cheekL: rect(eyeLc.x + outL * fw * 0.07, lerp(noseY, mouthY, 0.42), fw * 0.15, fh * 0.10),
    cheekR: rect(eyeRc.x + outR * fw * 0.07, lerp(noseY, mouthY, 0.42), fw * 0.15, fh * 0.10),
    nasoL: midRect(P(129), P(61), fw * 0.09, fh * 0.11),
    nasoR: midRect(P(358), P(291), fw * 0.09, fh * 0.11),
    jawL: rect(lerp(P(172).x, p152.x, 0.40), lerp(P(172).y, chinY, 0.40), fw * 0.13, fh * 0.085),
    jawR: rect(lerp(P(397).x, p152.x, 0.40), lerp(P(397).y, chinY, 0.40), fw * 0.13, fh * 0.085)
  };
  rois.liftBand = { y0: lerp(noseY, mouthY, 0.55), y1: chinY + fh * 0.02 };
  rois.anchor = { browY, noseY, mouthY, chinY, chin: p152, eyeLc, eyeRc, lidL, lidR };
  return rois;
}

function roisProportional(face) {
  const { cx, cy, w: fw, h: fh } = face;
  const x = (t) => cx + fw * (t - 0.5);
  const y = (t) => cy + fh * (t - 0.5);
  const rois = {
    forehead: { x0: x(0.26), x1: x(0.74), y0: y(0.12), y1: y(0.27) },
    glabella: rect(cx, y(0.34), fw * 0.10, fh * 0.06),
    eyeL: rect(x(0.35), y(0.44), fw * 0.15, fh * 0.05),
    eyeR: rect(x(0.65), y(0.44), fw * 0.15, fh * 0.05),
    crowL: rect(x(0.20), y(0.44), fw * 0.09, fh * 0.08),
    crowR: rect(x(0.80), y(0.44), fw * 0.09, fh * 0.08),
    cheekL: rect(x(0.35), y(0.58), fw * 0.15, fh * 0.09),
    cheekR: rect(x(0.65), y(0.58), fw * 0.15, fh * 0.09),
    nasoL: rect(x(0.43), y(0.64), fw * 0.09, fh * 0.11),
    nasoR: rect(x(0.57), y(0.64), fw * 0.09, fh * 0.11),
    jawL: rect(x(0.31), y(0.83), fw * 0.16, fh * 0.10),
    jawR: rect(x(0.69), y(0.83), fw * 0.16, fh * 0.10)
  };
  rois.liftBand = { y0: y(0.60), y1: y(0.98) };
  rois.anchor = {
    browY: y(0.31), noseY: y(0.43), mouthY: y(0.66), chinY: y(0.94),
    chin: { x: cx, y: y(0.94) },
    eyeLc: { x: x(0.35), y: y(0.44) }, eyeRc: { x: x(0.65), y: y(0.44) },
    lidL: { x: x(0.35), y: y(0.45) }, lidR: { x: x(0.65), y: y(0.45) }
  };
  return rois;
}

function clampRois(rois, W, H) {
  Object.values(rois).forEach(r => {
    if (!r || typeof r.x0 !== 'number') return;
    r.x0 = clamp(r.x0, 1, W - 4);
    r.x1 = clamp(r.x1, r.x0 + 4, W - 2);
    r.y0 = clamp(r.y0, 1, H - 4);
    r.y1 = clamp(r.y1, r.y0 + 4, H - 2);
  });
}

/* ── 5. 픽셀 지표 (측정) ── */
function prepPixels(canvas) {
  const W = canvas.width, H = canvas.height;
  const data = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const lum = new Float32Array(W * H);
  for (let i = 0, p = 0; i < lum.length; i++, p += 4) {
    lum[i] = 0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2];
  }
  const gx = new Float32Array(W * H), gy = new Float32Array(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      gx[i] = lum[i + 1] - lum[i - 1];
      gy[i] = lum[i + W] - lum[i - W];
    }
  }
  return { W, H, data, lum, gx, gy };
}

function regionStats(px, r) {
  const { W, H, lum, gx, gy } = px;
  const x0 = clamp(Math.round(r.x0), 2, W - 3), x1 = clamp(Math.round(r.x1), x0 + 2, W - 2);
  const y0 = clamp(Math.round(r.y0), 2, H - 3), y1 = clamp(Math.round(r.y1), y0 + 2, H - 2);
  let sum = 0, n = 0;
  const hgx = new Uint32Array(256), hgy = new Uint32Array(256), hm = new Uint32Array(256);
  for (let y = y0; y <= y1; y++) {
    for (let x = x0; x <= x1; x++) {
      const i = y * W + x;
      sum += lum[i]; n++;
      const ax = Math.min(255, Math.abs(gx[i]) * 2.2) | 0;
      const ay = Math.min(255, Math.abs(gy[i]) * 2.2) | 0;
      const am = Math.min(255, Math.hypot(gx[i], gy[i]) * 2.2) | 0;
      hgx[ax]++; hgy[ay]++; hm[am]++;
    }
  }
  const pct = (hist, q) => {
    let acc = 0; const target = n * q;
    for (let v = 0; v < 256; v++) { acc += hist[v]; if (acc >= target) return v / 2.2; }
    return 0;
  };
  return { lum: n ? sum / n : 0, p85x: pct(hgx, .85), p85y: pct(hgy, .85), p85m: pct(hm, .85), n };
}

/* 측정용 피부 마스크 — 턱선 폭(jowl) 계산에 쓰이는 기존 방식 그대로 유지 */
function buildMeasureMask(canvas) {
  const W = canvas.width, H = canvas.height;
  const d = canvas.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const m = new Uint8ClampedArray(W * H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) m[i] = isSkin(d[p], d[p + 1], d[p + 2]) ? 255 : 0;
  const soft = new Uint8ClampedArray(W * H);
  for (let y = 1; y < H - 1; y++) {
    for (let x = 1; x < W - 1; x++) {
      const i = y * W + x;
      let s = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) s += m[i + dy * W + dx];
      soft[i] = s / 9;
    }
  }
  return { data: soft, width: W, height: H };
}

function jowlFromMask(mask, W, H, yTop, yJaw) {
  if (!mask) return 0.92;
  const width = (yy) => {
    yy = clamp(Math.round(yy), 1, H - 1);
    let first = -1, last = -1;
    for (let x = 0; x < W; x++) {
      if (mask[yy * W + x] > 140) { if (first < 0) first = x; last = x; }
    }
    return (first >= 0 && last > first) ? last - first : 0;
  };
  const a = width(yTop), b = width(yJaw);
  if (!a || !b) return 0.92;
  return clamp(b / a, 0.7, 1.3);
}

function measure(px, rois, face) {
  const st = (r) => regionStats(px, r);
  const f = st(rois.forehead), g = st(rois.glabella);
  const eL = st(rois.eyeL), eR = st(rois.eyeR);
  const cL = st(rois.crowL), cR = st(rois.crowR);
  const chL = st(rois.cheekL), chR = st(rois.cheekR);
  const nL = st(rois.nasoL), nR = st(rois.nasoR);
  const jL = st(rois.jawL), jR = st(rois.jawR);

  const cheekLum = (chL.lum + chR.lum) / 2 || 1;
  const undereyeLum = (eL.lum + eR.lum) / 2;
  const yTop = Math.round(lerp(rois.anchor.noseY, rois.anchor.mouthY, 0.30));
  const yJaw = Math.round(lerp(rois.anchor.mouthY, rois.anchor.chinY, 0.66));

  return {
    dark: undereyeLum / cheekLum,
    crow: Math.max(cL.p85m, cR.p85m),
    fold: (nL.p85x + nR.p85x) / 2,
    tex: (chL.p85m + chR.p85m) / 2,
    jawSharp: (jL.p85x + jR.p85x) / 2,
    wrinkle: f.p85y * 0.62 + g.p85x * 0.38,
    jowl: px.maskW ? jowlFromMask(px.maskW, px.W, px.H, yTop, yJaw) : 0.92,
    cheekLum, undereyeLum
  };
}

function scoresFromMetrics(m) {
  return {
    forehead: clamp(100 - 78 * norm(m.wrinkle, CAL.wrForehead), 15, 98),
    eye:      clamp(100 - 60 * norm(m.dark, CAL.dark) - 40 * norm(m.crow, CAL.crow), 15, 98),
    cheek:    clamp(100 - 55 * norm(m.fold, CAL.fold) - 55 * norm(m.tex, CAL.tex), 15, 98),
    jaw:      clamp(56 + 30 * norm(m.jawSharp, CAL.jawSharp) - 18 * norm(m.jowl, CAL.jowl), 15, 98)
  };
}
const overall = (s) =>
  s.forehead * WEIGHT.forehead + s.eye * WEIGHT.eye + s.cheek * WEIGHT.cheek + s.jaw * WEIGHT.jaw;

function ageFrom(score) {
  const t = clamp((100 - score) / 100, 0, 1);
  return Math.round(clamp(20 + 62 * Math.pow(t, 0.72), 19, 78));
}

/* ── 6. 보정 마스크 (얼굴 타원 − 이목구비) ── */
/* MediaPipe 얼굴 메시 인덱스 */
const OVAL_IDX = [10, 338, 297, 332, 284, 251, 389, 356, 454, 323, 361, 288, 397, 365, 379, 378,
  400, 377, 152, 148, 176, 149, 150, 136, 172, 58, 132, 93, 234, 127, 162, 21, 54, 103, 67, 109];
const EYE_L_IDX = [33, 7, 163, 144, 145, 153, 154, 155, 133, 173, 157, 158, 159, 160, 161, 246];
const EYE_R_IDX = [263, 249, 390, 373, 374, 380, 381, 382, 362, 398, 384, 385, 386, 387, 388, 466];
const BROW_L_IDX = [46, 53, 52, 65, 55, 107, 66, 105, 63, 70];
const BROW_R_IDX = [276, 283, 282, 295, 285, 336, 296, 334, 293, 300];
const LIP_IDX = [61, 146, 91, 181, 84, 17, 314, 405, 321, 375, 291, 308, 324, 318, 402,
  317, 14, 87, 178, 88, 95, 185, 40, 39, 37, 0, 267, 269, 270, 409];

function buildMasks(canvas, face, lm) {
  const W = canvas.width, H = canvas.height;
  const fw = face.w, fh = face.h;
  const feather = Math.max(2.5, fw * 0.024);

  const faceC = mkCanvas(W, H, true);
  const fx = faceC.getContext('2d');
  fx.fillStyle = '#000';
  fx.fillRect(0, 0, W, H);
  fx.save();
  fx.filter = `blur(${feather}px)`;
  fx.fillStyle = '#fff';
  if (lm) {
    polyPath(fx, OVAL_IDX.map(i => ({ x: lm[i].x * W, y: lm[i].y * H })));
    fx.fill();
  } else {
    fx.beginPath();
    fx.ellipse(face.cx, face.cy, fw * 0.5, fh * 0.5, 0, 0, Math.PI * 2);
    fx.fill();
  }
  fx.restore();

  const exC = mkCanvas(W, H, true);
  const ex = exC.getContext('2d');
  ex.fillStyle = '#000';
  ex.fillRect(0, 0, W, H);
  if (lm) {
    ex.save();
    ex.filter = `blur(${Math.max(2, fw * 0.016)}px)`;
    ex.fillStyle = '#fff';
    const P = (i) => ({ x: lm[i].x * W, y: lm[i].y * H });
    const grow = (idx, k, dy) => {
      const pts = idx.map(P);
      const c = centroid(pts);
      return pts.map(p => ({ x: c.x + (p.x - c.x) * k, y: c.y + (p.y - c.y) * k + (dy || 0) * fh }));
    };
    polyPath(ex, grow(EYE_L_IDX, 1.30)); ex.fill();
    polyPath(ex, grow(EYE_R_IDX, 1.30)); ex.fill();
    polyPath(ex, grow(BROW_L_IDX, 1.40, -0.006)); ex.fill();
    polyPath(ex, grow(BROW_R_IDX, 1.40, -0.006)); ex.fill();
    polyPath(ex, grow(LIP_IDX, 1.26, 0.004)); ex.fill();
    [98, 327].forEach(i => {
      const p = P(i);
      ex.beginPath();
      ex.ellipse(p.x, p.y, fw * 0.034, fh * 0.017, 0, 0, Math.PI * 2);
      ex.fill();
    });
    ex.restore();
  }

  const fd = fx.getImageData(0, 0, W, H).data;
  const ed = ex.getImageData(0, 0, W, H).data;
  const mask = new Uint8Array(W * H);
  const img = new ImageData(W, H);
  for (let i = 0, p = 0; i < W * H; i++, p += 4) {
    const v = (fd[p] / 255) * (1 - ed[p] / 255);
    mask[i] = (v * 255) | 0;
    img.data[p] = 255; img.data[p + 1] = 255; img.data[p + 2] = 255;
    img.data[p + 3] = mask[i];
  }
  const maskC = mkCanvas(W, H, true);
  maskC.getContext('2d').putImageData(img, 0, 0);

  /* 이목구비 위에도 살짝만(0.12) — 블러가 닿지 않게 하면서 경계만 부드럽게 */
  return { data: mask, canvas: maskC, simple: !lm };
}

/* ── 7. 시뮬레이션 필터 ── */
function blurCopy(src, radius) {
  const c = mkCanvas(src.width, src.height, true);
  const x = c.getContext('2d');
  x.imageSmoothingQuality = 'high';
  x.filter = `blur(${Math.max(0.5, radius)}px)`;
  x.drawImage(src, 0, 0);
  x.filter = 'none';
  return c;
}
function maskCompose(layer, maskCanvas, out) {
  const c = out || mkCanvas(layer.width, layer.height, true);
  const x = c.getContext('2d');
  x.clearRect(0, 0, c.width, c.height);
  x.globalCompositeOperation = 'source-over';
  x.drawImage(layer, 0, 0);
  if (maskCanvas) {
    x.globalCompositeOperation = 'destination-in';
    x.drawImage(maskCanvas, 0, 0);
    x.globalCompositeOperation = 'source-over';
  }
  return c;
}
function radialLayer(scratch, cx, cy, rx, ry, stops) {
  const x = scratch.getContext('2d');
  x.clearRect(0, 0, scratch.width, scratch.height);
  x.save();
  x.translate(cx, cy);
  x.scale(Math.max(1, rx), Math.max(1, ry));
  const g = x.createRadialGradient(0, 0, 0, 0, 0, 1);
  stops.forEach(s => g.addColorStop(s[0], s[1]));
  x.fillStyle = g;
  x.beginPath();
  x.arc(0, 0, 1, 0, Math.PI * 2);
  x.fill();
  x.restore();
  return scratch;
}

/* 부드러운 리프팅용 국소 워프 — 얼굴 타원 안쪽에서만, 경계에서 0으로 수렴 */
function applyLiftWarp(ctx, W, H, face, rois, maskData) {
  const fw = face.w, fh = face.h;
  const noseY = rois.anchor.noseY, chinY = rois.anchor.chinY;
  const x0 = clamp(Math.floor(face.cx - fw * 0.60), 0, W - 3);
  const x1 = clamp(Math.ceil(face.cx + fw * 0.60), x0 + 3, W - 1);
  const y0 = clamp(Math.floor(noseY - fh * 0.05), 0, H - 3);
  const y1 = clamp(Math.ceil(chinY + fh * 0.015), y0 + 4, H - 1);
  const bw = x1 - x0, bh = y1 - y0;
  const id = ctx.getImageData(x0, y0, bw, bh);
  const d = id.data;
  const src = new Uint8ClampedArray(d);
  const maxDy = fh * 0.017;
  const maxDx = fw * 0.010;
  const span = Math.max(1, chinY - noseY);
  for (let yy = 0; yy < bh; yy++) {
    const gy = y0 + yy;
    const t = (gy - noseY) / span;
    const vp = smooth(0.0, 0.55, t) * (1 - smooth(0.9, 1.14, t));
    if (vp < 0.002) continue;
    for (let xx = 0; xx < bw; xx++) {
      const gx = x0 + xx;
      const nx = (gx - face.cx) / (fw * 0.5);
      const hp = 1 - smooth(0.58, 1.02, Math.abs(nx));
      if (hp < 0.002) continue;
      const m = maskData[gy * W + gx] / 255;
      if (m < 0.02) continue;
      const w = vp * hp * m * m;
      if (w < 0.004) continue;
      const sy = gy + maxDy * w;
      const sx = gx - maxDx * nx * w;
      const fx = sx - x0, fy = sy - y0;
      const ix = Math.floor(fx), iy = Math.floor(fy);
      if (ix < 0 || iy < 0 || ix >= bw - 1 || iy >= bh - 1) continue;
      const tx = fx - ix, ty = fy - iy;
      const i00 = (iy * bw + ix) * 4, i10 = i00 + 4;
      const i01 = i00 + bw * 4, i11 = i01 + 4;
      const o = (yy * bw + xx) * 4;
      for (let c = 0; c < 3; c++) {
        const v0 = src[i00 + c] + (src[i10 + c] - src[i00 + c]) * tx;
        const v1 = src[i01 + c] + (src[i11 + c] - src[i01 + c]) * tx;
        d[o + c] = v0 + (v1 - v0) * ty;
      }
    }
  }
  ctx.putImageData(id, x0, y0);
}

function buildAfterCanvas() {
  const src = S.src;
  if (!src) return null;
  const T = S.toggles;
  const any = Object.values(T).some(Boolean);
  if (!any) return src;

  const W = src.width, H = src.height;
  const face = S.face, rois = S.rois, fw = face.w, fh = face.h;
  const mk = S.masks;
  const simple = !mk || mk.simple;
  const out = mkCanvas(W, H, true);
  const ctx = out.getContext('2d');

  /* 1) 기본 톤 — 색은 그대로, 아주 옅은 채도만 */
  ctx.filter = 'saturate(1.02)';
  ctx.drawImage(src, 0, 0);
  ctx.filter = 'none';

  const scratch = mkCanvas(W, H, true);
  const softLayer = mkCanvas(W, H, true);
  /* 블러·하이라이트용은 마스크 가장자리를 더 넓게 풀어 쓴다 (경계선 방지) */
  const maskSoftC = blurCopy(mk.canvas, Math.max(4, fw * 0.022));

  /* 2) 피부결은 건드리지 않는다 — 얼굴 경계가 드러나지 않도록 국소 완화만 사용 */
  const rSmooth = Math.max(1.6, fw * 0.010);

  /* 3) 부위별 집중 완화 — 블러는 한 번만, 강도는 부위별 마스크로 */
  const roiMask = mkCanvas(W, H, true);
  const rmx = roiMask.getContext('2d');
  const addRoi = (r, strength) => {
    if (!r || strength <= 0) return;
    const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2;
    const rx = Math.max(8, (r.x1 - r.x0) * 0.78 + fw * 0.01);
    const ry = Math.max(8, (r.y1 - r.y0) * 0.80 + fw * 0.01);
    rmx.save();
    rmx.translate(cx, cy);
    rmx.scale(rx, ry);
    const g = rmx.createRadialGradient(0, 0, 0, 0, 0, 1);
    g.addColorStop(0, `rgba(255,255,255,${strength})`);
    g.addColorStop(0.58, `rgba(255,255,255,${(strength * 0.86).toFixed(3)})`);
    g.addColorStop(1, 'rgba(255,255,255,0)');
    rmx.fillStyle = g;
    rmx.beginPath();
    rmx.arc(0, 0, 1, 0, Math.PI * 2);
    rmx.fill();
    rmx.restore();
  };
  if (T.botox) { addRoi(rois.forehead, 0.46); addRoi(rois.glabella, 0.34); }
  if (T.eye) { addRoi(rois.crowL, 0.44); addRoi(rois.crowR, 0.44); }
  if (T.lifting) {
    addRoi(rois.cheekL, 0.16); addRoi(rois.cheekR, 0.16);
    addRoi(rois.nasoL, 0.18); addRoi(rois.nasoR, 0.18);
  }
  rmx.globalCompositeOperation = 'destination-in';
  rmx.drawImage(maskSoftC, 0, 0);
  rmx.globalCompositeOperation = 'source-over';

  const roiBlur = blurCopy(out, Math.max(1.2, fw * 0.009));
  maskCompose(roiBlur, roiMask, softLayer);
  ctx.drawImage(softLayer, 0, 0);

  /* 4) 색 균일화 — 얼굴 경계가 드러나지 않도록 캔버스 전체에(바깥은 약하게) */
  const refSmall = blurCopy(out, Math.max(2.0, fw * 0.018));
  const refWide = blurCopy(out, Math.max(3.0, fw * 0.042));
  const id = ctx.getImageData(0, 0, W, H);
  const d = id.data;
  const ref = refSmall.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const refW = refWide.getContext('2d', { willReadFrequently: true }).getImageData(0, 0, W, H).data;
  const mask = mk.data;
  const colorK = T.tone ? 0.60 : 0.34;
  const spotK = T.tone ? 0.24 : 0.06;

  const undereye = [];
  if (T.eye) {
    [rois.eyeL, rois.eyeR].forEach(r => {
      if (!r) return;
      undereye.push({
        cx: (r.x0 + r.x1) / 2,
        cy: (r.y0 + r.y1) / 2 + (r.y1 - r.y0) * 0.55,
        rx: (r.x1 - r.x0) * 0.78,
        ry: (r.y1 - r.y0) * 1.65
      });
    });
  }
  const targetLum = Math.min(228, (S.metrics ? S.metrics.cheekLum : 170) * 0.94);

  for (let y = 0; y < H; y++) {
    for (let x = 0; x < W; x++) {
      const mi = y * W + x;
      const a = mask[mi] / 255;
      const p = mi * 4;
      let r = d[p], g = d[p + 1], b = d[p + 2];
      const Y = 0.299 * r + 0.587 * g + 0.114 * b;
      let cr = r - Y, cb = b - Y;

      /* 색(크로마)만 넓은 반경으로 균일화 — 모공·결은 그대로 남는다 */
      const rYw = 0.299 * refW[p] + 0.587 * refW[p + 1] + 0.114 * refW[p + 2];
      const crW = refW[p] - rYw, cbW = refW[p + 2] - rYw;
      const kc = colorK * (0.22 + 0.78 * a);
      cr += (crW - cr) * kc;
      cb += (cbW - cb) * kc;

      if (a < 0.03) {
        r = Y + cr; b = Y + cb;
        g = (Y - 0.299 * r - 0.114 * b) / 0.587;
        d[p] = r; d[p + 1] = g; d[p + 2] = b;
        continue;
      }

      /* 잡티: 좁은 반경에서 주변보다 어두운 부분만 살짝 들어올림 */
      const rY = 0.299 * ref[p] + 0.587 * ref[p + 1] + 0.114 * ref[p + 2];
      const dY = Y - rY;
      const Y2 = dY < 0 ? Y - dY * spotK * a : Y;

      r = Y2 + cr;
      b = Y2 + cb;
      g = (Y2 - 0.299 * r - 0.114 * b) / 0.587;

      /* 눈밑 그늘 완화 — 볼 밝기에 가깝게 */
      if (undereye.length) {
        let uw = 0;
        for (const e of undereye) {
          const nx = (x - e.cx) / e.rx, ny = (y - e.cy) / e.ry;
          const e2 = nx * nx + ny * ny;
          if (e2 < 1) uw = Math.max(uw, (1 - e2) * (1 - e2));
        }
        if (uw > 0.01) {
          const Y3 = 0.299 * r + 0.587 * g + 0.114 * b;
          if (Y3 < targetLum) {
            const add = (targetLum - Y3) * 0.38 * uw * a;
            r += add; g += add; b += add;
          }
        }
      }
      d[p] = r > 255 ? 255 : r < 0 ? 0 : r;
      d[p + 1] = g > 255 ? 255 : g < 0 ? 0 : g;
      d[p + 2] = b > 255 ? 255 : b < 0 ? 0 : b;
    }
  }
  ctx.putImageData(id, 0, 0);

  /* 5) 리프팅: 국소 워프(얼굴 안쪽만) + 윤곽 음영 */
  if (T.lifting) {
    applyLiftWarp(ctx, W, H, face, rois, mask);
  }

  /* 6) 리프팅 하이라이트 / 턱선 음영 */
  if (T.lifting) {
    const paint = (cx, cy, rx, ry, stops, comp, alpha) => {
      const layer = radialLayer(scratch, cx, cy, rx, ry, stops);
      const s = layer.getContext('2d');
      s.globalCompositeOperation = 'destination-in';
      s.drawImage(maskSoftC, 0, 0);
      s.globalCompositeOperation = 'source-over';
      ctx.save();
      ctx.globalCompositeOperation = comp;
      ctx.globalAlpha = alpha;
      ctx.drawImage(layer, 0, 0);
      ctx.restore();
    };
    [rois.cheekL, rois.cheekR].forEach(r => {
      if (!r) return;
      const cx = (r.x0 + r.x1) / 2, cy = (r.y0 + r.y1) / 2 - fh * 0.02;
      paint(cx, cy, (r.x1 - r.x0) * 1.5, (r.y1 - r.y0) * 1.6, [
        [0, 'rgba(255,250,243,.75)'],
        [0.55, 'rgba(255,248,240,.32)'],
        [1, 'rgba(255,246,238,0)']
      ], 'soft-light', 0.40);
    });
    /* 턱선 음영: 턱 윤곽 바로 아래에 얇게 */
    const shadow = mkCanvas(W, H, true);
    const sh = shadow.getContext('2d');
    const a0 = rois.anchor;
    const jl = rois.jawL, jr = rois.jawR;
    sh.save();
    sh.filter = `blur(${Math.max(3, fw * 0.028)}px)`;
    sh.strokeStyle = 'rgba(52,34,40,.5)';
    sh.lineWidth = Math.max(2, fw * 0.038);
    sh.lineCap = 'round';
    sh.beginPath();
    if (a0 && jl && jr) {
      const yOff = fh * 0.012;
      sh.moveTo((jl.x0 + jl.x1) / 2, (jl.y0 + jl.y1) / 2 + yOff);
      sh.quadraticCurveTo(a0.chin.x, a0.chinY + fh * 0.022, (jr.x0 + jr.x1) / 2, (jr.y0 + jr.y1) / 2 + yOff);
    }
    sh.stroke();
    sh.restore();
    ctx.save();
    ctx.globalCompositeOperation = 'multiply';
    ctx.globalAlpha = 0.22;
    ctx.drawImage(shadow, 0, 0);
    ctx.restore();
  }

  if (DEBUG) {
    window.__faDebug.render = {
      W, H, faceW: Math.round(fw), simple, colorK, spotK,
      smoothRadius: +rSmooth.toFixed(2)
    };
  }
  return out;
}

function afterCanvas() {
  const key = TREATMENTS.map(t => t.key + (S.toggles[t.key] ? 1 : 0)).join('') + '|' + (S.masks ? 'm' : 'x');
  if (S.afterCache && S.afterKey === key) return S.afterCache;
  const t0 = performance.now();
  S.afterKey = key;
  S.afterCache = buildAfterCanvas();
  if (DEBUG) {
    window.__faDebug.render = Object.assign(window.__faDebug.render || {}, {
      buildMs: Math.round(performance.now() - t0)
    });
  }
  return S.afterCache;
}

/* ── 8. 미리보기 ── */
function faceCrop(srcCanvas, face, aspect) {
  const W = srcCanvas.width, H = srcCanvas.height;
  let ch = face.h * 1.42;
  let cw = ch * aspect;
  if (cw < face.w * 1.34) { cw = face.w * 1.34; ch = cw / aspect; }
  if (cw > W * 0.99) { cw = W * 0.99; ch = cw / aspect; }
  if (ch > H * 0.99) { ch = H * 0.99; cw = ch * aspect; }
  const sx = clamp(face.cx - cw / 2, 0, Math.max(0, W - cw));
  const sy = clamp(face.cy + face.h * 0.04 - ch / 2, 0, Math.max(0, H - ch));
  return { sx, sy, sw: cw, sh: ch };
}

function drawPreview() {
  if (!S.src) return;
  const frame = els.compareFrame;
  const rectF = frame.getBoundingClientRect();
  const cssW = Math.max(240, rectF.width || 360);
  const aspect = cssW / Math.max(1, rectF.height || cssW * (3.4 / 3));
  const dpr = Math.min(window.devicePixelRatio || 1, 2.5);
  const cw = Math.round(cssW * dpr);
  const chh = Math.round(cw / aspect);
  const crop = faceCrop(S.src, S.face, aspect);

  [els.cvBefore, els.cvAfter].forEach(cv => {
    if (cv.width !== cw || cv.height !== chh) { cv.width = cw; cv.height = chh; }
  });
  const bctx = els.cvBefore.getContext('2d');
  bctx.imageSmoothingQuality = 'high';
  bctx.clearRect(0, 0, cw, chh);
  bctx.drawImage(S.src, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, cw, chh);

  if (DEBUG) {
    const k = cw / crop.sw;
    bctx.save();
    bctx.lineWidth = 1.6;
    bctx.font = '600 11px sans-serif';
    Object.entries(S.rois).forEach(([name, r]) => {
      if (!r || typeof r.x0 !== 'number') return;
      bctx.strokeStyle = 'rgba(255,40,60,.9)';
      bctx.strokeRect((r.x0 - crop.sx) * k, (r.y0 - crop.sy) * k, (r.x1 - r.x0) * k, (r.y1 - r.y0) * k);
      bctx.fillStyle = 'rgba(255,40,60,.9)';
      bctx.fillText(name, (r.x0 - crop.sx) * k + 2, (r.y0 - crop.sy) * k + 11);
    });
    bctx.restore();
  }

  const actx = els.cvAfter.getContext('2d');
  actx.imageSmoothingQuality = 'high';
  actx.clearRect(0, 0, cw, chh);
  actx.drawImage(afterCanvas(), crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, cw, chh);

  applyClip();
}

function applyClip() {
  const v = S.clip;
  els.cvAfter.style.clipPath = `inset(0 0 0 ${100 - v}%)`;
  els.compareHandle.style.left = v + '%';
  els.compareHandle.style.opacity = (v > 2 && v < 98) ? 1 : 0;
  els.tagLeft.style.opacity = v < 45 ? 1 : 0.3;
  els.tagRight.style.opacity = v > 55 ? 1 : 0.3;
  els.compareRange.value = String(Math.round(v));
  const n = TREATMENTS.filter(t => S.toggles[t.key]).length;
  els.viewChip.textContent = v >= 98
    ? (n ? '시술 후 (시뮬레이션) · 탭하면 원본' : '원본 사진')
    : v <= 2 ? '원본 사진 · 탭하면 시술 후' : '비포 · 애프터';
  els.viewChip.classList.add('show');
}

function animateClip(to) {
  const from = S.clip;
  if (Math.abs(to - from) < 1) { applyClip(); return; }
  const t0 = performance.now(), dur = 320;
  const step = (now) => {
    const t = clamp((now - t0) / dur, 0, 1);
    const e = t < .5 ? 2 * t * t : 1 - Math.pow(-2 * t + 2, 2) / 2;
    S.clip = lerp(from, to, e);
    applyClip();
    if (t < 1) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/* ── 9. 결과 렌더 ── */
function notesFor(key, score) {
  const T = {
    forehead: [
      [80, '이마·미간의 주름 대비가 적고 결이 고른 편이에요.'],
      [65, '표정 지을 때 이마·미간에 주름이 남는 편이에요.'],
      [50, '이마 가로 주름과 미간 결이 눈에 띄기 시작했어요.'],
      [0, '이마·미간 주름이 깊게 자리 잡은 편이에요.']
    ],
    eye: [
      [80, '눈밑 그늘과 눈가 잔주름이 적어 맑은 편이에요.'],
      [65, '눈밑에 옅은 그늘이 있고 눈가 결이 조금 보여요.'],
      [50, '눈밑 그늘과 눈가 잔주름이 눈에 띄는 편이에요.'],
      [0, '눈밑 그늘·잔주름이 또렷해 피곤해 보일 수 있어요.']
    ],
    cheek: [
      [80, '팔자 그늘과 볼 결이 매끈한 편이에요.'],
      [65, '팔자 부근에 옅은 그늘이 생기기 시작했어요.'],
      [50, '팔자 그늘과 볼 결이 눈에 띄어요.'],
      [0, '팔자 그늘이 깊고 볼 결이 거칠게 보여요.']
    ],
    jaw: [
      [80, '턱선 윤곽이 또렷하고 아랫얼굴이 슬림한 편이에요.'],
      [65, '턱선이 부드러워지고 있어요.'],
      [50, '턱선 윤곽이 흐려지고 아랫볼이 처지는 편이에요.'],
      [0, '턱선이 무너지고 아랫볼 처짐이 뚜렷해요.']
    ]
  }[key];
  for (const [th, text] of T) if (score >= th) return text;
  return T[T.length - 1][1];
}
const toneOf = (s) => s >= 78 ? 'good' : s >= 58 ? 'warn' : 'low';

function renderRegions(scores) {
  els.regions.innerHTML = '';
  Object.keys(REGION_INFO).forEach(key => {
    const info = REGION_INFO[key];
    const score = Math.round(scores[key]);
    const li = document.createElement('li');
    li.className = 'region-item';
    li.innerHTML = `
      <div class="region">
        <div class="region-name">${info.name}<small>${info.sub}</small></div>
        <div class="region-bar"><i data-tone="${toneOf(score)}"></i></div>
        <div class="region-score">${score}<small>/100</small></div>
      </div>
      <p class="region-find">${notesFor(key, score)}</p>`;
    els.regions.appendChild(li);
    requestAnimationFrame(() => { li.querySelector('i').style.width = score + '%'; });
  });
}

function fmtMan(v) {
  return v.toLocaleString('ko-KR');
}

function updateDashboard() {
  const base = ageFrom(overall(S.scores));
  S.baseAge = base;
  const sel = TREATMENTS.filter(t => S.toggles[t.key]);
  const total = sel.reduce((a, t) => a + t.price, 0);
  const drop = sel.reduce((a, t) => a + t.delta, 0);
  const care = Math.max(19, base - drop);

  els.ageNow.textContent = base;
  els.ageCare.textContent = care;
  els.ageCareDelta.textContent = drop > 0 ? `-${drop}세` : '변화 없음';
  els.ageCareDelta.classList.toggle('is-zero', drop === 0);
  els.totalPrice.textContent = fmtMan(total);
  els.totalCount.textContent = sel.length
    ? `${sel.length}개 시술 선택 · ${sel.map(t => t.name.split(' ')[0]).join(' · ')}`
    : '아래에서 시술을 눌러 견적을 만들어 보세요';

  els.careChips.innerHTML = sel.length
    ? sel.map(t => `<span>${t.icon} ${t.name}</span>`).join('')
    : '<span class="empty">아직 선택한 시술이 없습니다</span>';

  document.querySelectorAll('.treat').forEach(btn => {
    const on = !!S.toggles[btn.dataset.key];
    btn.setAttribute('aria-pressed', String(on));
  });

  renderActualAge();
}

function renderActualAge() {
  const el = els.ageVsActual;
  if (!S.actualAge) { el.hidden = true; return; }
  const diff = S.baseAge - S.actualAge;
  el.hidden = false;
  el.classList.toggle('up', diff > 0);
  if (diff <= -2) el.textContent = `실제 나이 ${S.actualAge}세보다 ${-diff}세 어려 보이는 얼굴이에요.`;
  else if (diff >= 2) el.textContent = `실제 나이 ${S.actualAge}세보다 ${diff}세 성숙해 보여요.`;
  else el.textContent = `실제 나이 ${S.actualAge}세와 거의 같은 또래로 보여요.`;
}

function renderRoutine(scores) {
  const weakest = Object.entries(scores).sort((a, b) => a[1] - b[1]).slice(0, 2).map(([k]) => k);
  const cards = [];
  const push = (tag, title, body) => cards.push({ tag, title, body });

  push('AM', '순한 세안 + 보습', '미지근한 물로 짧게 씻고 세안 후 3분 안에 보습제를 올려요. 아부다비·두바이는 실내 냉방으로 건조해지기 쉬워요.');
  push('AM', '자외선 차단', 'SPF50·PA++++를 얼굴 전체에 충분히. 실내 창가와 차 안에서도 자외선은 들어옵니다.');
  if (weakest.includes('eye')) push('EYE', '눈가 집중 케어', '카페인·펩타이드 아이크림을 아랫눈꺼풀에 얇게. 아침 냉찜질 3분이 그늘 완화에 도움이 돼요.');
  if (weakest.includes('forehead')) push('PM', '레티놀은 천천히', '레티놀 0.1~0.3%를 주 2회부터, 보습제 다음 단계로. 자외선 차단을 함께 할 때만 쓰세요.');
  if (weakest.includes('cheek') || weakest.includes('jaw')) push('PM', '볼륨·탄력 관리', '나이아신아마이드·펩타이드 세럼을 팔자·볼에. 수면과 자세(높은 베개 피하기)가 먼저예요.');
  push('LIFE', '수분·나트륨·수면', '물 1.5~2L, 짠 음식과 늦은 음주는 다음 날 눈밑 붓기로 나타나요. 7시간 수면이 가장 값싼 관리예요.');

  els.routineGrid.innerHTML = cards.slice(0, 4).map(c => `
    <article class="routine-card">
      <h4><span>${c.tag}</span>${c.title}</h4>
      <p>${c.body}</p>
    </article>`).join('');
}

/* ── 10. 결과 카드 ── */
function buildCard() {
  const cw = 1080, chh = 1350;
  const c = mkCanvas(cw, chh);
  const ctx = c.getContext('2d');
  const FONT = '"Pretendard Variable",Pretendard,"Apple SD Gothic Neo","Malgun Gothic","Noto Sans KR",sans-serif';

  const bg = ctx.createLinearGradient(0, 0, cw, chh);
  bg.addColorStop(0, '#fdf8f3'); bg.addColorStop(.55, '#faf3ec'); bg.addColorStop(1, '#f7ece8');
  ctx.fillStyle = bg;
  ctx.fillRect(0, 0, cw, chh);

  ctx.fillStyle = '#a95a72';
  ctx.font = `700 26px ${FONT}`;
  ctx.fillText('얼굴나이 랩', 68, 92);
  ctx.fillStyle = '#938a8f';
  ctx.font = `600 19px ${FONT}`;
  ctx.fillText('한국 시술 견적 리포트 · FACE QUOTE', 68, 124);

  const crop = faceCrop(S.src, S.face, 960 / 600);
  ctx.save();
  roundRect(ctx, 60, 158, 960, 600, 34);
  ctx.clip();
  ctx.fillStyle = '#e8e0d8';
  ctx.fillRect(60, 158, 960, 600);
  ctx.drawImage(afterCanvas(), crop.sx, crop.sy, crop.sw, crop.sh, 60, 158, 960, 600);
  ctx.restore();

  ctx.fillStyle = 'rgba(24,20,22,.55)';
  roundRect(ctx, 84, 704, 178, 40, 20);
  ctx.fill();
  ctx.fillStyle = '#fffdf9';
  ctx.font = `700 18px ${FONT}`;
  ctx.fillText('시뮬레이션', 106, 731);

  const base = ageFrom(overall(S.scores));
  const sel = TREATMENTS.filter(t => S.toggles[t.key]);
  const total = sel.reduce((a, t) => a + t.price, 0);
  const drop = sel.reduce((a, t) => a + t.delta, 0);
  const care = Math.max(19, base - drop);

  ctx.fillStyle = '#938a8f';
  ctx.font = `600 21px ${FONT}`;
  ctx.fillText('추정 외관 나이', 68, 838);
  ctx.fillText('견적 합계', 566, 838);

  ctx.font = `750 92px ${FONT}`;
  ctx.fillStyle = '#1d1a1c';
  const wBase = ctx.measureText(String(base)).width;
  ctx.fillText(String(base), 64, 930);
  ctx.fillStyle = '#6d6569';
  ctx.font = `600 24px ${FONT}`;
  ctx.fillText('세', 64 + wBase + 10, 926);

  ctx.font = `750 92px ${FONT}`;
  ctx.fillStyle = '#a95a72';
  const wTotal = ctx.measureText(String(total)).width;
  ctx.fillText(String(total), 562, 930);
  ctx.fillStyle = '#6d6569';
  ctx.font = `600 26px ${FONT}`;
  ctx.fillText('만 원', 562 + wTotal + 10, 926);

  ctx.fillStyle = '#3a3438';
  ctx.font = `600 24px ${FONT}`;
  ctx.fillText(drop > 0 ? `시술 적용 시 ${care}세 (${-drop}세)` : '시술 미선택', 68, 986);

  const keys = Object.keys(REGION_INFO);
  let y = 1026;
  keys.forEach(k => {
    const s = Math.round(S.scores[k]);
    ctx.fillStyle = '#3a3438';
    ctx.font = `650 21px ${FONT}`;
    ctx.fillText(REGION_INFO[k].name, 68, y + 8);
    ctx.fillStyle = '#efe6de';
    roundRect(ctx, 268, y - 8, 556, 16, 8);
    ctx.fill();
    const colors = { good: ['#a9c19f', '#7d9a72'], warn: ['#e4c08c', '#c99a58'], low: ['#e7b58f', '#c98095'] }[toneOf(s)];
    const grad = ctx.createLinearGradient(268, 0, 824, 0);
    grad.addColorStop(0, colors[0]); grad.addColorStop(1, colors[1]);
    ctx.fillStyle = grad;
    roundRect(ctx, 268, y - 8, Math.max(6, 556 * (s / 100)), 16, 8);
    ctx.fill();
    ctx.fillStyle = '#1d1a1c';
    ctx.font = `700 22px ${FONT}`;
    ctx.fillText(String(s), 860, y + 8);
    y += 46;
  });

  const d = new Date();
  const dateStr = `${d.getFullYear()}.${String(d.getMonth() + 1).padStart(2, '0')}.${String(d.getDate()).padStart(2, '0')}`;
  ctx.fillStyle = '#938a8f';
  ctx.font = `500 19px ${FONT}`;
  ctx.fillText(dateStr + ' · 한국 평균 시장가 기준 참고용 · 의료 진단 아님', 68, 1268);
  ctx.fillStyle = '#a95a72';
  ctx.font = `600 19px ${FONT}`;
  ctx.fillText(location.host + location.pathname, 68, 1302);

  return c;
}

function saveCard() {
  try {
    buildCard().toBlob(blob => {
      if (!blob) { els.saveNote.textContent = '카드를 만들지 못했어요. 다시 시도해 주세요.'; return; }
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = '얼굴나이-견적-리포트.png';
      document.body.appendChild(a);
      a.click();
      a.remove();
      setTimeout(() => URL.revokeObjectURL(url), 4000);
      els.saveNote.textContent = '결과 카드를 저장했어요. (사진은 서버로 전송되지 않았습니다)';
    }, 'image/png');
  } catch (e) {
    els.saveNote.textContent = '카드를 만들지 못했어요. 다시 시도해 주세요.';
  }
}

async function shareResult() {
  try {
    const blob = await new Promise(r => buildCard().toBlob(r, 'image/png'));
    const file = new File([blob], '얼굴나이-견적-리포트.png', { type: 'image/png' });
    const base = ageFrom(overall(S.scores));
    const sel = TREATMENTS.filter(t => S.toggles[t.key]);
    const total = sel.reduce((a, t) => a + t.price, 0);
    const drop = sel.reduce((a, t) => a + t.delta, 0);
    const text = `내 외관 나이 ${base}세 · 선택 시술 시 ${Math.max(19, base - drop)}세 · 총 예상 견적 ${total}만 원`;
    if (navigator.canShare && navigator.canShare({ files: [file] })) {
      await navigator.share({ files: [file], title: '얼굴나이 랩 · 한국 시술 견적', text });
      els.saveNote.textContent = '공유 창을 열었어요.';
      return;
    }
    if (navigator.clipboard && navigator.clipboard.writeText) {
      await navigator.clipboard.writeText(location.href);
      els.saveNote.textContent = '링크를 복사했어요. 카드는 [결과 카드 저장]으로 받을 수 있어요.';
      return;
    }
    throw new Error('unsupported');
  } catch (e) {
    els.saveNote.textContent = '공유를 시작하지 못했어요. [결과 카드 저장]을 이용해 주세요.';
  }
}

/* ── 11. 흐름 ── */
function showStage(name) {
  els.stageLoad.hidden = name !== 'load';
  els.stageResult.hidden = name !== 'result';
}
function progress(p, title, sub) {
  els.loadBar.style.width = p + '%';
  if (title) els.loadTitle.textContent = title;
  if (sub) els.loadSub.textContent = sub;
}

async function analyze(img, opts = {}) {
  S.sample = !!opts.sample;
  showStage('load');
  els.loadRing.style.display = 'grid';
  progress(8, '사진을 불러오는 중…', '사진은 이 브라우저 안에서만 처리됩니다. 잠시만 기다려 주세요.');
  els.stageLoad.scrollIntoView({ behavior: 'smooth', block: 'center' });
  await tick(40);

  /* 측정은 기존과 동일하게 최대 900px 캔버스에서 (캘리브레이션 유지) */
  const canvasS = drawToSource(img, ANALYSIS_MAX);
  progress(22, '얼굴을 찾는 중…');
  await tick(20);

  let lm = null;
  try { lm = await detectLandmarks(canvasS); } catch (e) { lm = null; }

  let faceS, mode;
  if (lm) {
    faceS = faceBoxFromLandmarks(lm, canvasS.width, canvasS.height);
    mode = 'mesh';
  } else {
    faceS = detectFaceBySkin(canvasS);
    mode = 'skin';
    if (!faceS) { const err = new Error('noface'); err.code = 'noface'; throw err; }
  }
  S.mode = mode;
  S.lm = lm;
  progress(44, '부위별 결을 계산하는 중…', mode === 'skin' ? '얼굴 인식이 어려워 간이 측정으로 분석합니다.' : '');

  const A = normalizeToFace(canvasS, faceS, ANALYSIS_FACE_W, 1100, 4);
  const roisA = lm ? roisFromLandmarks(lm, A.canvas.width, A.canvas.height, A.face) : roisProportional(A.face);
  clampRois(roisA, A.canvas.width, A.canvas.height);
  const maskA = buildMeasureMask(A.canvas);

  progress(62, '피부 결·그늘을 재는 중…');
  await tick(20);
  const px = prepPixels(A.canvas);
  px.maskW = maskA.data;
  S.metrics = measure(px, roisA, A.face);
  S.scores = scoresFromMetrics(S.metrics);
  S.baseAge = ageFrom(overall(S.scores));

  /* 렌더용 캔버스 (얼굴 폭 640, 원본 해상도 유지) — 원본에서 다시 그린다 */
  const canvasR = drawToSource(img, RENDER_MAX);
  const rk = canvasR.width / canvasS.width;
  const faceR = {
    cx: faceS.cx * rk, cy: faceS.cy * rk, w: faceS.w * rk, h: faceS.h * rk,
    top: faceS.top * rk, bottom: faceS.bottom * rk, src: faceS.src
  };
  const R = normalizeToFace(canvasR, faceR, RENDER_FACE_W, RENDER_MAX, RENDER_MAX_UP);
  S.src = R.canvas;
  S.face = R.face;
  S.rois = lm ? roisFromLandmarks(lm, R.canvas.width, R.canvas.height, R.face) : roisProportional(R.face);
  clampRois(S.rois, R.canvas.width, R.canvas.height);
  progress(78, '보정 마스크를 만드는 중…');
  await tick(10);
  S.masks = buildMasks(R.canvas, R.face, lm);
  if (DEBUG) window.__faMask = S.masks.canvas;

  window.__faDebug = {
    mode, face: S.face, render: { W: R.canvas.width, H: R.canvas.height },
    rois: S.rois, metrics: S.metrics, scores: S.scores, age: S.baseAge,
    analysis: { W: A.canvas.width, H: A.canvas.height, face: A.face, rois: roisA, source: { W: canvasS.width, H: canvasS.height } }
  };

  progress(90, '외관 나이를 추정하는 중…');
  await tick(30);

  S.toggles = { eye: false, botox: false, lifting: false, tone: false };
  S.actualAge = null;
  document.getElementById('actualAge').value = '';
  S.afterCache = null; S.afterKey = '';
  S.clip = 0;
  document.querySelectorAll('.treat').forEach(b => b.setAttribute('aria-pressed', 'false'));
  els.modeChip.textContent = S.sample ? '예시 사진' : (mode === 'skin' ? '간이 측정' : '얼굴 인식');

  renderRegions(S.scores);
  updateDashboard();
  renderRoutine(S.scores);
  showStage('result');
  requestAnimationFrame(() => { drawPreview(); applyClip(); });
  setTimeout(() => els.stageResult.scrollIntoView({ behavior: 'smooth', block: 'start' }), 120);
  progress(100, '완료');
}

function showError(msg) {
  showStage('load');
  els.loadRing.style.display = 'none';
  els.loadTitle.textContent = '사진을 분석하지 못했어요';
  els.loadSub.innerHTML = msg + '<br><br>정면을 바라본 밝은 사진이면 더 정확합니다.';
  els.loadBar.style.width = '0%';
  let row = document.getElementById('retryRow');
  if (!row) {
    row = document.createElement('div');
    row.id = 'retryRow';
    row.style.cssText = 'display:flex;gap:8px;justify-content:center;margin-top:18px;flex-wrap:wrap';
    row.innerHTML = `<label class="btn btn-primary" for="fileAlbum" style="min-height:46px;padding:11px 18px;font-size:14px">다른 사진 선택</label>
      <button class="btn btn-ghost" type="button" id="btnRetrySample" style="min-height:46px;padding:11px 18px;font-size:14px">예시로 보기</button>`;
    els.loadSub.parentElement.appendChild(row);
    row.querySelector('#btnRetrySample').addEventListener('click', loadSample);
  }
  row.hidden = false;
}

async function loadSample() {
  try {
    showStage('load');
    els.loadRing.style.display = 'grid';
    const row = document.getElementById('retryRow');
    if (row) row.hidden = true;
    const res = await fetch('assets/sample.jpg', { cache: 'force-cache' });
    if (!res.ok) throw new Error('sample');
    const img = await loadImageFromBlob(await res.blob());
    await analyze(img, { sample: true });
  } catch (e) {
    showError('예시 사진을 불러오지 못했어요. 내 사진으로 시도해 주세요.');
  }
}

async function handleFile(file) {
  if (!file || S.busy) return;
  if (!/^image\//.test(file.type)) { showError('이미지 파일이 아니에요. JPG·PNG 사진을 선택해 주세요.'); return; }
  if (file.size > 25 * 1024 * 1024) { showError('사진 용량이 너무 커요. 25MB 이하 사진을 선택해 주세요.'); return; }
  S.busy = true;
  try {
    const row = document.getElementById('retryRow');
    if (row) row.hidden = true;
    const img = await loadImageFromBlob(file);
    await analyze(img);
  } catch (e) {
    if (e && e.code === 'noface') showError('사진에서 얼굴을 찾지 못했어요.');
    else showError('사진을 읽지 못했어요. 다른 사진으로 시도해 주세요.');
  } finally {
    S.busy = false;
  }
}

function setAll(on) {
  TREATMENTS.forEach(t => { S.toggles[t.key] = on; });
  document.querySelectorAll('.treat').forEach(b => b.setAttribute('aria-pressed', String(on)));
  S.afterCache = null; S.afterKey = '';
  updateDashboard();
  drawPreview();
}

/* ── 12. 이벤트 ── */
function bind() {
  const id = (x) => document.getElementById(x);
  els.stageLoad = id('stageLoad');
  els.stageResult = id('stageResult');
  els.loadTitle = id('loadTitle');
  els.loadSub = id('loadSub');
  els.loadBar = id('loadBar');
  els.loadRing = document.querySelector('.load-ring');
  els.compareFrame = id('compareFrame');
  els.cvBefore = id('cvBefore');
  els.cvAfter = id('cvAfter');
  els.compareHandle = id('compareHandle');
  els.compareRange = id('compareRange');
  els.tagLeft = document.querySelector('.compare-tag.left');
  els.tagRight = document.querySelector('.compare-tag.right');
  els.ageNow = id('ageNow');
  els.ageCare = id('ageCare');
  els.ageCareDelta = id('ageCareDelta');
  els.ageVsActual = id('ageVsActual');
  els.totalPrice = id('totalPrice');
  els.totalCount = id('totalCount');
  els.careChips = id('careChips');
  els.regions = id('regions');
  els.routineGrid = id('routineGrid');
  els.modeChip = id('modeChip');
  els.saveNote = id('saveNote');

  els.viewChip = document.createElement('span');
  els.viewChip.className = 'view-chip';
  els.viewChip.setAttribute('aria-hidden', 'true');
  els.compareFrame.appendChild(els.viewChip);

  ['fileCamera', 'fileAlbum'].forEach(x => {
    id(x).addEventListener('change', (e) => {
      const f = e.target.files && e.target.files[0];
      handleFile(f);
      e.target.value = '';
    });
  });

  id('btnSample').addEventListener('click', loadSample);

  id('treats').addEventListener('click', (e) => {
    const btn = e.target.closest('.treat');
    if (!btn) return;
    const key = btn.dataset.key;
    S.toggles[key] = !S.toggles[key];
    btn.setAttribute('aria-pressed', String(S.toggles[key]));
    S.afterCache = null; S.afterKey = '';
    updateDashboard();
    drawPreview();
    animateClip(Object.values(S.toggles).some(Boolean) ? 100 : 0);
  });

  els.compareFrame.setAttribute('role', 'button');
  els.compareFrame.setAttribute('tabindex', '0');
  els.compareFrame.setAttribute('aria-label', '사진을 눌러 시술 전과 후를 비교합니다');
  els.compareFrame.addEventListener('click', () => {
    if (!S.src) return;
    if (S.clip >= 98) { animateClip(0); return; }
    if (!Object.values(S.toggles).some(Boolean)) setAll(true);
    animateClip(100);
  });
  els.compareFrame.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); els.compareFrame.click(); }
  });

  els.compareRange.addEventListener('input', (e) => {
    S.clip = Number(e.target.value);
    applyClip();
  });

  id('btnSave').addEventListener('click', saveCard);
  id('btnShare').addEventListener('click', shareResult);
  id('btnAgain').addEventListener('click', () => id('fileAlbum').click());

  const applyActual = () => {
    const v = Number(id('actualAge').value);
    S.actualAge = (v >= 10 && v <= 99) ? Math.round(v) : null;
    renderActualAge();
  };
  id('btnActualAge').addEventListener('click', applyActual);
  id('actualAge').addEventListener('keydown', (e) => { if (e.key === 'Enter') applyActual(); });

  let rz;
  window.addEventListener('resize', () => {
    clearTimeout(rz);
    rz = setTimeout(() => { if (S.src) drawPreview(); }, 160);
  });
}

if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', bind);
else bind();
})();
