/* ─────────────────────────────────────────────────────────────
   ai-mode.js — face-quote AI 시술 시뮬레이션 (선택 기능)
   ------------------------------------------------------------------
   v33 (2026-12-10) 핵심 수정
   1) 정렬: AI가 돌려준 사진은 원본과 같은 인물·같은 장면이지만,
      모델이 다시 그리면서 "살짝 확대/이동/가로세로 늘어남"이 생긴다.
      그대로 겹치면 코·입이 반토막 나므로, 원본 캔버스와 AI 캔버스의
      그래디언트(윤곽선) 상관도를 최대로 하는 4개 값
      (가로배율·세로배율·가로이동·세로이동)을 계층 탐색으로 추정해
      AI 사진을 원본과 같은 좌표계에 워프해서 그린다.
   2) 레이어 순서: 오버레이가 z-index로 배지·핸들·중앙선 위에 올라가
      반만 잘리던 문제 수정(오버레이는 캔버스 바로 위 z-index:1).
   3) 오버레이 캔버스 크기를 원본 캔버스와 똑같이 맞춘다(비율 왜곡 0).

   기존 app.js 의 2D 보정 파이프라인은 건드리지 않는다.
   ───────────────────────────────────────────────────────────── */
(() => {
  'use strict';

  const CFG = window.FACE_QUOTE_AI || {};
  const WORKER = (CFG.workerUrl || '').replace(/\/+$/, '');
  if (!WORKER) return; // 미설정 = 완전 비활성

  const MAX_SEND_SIDE = 1024;
  const MAX_SEND_BYTES = 2_300_000; // 워커 MAX_INPUT_BYTES(2.5MB)보다 살짝 작게
  const INTENSITY = 'strong';        // 병원 전후 사례 수준으로 뚜렷하게
  let overlay = null;
  let busy = false;
  let remaining = null;
  let resetAt = null;
  let lastAI = null;                 // { img, warp, w, h } — 창 크기가 바뀌면 다시 그린다

  const $ = (sel, root = document) => root.querySelector(sel);
  const el = (tag, cls, html) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  };

  function whenReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  whenReady(() => {
    const frame = $('#compareFrame');
    const before = $('#cvBefore');
    if (!frame || !before) return;

    const ui = buildUi();
    mount(ui, frame);
    overlays(frame, before);
    refreshQuota(ui);
  });

  /* ── UI ─────────────────────────────────────────────────── */

  function buildUi() {
    const box = el('div', 'ai-box');
    box.innerHTML = `
      <div class="ai-head">
        <b>🏥 AI 시술 시뮬레이션 <span class="ai-beta">베타</span></b>
        <span class="ai-count" data-ai-count></span>
      </div>
      <p class="ai-desc">선택한 시술만 골라, 실사 느낌의 <b>가상 결과 이미지</b>를 AI로 만들어 봅니다.
        기본 미리보기(즉시·무료)는 지금처럼 브라우저 안에서만 처리되고, <b>AI 생성을 누를 때만</b> 사진이 AI 제공자에게 전송됩니다.</p>
      <label class="ai-consent">
        <input type="checkbox" data-ai-consent>
        <span>이 사진은 <b>본인</b> 또는 사용에 동의를 받은 사람의 사진입니다.</span>
      </label>
      <div class="ai-actions">
        <button type="button" class="ai-go" data-ai-go>AI로 시술 후 사진 만들기</button>
        <button type="button" class="ai-toggle" data-ai-toggle hidden>AI 결과 보기</button>
      </div>
      <p class="ai-status" data-ai-status role="status"></p>
      <p class="ai-note"><b>AI 생성 이미지</b>입니다. 시술 결과를 예측한 참고용 시뮬레이션이며 실제 시술 결과·병원 사례가 아닙니다.
        개인차·부작용은 의료기관 상담으로 확인하세요.</p>`;
    return box;
  }

  function mount(box, frame) {
    const section = frame.closest('section') || frame.parentElement;
    const anchor = section.querySelector('.compare-hint') || section.querySelector('.compare') || frame;
    anchor.insertAdjacentElement('afterend', box);
    ensureStyle();

    box.querySelector('[data-ai-go]').addEventListener('click', () => generate(box, frame));
    box.querySelector('[data-ai-toggle]').addEventListener('click', (e) => {
      const btn = e.currentTarget;
      const visible = btn.dataset.visible === '1';
      const next = !visible;
      btn.dataset.visible = next ? '1' : '0';
      btn.textContent = next ? 'AI 결과 숨기기' : 'AI 결과 보기';
      if (overlay) overlay.style.display = next ? 'block' : 'none';
      if (next) syncClipFromPreview();
    });
  }

  function overlays(frame, before) {
    overlay = el('canvas', 'ai-overlay');
    overlay.style.display = 'none';
    overlay.setAttribute('aria-hidden', 'true');
    frame.appendChild(overlay);

    // 기존 슬라이더(clip-path)를 그대로 따라간다
    const after = $('#cvAfter');
    if (after && 'MutationObserver' in window) {
      const obs = new MutationObserver(() => {
        if (overlay) overlay.style.clipPath = after.style.clipPath || '';
      });
      obs.observe(after, { attributes: true, attributeFilter: ['style'] });
    }

    // 시술 선택이 바뀌면 이전 AI 결과는 더 이상 그 조합의 결과가 아니다 → 숨긴다
    const list = $('#treatList');
    if (list) list.addEventListener('click', () => markStale(), true);

    // 창/기기 회전으로 비교 캔버스 크기가 바뀌면 같은 변환을 비율만 맞춰 다시 그린다
    if ('ResizeObserver' in window) {
      let t = null;
      const ro = new ResizeObserver(() => {
        clearTimeout(t);
        t = setTimeout(() => {
          if (!lastAI || !overlay || overlay.style.display === 'none') return;
          const b = $('#cvBefore');
          if (!b.width || !b.height) return;
          if (b.width === lastAI.w && b.height === lastAI.h) return;
          const kx = b.width / lastAI.w, ky = b.height / lastAI.h;
          lastAI.warp = {
            sx: lastAI.warp.sx * kx, sy: lastAI.warp.sy * ky,
            tx: lastAI.warp.tx * kx, ty: lastAI.warp.ty * ky
          };
          lastAI.w = b.width; lastAI.h = b.height;
          paint(lastAI.img, lastAI.warp);
        }, 180);
      });
      ro.observe(frame);
    }
  }

  function syncClipFromPreview() {
    const after = $('#cvAfter');
    if (overlay && after && after.style.clipPath) overlay.style.clipPath = after.style.clipPath;
  }

  function markStale() {
    if (!overlay || overlay.style.display === 'none') return;
    overlay.style.display = 'none';
    const btn = document.querySelector('[data-ai-toggle]');
    if (btn) { btn.dataset.visible = '0'; btn.textContent = 'AI 결과 보기'; }
    const st = document.querySelector('[data-ai-status]');
    if (st) { st.textContent = '시술 선택이 바뀌었습니다. 다시 생성하면 새 조합으로 만들어 드립니다.'; st.classList.remove('is-err'); }
  }

  function ensureStyle() {
    if (document.getElementById('ai-mode-style')) return;
    const css = `
      .ai-box{margin:16px auto 0;max-width:640px;padding:16px 16px 14px;border:1px solid var(--line);
        border-radius:16px;background:#fffaf5;text-align:left}
      .ai-box .ai-head{display:flex;align-items:center;justify-content:space-between;gap:10px}
      .ai-box .ai-head b{font-size:14.5px;letter-spacing:-.02em}
      .ai-beta{font-size:10px;font-weight:700;color:#fff;background:#a95a72;border-radius:999px;padding:2px 7px;vertical-align:2px}
      .ai-count{font-size:11.5px;color:#7a6f6a}
      .ai-desc{margin:8px 0 10px;font-size:12.5px;line-height:1.65;color:#5c5350}
      .ai-consent{display:flex;gap:8px;align-items:flex-start;font-size:12px;line-height:1.5;color:#4a4340;margin:0 0 10px}
      .ai-consent input{margin-top:2px;flex:none}
      .ai-actions{display:flex;gap:8px;flex-wrap:wrap}
      .ai-go,.ai-toggle{font:inherit;font-size:13px;font-weight:700;border-radius:999px;padding:10px 16px;cursor:pointer;border:1px solid transparent}
      .ai-go{background:#a95a72;color:#fff}
      .ai-go[disabled]{opacity:.45;cursor:not-allowed}
      .ai-toggle{background:#fff;color:#4a4340;border-color:var(--line)}
      .ai-status{margin:9px 0 0;font-size:12px;line-height:1.55;color:#7a6f6a;min-height:1em}
      .ai-status.is-err{color:#a33a3a}
      .ai-note{margin:10px 0 0;font-size:11px;line-height:1.55;color:#8b8078}
      /* v33: 캔버스 바로 위, 배지·중앙선·핸들 아래
         (.compare-frame canvas 규칙보다 명시도가 높아야 z-index가 먹는다) */
      .compare-frame .ai-overlay{position:absolute;inset:0;width:100%;height:100%;z-index:1;pointer-events:none;
        clip-path:inset(0 0 0 50%);transition:clip-path .18s}
      .ai-busy{position:absolute;inset:0;z-index:6;display:flex;align-items:center;justify-content:center;
        background:rgba(24,20,22,.45);color:#fff;font-size:12.5px;font-weight:700;letter-spacing:-.01em;
        backdrop-filter:blur(2px);text-align:center;padding:0 18px}
      .ai-busy i{width:16px;height:16px;border:2px solid rgba(255,255,255,.4);border-top-color:#fff;border-radius:50%;
        display:inline-block;margin-right:8px;animation:ai-spin .8s linear infinite}
      @keyframes ai-spin{to{transform:rotate(360deg)}}`;
    const s = el('style');
    s.id = 'ai-mode-style';
    s.textContent = css;
    document.head.appendChild(s);
  }

  /* ── 쿼터 ───────────────────────────────────────────────── */

  async function refreshQuota(box) {
    const count = box.querySelector('[data-ai-count]');
    try {
      const r = await fetch(`${WORKER}/api/quota`, { method: 'GET' });
      const d = await r.json();
      remaining = d.remaining;
      resetAt = d.resetAt;
      render(count);
    } catch (_) {
      count.textContent = '';
    }
  }

  function render(count) {
    if (!count) return;
    if (remaining == null) count.textContent = '';
    else count.textContent = remaining > 0 ? `오늘 무료 ${remaining}회 남음` : '오늘 무료 횟수 소진';
  }

  /* ── 사진 준비 ───────────────────────────────────────────── */

  // 원본 비율을 Gemini 지원 비율 중 가장 가까운 값으로 (비율이 어긋나면 모델이
  // 구도를 다시 잡아 정렬 오차가 커지므로, 프레임 비율 = 4:5 = 요청 비율로 맞춘다)
  const ASPECTS = [['1:1', 1], ['2:3', 2 / 3], ['3:2', 1.5], ['3:4', 0.75], ['4:3', 4 / 3], ['4:5', 0.8], ['5:4', 1.25], ['9:16', 9 / 16], ['16:9', 16 / 9]];
  function snapAspect(r) {
    if (!(r > 0)) return '4:5';
    let best = '4:5';
    let bestD = Infinity;
    for (const [name, v] of ASPECTS) {
      const d = Math.abs(Math.log(r / v));
      if (d < bestD) { bestD = d; best = name; }
    }
    return best;
  }

  /**
   * AI로 보낼 사진.
   * 1순위: app.js 가 들고 있는 원본 렌더 캔버스(S.src)에서 '화면에 보이는 것과 같은
   *        얼굴 크롭'을 최대 1024px로 다시 잘라 보낸다 → 진짜 모공 디테일이 전달된다.
   * 2순위: 화면 캔버스(#cvBefore) 그대로(632px 수준).
   */
  function grabPhoto(frame) {
    const before = $('#cvBefore');
    if (!before || !before.width) return null;
    if (frame.querySelector('.compare-empty') && frame.querySelector('.compare-empty').hidden === false) return null;

    const hi = typeof window.FACE_QUOTE_HIRES === 'function' ? window.FACE_QUOTE_HIRES() : null;
    let src = before, crop = null;
    if (hi && hi.src && hi.crop && hi.src.width) { src = hi.src; crop = hi.crop; }

    const sw = crop ? crop.sw : src.width;
    const sh = crop ? crop.sh : src.height;
    const side = Math.max(sw, sh);
    const k = Math.min(1.6, side > MAX_SEND_SIDE ? MAX_SEND_SIDE / side : (side < 720 ? Math.min(MAX_SEND_SIDE / side, 1.7) : 1));

    const c = document.createElement('canvas');
    c.width = Math.round(sw * k);
    c.height = Math.round(sh * k);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    if (crop) ctx.drawImage(src, crop.sx, crop.sy, crop.sw, crop.sh, 0, 0, c.width, c.height);
    else ctx.drawImage(src, 0, 0, c.width, c.height);

    let q = 0.92;
    let url = c.toDataURL('image/jpeg', q);
    while (url.length * 0.75 > MAX_SEND_BYTES && q > 0.5) {
      q -= 0.06;
      url = c.toDataURL('image/jpeg', q);
    }
    return { url, aspect: snapAspect(c.width / c.height), w: c.width, h: c.height };
  }

  function selectedTreatments() {
    return [...document.querySelectorAll('.switch[aria-pressed="true"]')]
      .map(b => b.dataset.sw)
      .filter(Boolean);
  }

  /* ── 생성 ───────────────────────────────────────────────── */

  async function generate(box, frame) {
    if (busy) return;
    const status = box.querySelector('[data-ai-status]');
    const go = box.querySelector('[data-ai-go]');
    const consent = box.querySelector('[data-ai-consent]');

    const setStatus = (msg, err) => {
      status.textContent = msg || '';
      status.classList.toggle('is-err', !!err);
    };

    if (!consent.checked) { setStatus('사진 사용 동의에 체크해 주세요.', true); consent.focus(); return; }
    const treatments = selectedTreatments();
    if (!treatments.length) { setStatus('먼저 아래 시술 목록에서 1개 이상 선택해 주세요.', true); return; }
    const photo = grabPhoto(frame);
    if (!photo) { setStatus('먼저 사진을 올려 주세요.', true); return; }
    if (remaining === 0) { setStatus('오늘 무료 AI 시뮬레이션을 모두 사용했습니다. 내일 다시 시도해 주세요.', true); return; }

    busy = true;
    go.disabled = true;
    const veil = el('div', 'ai-busy', '<span><i></i>AI가 시술 후 사진을 만드는 중…</span>');
    frame.appendChild(veil);
    const t0 = Date.now();
    const timer = setInterval(() => {
      veil.innerHTML = `<span><i></i>AI가 시술 후 사진을 만드는 중… ${Math.round((Date.now() - t0) / 1000)}초</span>`;
    }, 1000);
    setStatus('보통 10~30초 걸립니다. 창을 닫지 마세요.');

    try {
      const res = await fetch(`${WORKER}/api/simulate`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ image: photo.url, mime: 'image/jpeg', treatments, intensity: INTENSITY, aspectRatio: photo.aspect, consent: true })
      });
      const data = await res.json();

      if (!res.ok || !data.ok) {
        if (typeof data.remaining === 'number') { remaining = data.remaining; render(box.querySelector('[data-ai-count]')); }
        setStatus(data.message || 'AI 생성에 실패했습니다.', true);
        return;
      }

      setStatus('원본 사진과 같은 위치로 정렬하는 중…');
      const fit = await showResult(data.image);
      remaining = data.meta && typeof data.meta.remaining === 'number' ? data.meta.remaining : remaining;
      render(box.querySelector('[data-ai-count]'));

      const btn = box.querySelector('[data-ai-toggle]');
      btn.hidden = false;
      btn.dataset.visible = '1';
      btn.textContent = 'AI 결과 숨기기';
      syncClipFromPreview();
      overlay.style.display = 'block';
      const alignTxt = fit && fit.ok
        ? `정렬 보정 ${fit.scaleTxt}`
        : '';
      setStatus(`완료 · ${Math.round((Date.now() - t0) / 1000)}초 · ${treatments.length}개 시술 반영${alignTxt ? ' · ' + alignTxt : ''}. 막대를 밀어 원본과 비교해 보세요. (AI 생성 이미지)`);
    } catch (err) {
      setStatus('네트워크 오류로 AI 생성에 실패했습니다.', true);
    } finally {
      clearInterval(timer);
      veil.remove();
      busy = false;
      go.disabled = false;
    }
  }

  /* ─────────────────────────────────────────────────────────
     정렬 엔진 (v33)
     AI 사진(u,v) → 원본 캔버스(X,Y) :  X = sx·u + tx,  Y = sy·v + ty
     그래디언트 크기 맵의 가중 NCC를 최대로 하는 4개 값을
     계층(72→144→288→full) 좌표하강으로 찾는다.
     ───────────────────────────────────────────────────────── */

  const grayCache = new Map();

  function toGray(src, w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = 'high';
    x.drawImage(src, 0, 0, w, h);
    const d = x.getImageData(0, 0, w, h).data;
    const g = new Float32Array(w * h);
    for (let i = 0, p = 0; i < g.length; i++, p += 4) {
      g[i] = (d[p] * 0.299 + d[p + 1] * 0.587 + d[p + 2] * 0.114) * (1 / 255);
    }
    return g;
  }

  function gradMag(g, w, h) {
    const out = new Float32Array(w * h);
    for (let y = 1; y < h - 1; y++) {
      const r0 = (y - 1) * w, r1 = y * w, r2 = (y + 1) * w;
      for (let x = 1; x < w - 1; x++) {
        const gx = (g[r0 + x + 1] + 2 * g[r1 + x + 1] + g[r2 + x + 1]) - (g[r0 + x - 1] + 2 * g[r1 + x - 1] + g[r2 + x - 1]);
        const gy = (g[r2 + x - 1] + 2 * g[r2 + x] + g[r2 + x + 1]) - (g[r0 + x - 1] + 2 * g[r0 + x] + g[r0 + x + 1]);
        out[r1 + x] = Math.sqrt(gx * gx + gy * gy);
      }
    }
    let s = 0;
    for (let i = 0; i < out.length; i++) s += out[i];
    const m = s / out.length || 1;
    for (let i = 0; i < out.length; i++) out[i] *= 1 / m;
    return out;
  }

  function makeLevel(before, lw) {
    lw = Math.max(32, Math.round(lw));
    const BW = before.width, BH = before.height;
    const lh = Math.max(16, Math.round(lw * BH / BW));
    const key = `${BW}x${BH}@${lw}`;
    let L = grayCache.get(key);
    if (L) return L;
    const dst = gradMag(toGray(before, lw, lh), lw, lh);
    const X = new Float32Array(lw), Y = new Float32Array(lh), wb = new Float32Array(lw * lh);
    const cx = (lw - 1) / 2, cy = (lh - 1) / 2;
    for (let x = 0; x < lw; x++) X[x] = x * (BW / lw);
    for (let y = 0; y < lh; y++) Y[y] = y * (BH / lh);
    for (let y = 0; y < lh; y++) {
      const dy = (y - cy) / (lh * 0.68);
      for (let x = 0; x < lw; x++) {
        const dx = (x - cx) / (lw * 0.62);
        const rr = Math.sqrt(dx * dx + dy * dy);
        wb[y * lw + x] = Math.min(1, Math.max(0.18, 1.35 - rr));
      }
    }
    L = { lw, lh, dst, X, Y, wb };
    grayCache.set(key, L);
    return L;
  }

  function score(L, AG, agw, agh, AW, AH, sx, sy, tx, ty) {
    const { lw, lh, dst, wb, X, Y } = L;
    const ax = agw / AW, ay = agh / AH;
    let W = 0, Sd = 0, Ss = 0, Sdd = 0, Sss = 0, Sds = 0;
    for (let y = 1; y < lh - 1; y++) {
      const v = (Y[y] - ty) / sy;
      if (!(v > 1 && v < AH - 2)) continue;
      const gy = v * ay;
      const iy = gy | 0;
      const fy = gy - iy;
      const rowA = iy * agw, rowB = rowA + agw;
      const dRow = y * lw;
      for (let x = 1; x < lw - 1; x++) {
        const u = (X[x] - tx) / sx;
        if (!(u > 1 && u < AW - 2)) continue;
        const gx = u * ax;
        const ix = gx | 0;
        const fx = gx - ix;
        const s = (AG[rowA + ix] * (1 - fx) + AG[rowA + ix + 1] * fx) * (1 - fy)
                + (AG[rowB + ix] * (1 - fx) + AG[rowB + ix + 1] * fx) * fy;
        const k = dRow + x;
        const w = wb[k], d = dst[k];
        W += w; Sd += w * d; Ss += w * s;
        Sdd += w * d * d; Sss += w * s * s; Sds += w * d * s;
      }
    }
    if (W < lw * lh * 0.18) return -1;
    const num = Sds - Sd * Ss / W;
    const den = Math.sqrt(Math.max(1e-12, (Sdd - Sd * Sd / W) * (Sss - Ss * Ss / W)));
    return num / den;
  }

  /** 좌표하강 (params: 건드릴 인덱스 배열) */
  function descend(L, ctx, p, rel, steps, sweeps, params) {
    const scoreWith = (q) => score(L, ctx.AG, ctx.agw, ctx.agh, ctx.AW, ctx.AH, q[0], q[1], q[2], q[3]);
    let sc = scoreWith(p);
    for (let s = 0; s < sweeps; s++) {
      let moved = false;
      for (const i of params) {
        const base = p[i];
        const rng = rel * (i < 2 ? Math.abs(base) : ctx.BW * 0.5);
        let bestV = base, bestS = sc;
        for (let k = -steps; k <= steps; k++) {
          if (!k) continue;
          const q = p.slice();
          q[i] = base + rng * k / steps;
          const v = scoreWith(q);
          if (v > bestS) { bestS = v; bestV = q[i]; }
        }
        if (bestV !== base) { p[i] = bestV; sc = bestS; moved = true; }
      }
      if (!moved) break;
    }
    return { p, sc };
  }

  function estimateWarp(img, before) {
    const BW = before.width, BH = before.height;
    const AW = img.naturalWidth || img.width;
    const AH = img.naturalHeight || img.height;
    if (!BW || !BH || !AW || !AH) return null;

    const agw = 480;
    const agh = Math.max(64, Math.round(agw * AH / AW));
    const AG = gradMag(toGray(img, agw, agh), agw, agh);
    const ctx = { AG, agw, agh, AW, AH, BW, BH };

    const sx0 = BW / AW, sy0 = BH / AH;
    const Lc = makeLevel(before, 72);

    // 1) 배율 격자 탐색 (이동은 중앙 정렬 가정)
    let best = null, bestS = -2;
    for (let kx = -6; kx <= 6; kx++) {
      const sx = sx0 * (1 + 0.045 * kx);
      for (let ky = -6; ky <= 6; ky++) {
        const sy = sy0 * (1 + 0.045 * ky);
        const s = score(Lc, AG, agw, agh, AW, AH, sx, sy, (BW - sx * AW) / 2, (BH - sy * AH) / 2);
        if (s > bestS) { bestS = s; best = [sx, sy, (BW - sx * AW) / 2, (BH - sy * AH) / 2]; }
      }
    }
    if (!best) return null;

    // 2) 계층 좌표하강
    let p = best, sc = bestS;
    for (const [lw, rel, steps, sweeps, params] of [
      [72, 0.05, 6, 3, [0, 1, 2, 3]],
      [144, 0.02, 5, 3, [0, 1, 2, 3]],
      [288, 0.008, 5, 3, [0, 1, 2, 3]],
      [Math.min(BW, 640), 0.004, 5, 2, [2, 3]]
    ]) {
      const r = descend(makeLevel(before, lw), ctx, p, rel, steps, sweeps, params);
      p = r.p; sc = r.sc;
    }

    const sane = p[0] > sx0 * 0.55 && p[0] < sx0 * 1.8 && p[1] > sy0 * 0.55 && p[1] < sy0 * 1.8
      && Math.abs(p[2]) < BW * 0.6 && Math.abs(p[3]) < BH * 0.6;
    if (!sane || !(sc > 0.12)) {
      return { sx: sx0, sy: sy0, tx: 0, ty: 0, score: sc, ok: false };
    }
    return { sx: p[0], sy: p[1], tx: p[2], ty: p[3], score: sc, ok: true };
  }

  function paint(img, warp) {
    const before = $('#cvBefore');
    if (!before || !overlay) return;
    if (overlay.width !== before.width || overlay.height !== before.height) {
      overlay.width = before.width;
      overlay.height = before.height;
    }
    const W = overlay.width, H = overlay.height;

    // 1) 같은 크기의 오프스크린에 그린다(색 보정을 픽셀 단위로 적용하기 위해)
    const buf = document.createElement('canvas');
    buf.width = W; buf.height = H;
    const bx = buf.getContext('2d', { willReadFrequently: true });
    bx.imageSmoothingEnabled = true;
    bx.imageSmoothingQuality = 'high';

    const cx = W / 2, cy = H / 2;
    // 가장자리 여백 방지: 정렬본을 중심 기준 1.12배로 한 번 깔고 그 위에 정렬본을 그린다
    const k = 1.12;
    bx.setTransform(warp.sx * k, 0, 0, warp.sy * k, cx + (warp.tx - cx) * k, cy + (warp.ty - cy) * k);
    bx.drawImage(img, 0, 0);
    bx.setTransform(warp.sx, 0, 0, warp.sy, warp.tx, warp.ty);
    bx.drawImage(img, 0, 0);
    bx.setTransform(1, 0, 0, 1, 0, 0);

    // 2) 색 맞춤: 밝기·색온도는 배경·옷 기준으로, 색기는 원본 쪽으로 조금 당긴다
    try { toneMatch(buf, before); } catch (_) { /* 실패하면 원본 그대로 */ }
    try { chromaLock(buf, before, 0.32); } catch (_) { }

    const ctx = overlay.getContext('2d');
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, W, H);
    ctx.drawImage(buf, 0, 0);
  }

  /* v33 — 톤 맞춤
     AI 결과는 시술과 무관하게 사진 전체가 밝아지거나 노래지는 경우가 있다(모델 특성).
     그대로 겹치면 슬라이더 경계에서 피부가 갑자기 밝아져 '합성 티'가 난다.
     → 피부가 아닌 영역(옷·벽·머리·배경)만 쌩으로 보고 채널별 gain/offset을 구해 전체에 적용.
       피부의 상대적 변화(톤업 시술 효과)는 그대로 남는다. */
  function isSkin(r, g, b) {
    const mx = Math.max(r, g, b), mn = Math.min(r, g, b);
    if (r > 95 && g > 40 && b > 20 && mx - mn > 15 && r - g > 12 && r > b) return true;
    if (r > 150 && g > 110 && b > 90 && mx - mn > 8 && r > g && g > b - 4) return true;
    if (r > 55 && r <= 150 && r >= g && g >= b - 6 && r - b > 12) return true;
    return false;
  }

  /* v33 — 색기 잠금
     모델이 '시술과 무관하게' 볼에 붉은 기를 더하거나 입술을 진하게 만드는 경우가 있다.
     밝기(윤곽·주름·모공 변화)는 AI 것을 그대로 두고, 색기(Cb/Cr)만 원본 쪽으로 w만큼 당긴다.
     → 같은 조명에서 찍은 전후 사진처럼 보이고, 톤업 시술의 밝기 변화는 살아남는다. */
  function chromaLock(buf, before, w) {
    const W = buf.width, H = buf.height;
    const ctxA = buf.getContext('2d', { willReadFrequently: true });
    const ia = ctxA.getImageData(0, 0, W, H);
    const da = ia.data;
    const ctxB = before.getContext('2d', { willReadFrequently: true });
    const db = ctxB.getImageData(0, 0, W, H).data;
    const keep = 1 - w;
    for (let p = 0; p < da.length; p += 4) {
      if (da[p + 3] < 8) continue;
      const ar = da[p], ag = da[p + 1], ab = da[p + 2];
      const br = db[p], bg = db[p + 1], bb = db[p + 2];
      const ya = 0.299 * ar + 0.587 * ag + 0.114 * ab;
      const cba = -0.168736 * ar - 0.331264 * ag + 0.5 * ab;
      const cra = 0.5 * ar - 0.418688 * ag - 0.081312 * ab;
      const yb = 0.299 * br + 0.587 * bg + 0.114 * bb; // eslint-disable-line no-unused-vars
      const cbb = -0.168736 * br - 0.331264 * bg + 0.5 * bb;
      const crb = 0.5 * br - 0.418688 * bg - 0.081312 * bb;
      const cb = keep * cba + w * cbb;
      const cr = keep * cra + w * crb;
      da[p] = ya + 1.402 * cr;
      da[p + 1] = ya - 0.344136 * cb - 0.714136 * cr;
      da[p + 2] = ya + 1.772 * cb;
    }
    ctxA.putImageData(ia, 0, 0);
  }

  function rgbSample(src, w, h) {
    const c = document.createElement('canvas');
    c.width = w; c.height = h;
    const x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingEnabled = true;
    x.imageSmoothingQuality = 'high';
    x.drawImage(src, 0, 0, w, h);
    return x.getImageData(0, 0, w, h).data;
  }

  function toneMatch(buf, before) {
    const w = 96, h = Math.max(48, Math.round(96 * buf.height / buf.width));
    const A = rgbSample(buf, w, h);
    const B = rgbSample(before, w, h);
    const n = w * h;
    let cnt = 0;
    const mean = [[0, 0], [0, 0], [0, 0]];
    let sa = [0, 0, 0], sb = [0, 0, 0], s2a = [0, 0, 0], s2b = [0, 0, 0];
    for (let i = 0, p = 0; i < n; i++, p += 4) {
      const ar = A[p], ag = A[p + 1], ab = A[p + 2];
      const br = B[p], bg = B[p + 1], bb = B[p + 2];
      if (isSkin(ar, ag, ab) || isSkin(br, bg, bb)) continue;
      // 아주 어둡거나 아주 밝은 픽셀(그림자·하이라이트)은 제외
      const la = (ar + ag + ab) / 3, lb = (br + bg + bb) / 3;
      if (la < 22 || lb < 22 || la > 238 || lb > 238) continue;
      cnt++;
      sa[0] += ar; sa[1] += ag; sa[2] += ab;
      sb[0] += br; sb[1] += bg; sb[2] += bb;
      s2a[0] += ar * ar; s2a[1] += ag * ag; s2a[2] += ab * ab;
      s2b[0] += br * br; s2b[1] += bg * bg; s2b[2] += bb * bb;
    }
    if (cnt < n * 0.08) return; // 배경이 거의 없으면 건드리지 않는다
    const gain = [1, 1, 1], off = [0, 0, 0];
    let need = false;
    for (let c = 0; c < 3; c++) {
      const ma = sa[c] / cnt, mb = sb[c] / cnt;
      const va = Math.sqrt(Math.max(1, s2a[c] / cnt - ma * ma));
      const vb = Math.sqrt(Math.max(1, s2b[c] / cnt - mb * mb));
      let g = vb / va;
      g = Math.min(1.35, Math.max(0.78, g));
      const o = mb - g * ma;
      gain[c] = g; off[c] = Math.max(-40, Math.min(40, o));
      if (Math.abs(g - 1) > 0.015 || Math.abs(off[c]) > 3) need = true;
    }
    if (!need) return;

    const ctx = buf.getContext('2d', { willReadFrequently: true });
    const img = ctx.getImageData(0, 0, buf.width, buf.height);
    const d = img.data;
    const lut = [0, 1, 2].map(c => {
      const t = new Uint8ClampedArray(256);
      for (let v = 0; v < 256; v++) t[v] = v * gain[c] + off[c];
      return t;
    });
    for (let p = 0; p < d.length; p += 4) {
      d[p] = lut[0][d[p]];
      d[p + 1] = lut[1][d[p + 1]];
      d[p + 2] = lut[2][d[p + 2]];
    }
    ctx.putImageData(img, 0, 0);
  }

  function loadImage(src) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => resolve(img);
      img.onerror = reject;
      img.src = src;
    });
  }

  async function showResult(dataUrl) {
    const img = await loadImage(dataUrl);
    const before = $('#cvBefore');
    const t0 = performance.now();
    let warp = null;
    try {
      warp = estimateWarp(img, before);
    } catch (e) {
      warp = null;
    }
    if (!warp) {
      warp = { sx: before.width / (img.naturalWidth || img.width), sy: before.height / (img.naturalHeight || img.height), tx: 0, ty: 0, ok: false };
    }
    paint(img, warp);
    lastAI = { img, warp, w: overlay.width, h: overlay.height };
    const pct = (v) => (Math.abs(v - 1) < 0.02 ? '±0%' : `${v > 1 ? '+' : ''}${Math.round((v - 1) * 100)}%`);
    const out = {
      ok: !!warp.ok,
      score: warp.score,
      ms: Math.round(performance.now() - t0),
      scaleTxt: warp.ok ? `가로 ${pct(warp.sx / (before.width / (img.naturalWidth || img.width)))} · 세로 ${pct(warp.sy / (before.height / (img.naturalHeight || img.height)))}` : ''
    };
    window.__fqAlign = { ...out, warp };
    return out;
  }
})();
