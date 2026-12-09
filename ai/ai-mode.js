/* ─────────────────────────────────────────────────────────────
   ai-mode.js — face-quote AI 시술 시뮬레이션 (선택 기능)
   ------------------------------------------------------------------
   이 파일은 기존 app.js 를 전혀 수정하지 않는다.
   - 결과는 #compareFrame 위에 "별도 캔버스"로 얹고, 기존 비교 슬라이더
     (#cvAfter 의 clip-path)를 그대로 따라간다. → 2D 보정 파이프라인 무손상.
   - window.FACE_QUOTE_AI.workerUrl 이 비어 있으면 아무 일도 하지 않는다.
     (라이브 사이트에 스크립트만 넣어두고 주소는 나중에 채우는 안전한 방식)

   사용:
     <script>window.FACE_QUOTE_AI={workerUrl:'https://face-quote-ai.xxx.workers.dev'};</script>
     <script src="ai-mode.js" defer></script>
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
    });
  }

  function overlays(frame, before) {
    overlay = el('canvas', 'ai-overlay');
    overlay.style.display = 'none';
    frame.appendChild(overlay);

    // 기존 슬라이더(clip-path)를 그대로 따라간다
    const after = $('#cvAfter');
    if (after && 'MutationObserver' in window) {
      const obs = new MutationObserver(() => {
        overlay.style.clipPath = after.style.clipPath || '';
      });
      obs.observe(after, { attributes: true, attributeFilter: ['style'] });
    }

    // 시술 선택이 바뀌면 이전 AI 결과는 더 이상 그 조합의 결과가 아니다 → 숨긴다
    const list = $('#treatList');
    if (list) {
      list.addEventListener('click', () => markStale(), true);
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
      .ai-overlay{position:absolute;inset:0;width:100%;height:100%;z-index:2;pointer-events:none;
        clip-path:inset(0 0 0 50%);transition:clip-path .18s}
      .ai-busy{position:absolute;inset:0;z-index:4;display:flex;align-items:center;justify-content:center;
        background:rgba(24,20,22,.45);color:#fff;font-size:12.5px;font-weight:700;letter-spacing:-.01em;
        backdrop-filter:blur(2px)}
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

  // 원본 비율을 Gemini 지원 비율 중 가장 가까운 값으로 (1:1 고정으로 잘리지 않게)
  const ASPECTS = [['1:1', 1], ['2:3', 2 / 3], ['3:2', 1.5], ['3:4', 0.75], ['4:3', 4 / 3], ['4:5', 0.8], ['5:4', 1.25], ['9:16', 9 / 16], ['16:9', 16 / 9]];
  function snapAspect(r) {
    if (!(r > 0)) return '3:4';
    let best = '3:4';
    let bestD = Infinity;
    for (const [name, v] of ASPECTS) {
      const d = Math.abs(Math.log(r / v));
      if (d < bestD) { bestD = d; best = name; }
    }
    return best;
  }

  function grabPhoto(frame) {
    const before = $('#cvBefore');
    if (!before || !before.width || frame.querySelector('.compare-empty')?.hidden === false) return null;
    if (!before.width) return null;

    const side = Math.max(before.width, before.height);
    const k = side > MAX_SEND_SIDE ? MAX_SEND_SIDE / side : 1;
    const c = document.createElement('canvas');
    c.width = Math.round(before.width * k);
    c.height = Math.round(before.height * k);
    const ctx = c.getContext('2d');
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(before, 0, 0, c.width, c.height);

    let q = 0.9;
    let url = c.toDataURL('image/jpeg', q);
    while (url.length * 0.75 > MAX_SEND_BYTES && q > 0.5) {
      q -= 0.1;
      url = c.toDataURL('image/jpeg', q);
    }
    return { url, aspect: snapAspect(c.width / c.height) };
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
    const veil = el('div', 'ai-busy', '<i></i>AI가 시술 후 사진을 만드는 중…');
    frame.appendChild(veil);
    const t0 = Date.now();
    const timer = setInterval(() => {
      veil.innerHTML = `<i></i>AI가 시술 후 사진을 만드는 중… ${Math.round((Date.now() - t0) / 1000)}초`;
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

      await showResult(data.image);
      remaining = data.meta && typeof data.meta.remaining === 'number' ? data.meta.remaining : remaining;
      render(box.querySelector('[data-ai-count]'));

      const btn = box.querySelector('[data-ai-toggle]');
      btn.hidden = false;
      btn.dataset.visible = '1';
      btn.textContent = 'AI 결과 숨기기';
      syncClipFromPreview();
      overlay.style.display = 'block';
      setStatus(`완료 · ${Math.round((Date.now() - t0) / 1000)}초 · ${treatments.length}개 시술 반영. 막대를 밀어 원본과 비교해 보세요. (AI 생성 이미지)`);
    } catch (err) {
      setStatus('네트워크 오류로 AI 생성에 실패했습니다.', true);
    } finally {
      clearInterval(timer);
      veil.remove();
      busy = false;
      go.disabled = false;
    }
  }

  function showResult(dataUrl) {
    return new Promise((resolve, reject) => {
      const img = new Image();
      img.onload = () => {
        overlay.width = img.naturalWidth;
        overlay.height = img.naturalHeight;
        overlay.getContext('2d').drawImage(img, 0, 0);
        resolve();
      };
      img.onerror = reject;
      img.src = dataUrl;
    });
  }
})();
