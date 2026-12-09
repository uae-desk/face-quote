/* ─────────────────────────────────────────────────────────────
   ai/vision.js — v29 'AI 정밀 분석' 패널 (Gemini 비전 관찰)
   ------------------------------------------------------------------
   app.js 는 손대지 않는다. 결과 화면(#stageResult)이 열린 것을 감지해
   대시보드 아래에 카드 하나를 끼워 넣고, 그 카드에서만 워커(/api/analyze)를
   호출한다.

   - 내 사진: 동의 체크 후 호출. 하루 3회(서버 카운터) · 전체 50회 상한.
   - 예시 사진: 미리 뽑아 둔 assets/ai-sample.json 을 그대로 보여 준다(비용 0).
   - 한도 소진·실패: 위의 브라우저 분석 결과를 그대로 쓰라고 안내한다(폴백).
   - 응답은 서버에서 스키마 검증·금지어 필터를 거친 JSON 이다. 여기서는
     textContent 로만 그린다(모델 출력은 HTML 이 아니다).
   ───────────────────────────────────────────────────────────── */
(() => {
  'use strict';

  const CFG = window.FACE_QUOTE_AI || {};
  const WORKER = (CFG.workerUrl || '').replace(/\/+$/, '');
  if (!WORKER) return;

  const MAX_SIDE = 640;
  const MAX_BYTES = 300_000;

  const AREA_NAME = {
    eye: '눈밑', wrinkle: '이마·미간·눈가', cheek: '팔자·중안부', jaw: '턱선·이중턱',
    pore: '모공·피부결', tone: '색소·톤', redness: '홍조·장벽'
  };
  const TX_NAME = {
    eye_fat: '눈밑지방재배치', eye_filler: '눈밑 필러', eye_rejuran: '리쥬란 아이', botox3: '주름 보톡스',
    shurink: '슈링크', ulthera: '울쎄라', inmode: '인모드', thread: '실리프팅',
    filler_naso: '팔자 필러', juvelook: '쥬베룩', pico: '피코토닝', potenza: '포텐자',
    rejuran: '리쥬란 힐러', skintox: '스킨보톡스'
  };

  let remaining = null;
  let busy = false;
  let runId = 0;
  let box = null;

  const $ = (s, r = document) => r.querySelector(s);
  const el = (tag, cls, html) => {
    const n = document.createElement(tag);
    if (cls) n.className = cls;
    if (html != null) n.innerHTML = html;
    return n;
  };
  const esc = (s) => String(s == null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

  function whenReady(fn) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', fn, { once: true });
    else fn();
  }

  whenReady(() => {
    const stage = $('#stageResult');
    if (!stage) return;
    mount(stage);
    new MutationObserver(() => {
      if (!stage.hidden) onResult();
    }).observe(stage, { attributes: true, attributeFilter: ['hidden'] });
    if (!stage.hidden) onResult();
    refreshQuota();
  });

  /* ── 카드 뼈대 ──────────────────────────────────────────── */

  function mount(stage) {
    const wrap = stage.querySelector('.wrap') || stage;
    const anchor = wrap.querySelector('.dash-note');
    box = el('section', 'panel av-panel', `
      <div class="panel-head">
        <h3>🔬 AI 정밀 분석 <small class="head-note">Gemini 비전 · 사진 실측</small></h3>
        <span class="av-count" data-av-count></span>
      </div>
      <p class="av-lede">사진을 <b>AI가 직접 보고</b> 부위별로 무엇이 보이는지 적습니다. 위 차트의 픽셀 계산과 별개로, 7개 부위의 <b>관찰 문장 · 외관 나이 · 맞춤 시술</b>을 받습니다.</p>
      <div class="av-consent" data-av-consent-row>
        <label class="av-check">
          <input type="checkbox" data-av-consent>
          <span>이 사진은 <b>본인</b> 또는 사용에 동의를 받은 사람의 사진이고, AI 분석을 위해 <b>Google Gemini</b>로 전송되는 것에 동의합니다.</span>
        </label>
        <button type="button" class="av-go" data-av-go>AI 정밀 분석 받기</button>
      </div>
      <p class="av-status" data-av-status role="status"></p>
      <div class="av-result" data-av-result></div>
      <p class="av-note"><b>참고 정보입니다.</b> AI가 사진에서 겉으로 보이는 특징만 정리한 것이며, 의료기관·의사의 진료나 의학적 진단이 아닙니다. 시술 적합성·부작용은 상담으로 확인하세요. 사진은 분석 응답을 만든 뒤 저희 쪽에 저장하지 않습니다.</p>`);
    if (anchor) anchor.insertAdjacentElement('afterend', box);
    else wrap.appendChild(box);

    box.querySelector('[data-av-go]').addEventListener('click', () => analyzePhoto());
    ensureStyle();
  }

  function ensureStyle() {
    if (document.getElementById('av-style')) return;
    const s = el('style');
    s.id = 'av-style';
    s.textContent = `
      .av-panel{margin-top:16px}
      .av-count{font-size:11.5px;color:var(--muted-2)}
      .av-lede{margin:6px 0 12px;font-size:12.8px;line-height:1.7;color:#5c5350}
      .av-consent{display:flex;gap:10px;flex-wrap:wrap;align-items:flex-start}
      .av-check{display:flex;gap:8px;align-items:flex-start;font-size:12px;line-height:1.55;color:#4a4340;flex:1 1 260px}
      .av-check input{margin-top:2px;flex:none}
      .av-go{font:inherit;font-size:13px;font-weight:800;border-radius:999px;padding:11px 18px;cursor:pointer;
        border:1px solid transparent;background:#a95a72;color:#fff;white-space:nowrap}
      .av-go[disabled]{opacity:.45;cursor:not-allowed}
      .av-status{margin:10px 0 0;font-size:12px;line-height:1.6;color:#7a6f6a;min-height:1em}
      .av-status.is-err{color:#a33a3a}
      .av-result{margin-top:4px}
      .av-result:empty{display:none}
      .av-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap;margin:14px 0 8px}
      .av-age{font-size:13px;font-weight:800;color:#1d1a1c}
      .av-age em{font-style:normal;color:#a95a72;font-size:18px;margin-left:2px}
      .av-badge{font-size:10px;font-weight:800;color:#6d6569;border:1px solid var(--line-2);border-radius:999px;padding:3px 8px;background:#fdfaf6}
      .av-summary{margin:0 0 12px;font-size:12.8px;line-height:1.75;color:#3a3438;background:#fdfaf5;border:1px solid var(--line);border-radius:12px;padding:11px 13px}
      .av-area{border:1px solid var(--line);border-radius:13px;padding:12px 13px;margin:0 0 10px;background:#fffdfa}
      .av-area-top{display:flex;align-items:baseline;gap:8px;margin-bottom:6px}
      .av-area-top b{font-size:13px;letter-spacing:-.02em}
      .av-score{margin-left:auto;font-size:12px;font-weight:800;color:#6d6569}
      .av-bar{height:5px;border-radius:3px;background:#efe6de;overflow:hidden;margin:0 0 8px}
      .av-bar i{display:block;height:100%;border-radius:3px;background:linear-gradient(90deg,#e7b58f,#c98095)}
      .av-obs{margin:0 0 8px;font-size:12.4px;line-height:1.72;color:#3a3438}
      .av-sigs{display:flex;flex-wrap:wrap;gap:5px;margin:0 0 8px;padding:0;list-style:none}
      .av-sigs li{font-size:10.5px;color:#5c5350;background:#f6efe8;border-radius:999px;padding:4px 9px}
      .av-sigs b{font-weight:800;color:#8a5567}
      .av-tx{display:flex;flex-wrap:wrap;gap:6px}
      .av-tx button{font:inherit;font-size:10.8px;font-weight:700;color:#4a4340;background:#fff;border:1px solid var(--line-2);
        border-radius:999px;padding:5px 10px;cursor:pointer}
      .av-tx button:hover{border-color:var(--rose);color:var(--rose)}
      .av-tx button i{font-style:normal;color:#a95a72;margin-left:3px}
      .av-lists{display:grid;gap:10px;margin-top:12px}
      .av-lists h4{margin:0 0 5px;font-size:12px;letter-spacing:-.02em}
      .av-lists ul{margin:0;padding-left:16px;font-size:12px;line-height:1.7;color:#4a4340}
      .av-lists .off h4{color:#8a5567}
      @media(min-width:760px){ .av-lists{grid-template-columns:1fr 1fr} }
    `;
    document.head.appendChild(s);
  }

  /* ── 화면 상태 ──────────────────────────────────────────── */

  function onResult() {
    if (!box || busy) return;
    runId++;
    const result = box.querySelector('[data-av-result]');
    result.innerHTML = '';
    const status = box.querySelector('[data-av-status]');
    status.textContent = '';
    status.classList.remove('is-err');

    const chip = $('#modeChip');
    const isSample = !!chip && /예시/.test(chip.textContent || '');
    const consentRow = box.querySelector('[data-av-consent-row]');
    box.dataset.mode = isSample ? 'sample' : 'photo';
    consentRow.hidden = isSample;

    if (isSample) {
      status.textContent = '예시 사진용 분석을 불러오는 중…';
      loadSampleAnalysis(runId);
    } else {
      status.textContent = '동의에 체크하고 버튼을 누르면 5~15초 걸립니다. 사진은 이때 한 번만 전송됩니다.';
      refreshQuota();
    }
  }

  function setStatus(msg, err) {
    if (!box) return;
    const s = box.querySelector('[data-av-status]');
    s.textContent = msg || '';
    s.classList.toggle('is-err', !!err);
  }

  async function refreshQuota() {
    const c = box && box.querySelector('[data-av-count]');
    if (!c) return;
    try {
      const r = await fetch(`${WORKER}/api/quota`, { method: 'GET' });
      const d = await r.json();
      if (typeof d.analyzeRemaining === 'number') {
        remaining = d.analyzeRemaining;
        c.textContent = remaining > 0 ? `오늘 AI 분석 ${remaining}회 남음` : '오늘 AI 분석 횟수 소진';
      }
    } catch (_) { c.textContent = ''; }
  }

  /* ── 예시 사진: 캐시된 실제 AI 분석 ─────────────────────── */

  async function loadSampleAnalysis(id) {
    try {
      const r = await fetch('assets/ai-sample.json', { cache: 'force-cache' });
      if (!r.ok) throw new Error('cache');
      const d = await r.json();
      if (id !== runId || !d || !d.analysis) return;
      setStatus('');
      render(d.analysis, { sample: true });
    } catch (_) {
      if (id === runId) setStatus('예시 분석을 불러오지 못했습니다. 내 사진으로 AI 정밀 분석을 받아 볼 수 있습니다.', true);
    }
  }

  /* ── 내 사진: 실제 호출 ─────────────────────────────────── */

  function grabPhoto() {
    const before = $('#cvBefore');
    if (!before || !before.width) return null;
    const side = Math.max(before.width, before.height);
    const k = side > MAX_SIDE ? MAX_SIDE / side : 1;
    const c = document.createElement('canvas');
    c.width = Math.round(before.width * k);
    c.height = Math.round(before.height * k);
    const x = c.getContext('2d');
    x.imageSmoothingQuality = 'high';
    x.drawImage(before, 0, 0, c.width, c.height);
    let q = 0.86;
    let url = c.toDataURL('image/jpeg', q);
    while (url.length * 0.75 > MAX_BYTES && q > 0.5) {
      q -= 0.08;
      url = c.toDataURL('image/jpeg', q);
    }
    return url;
  }

  function localScores() {
    const chips = document.querySelectorAll('#dxList .dx[data-key]');
    const out = {};
    chips.forEach(li => {
      const v = Number((li.querySelector('.dx-score b') || {}).textContent);
      if (li.dataset.key && Number.isFinite(v)) out[li.dataset.key] = v;
    });
    return Object.keys(out).length ? out : null;
  }

  function localAge() {
    const v = Number((($('#ageNow') || {}).textContent || '').trim());
    return Number.isFinite(v) && v > 0 ? Math.round(v) : undefined;
  }

  async function analyzePhoto() {
    if (busy || !box) return;
    const consent = box.querySelector('[data-av-consent]');
    if (!consent.checked) { setStatus('사진 사용 동의에 체크해 주세요.', true); consent.focus(); return; }
    const image = grabPhoto();
    if (!image) { setStatus('먼저 사진을 올려 주세요.', true); return; }
    if (remaining === 0) {
      setStatus('오늘 AI 정밀 분석을 모두 사용했습니다. 위 리포트는 브라우저 분석 결과이니 그걸로 봐 주세요.', true);
      return;
    }

    busy = true;
    const id = ++runId;
    const go = box.querySelector('[data-av-go]');
    go.disabled = true;
    const t0 = Date.now();
    const timer = setInterval(() => {
      setStatus(`AI가 사진을 보고 부위별로 정리하는 중… ${Math.round((Date.now() - t0) / 1000)}초`);
    }, 900);
    setStatus('AI가 사진을 보고 부위별로 정리하는 중…');

    try {
      const res = await fetch(`${WORKER}/api/analyze`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
          image,
          mime: 'image/jpeg',
          consent: true,
          actualAge: (() => { const a = Number(($('#actualAge') || {}).value); return Number.isFinite(a) && a >= 10 && a <= 99 ? a : undefined; })(),
          localAge: localAge(),
          localScores: localScores()
        })
      });
      const data = await res.json().catch(() => ({}));
      if (typeof data.remaining === 'number') {
        remaining = data.remaining;
        const c = box.querySelector('[data-av-count]');
        if (c) c.textContent = remaining > 0 ? `오늘 AI 분석 ${remaining}회 남음` : '오늘 AI 분석 횟수 소진';
      }
      if (!res.ok || !data.ok || !data.analysis) {
        setStatus(data.message || 'AI 정밀 분석에 실패했습니다. 위 리포트는 브라우저 분석 결과입니다.', true);
        return;
      }
      if (id !== runId) return;
      render(data.analysis, { sample: false, meta: data.meta });
      setStatus(`완료 · ${Math.round((Date.now() - t0) / 1000)}초 · ${data.meta && data.meta.model ? data.meta.model : 'Gemini'} · 남은 횟수 ${remaining == null ? '-' : remaining}`);
    } catch (_) {
      setStatus('네트워크 오류로 AI 분석에 실패했습니다. 위 리포트는 브라우저 분석 결과입니다.', true);
    } finally {
      clearInterval(timer);
      busy = false;
      go.disabled = false;
    }
  }

  /* ── 렌더 ───────────────────────────────────────────────── */

  function treatmentPrice(key) {
    const card = document.querySelector(`.tx[data-key="${key}"]`);
    const span = card && card.querySelector('.tx-opts .opt span');
    return span ? span.textContent.trim() : '';
  }

  function render(a, opts = {}) {
    const out = box.querySelector('[data-av-result]');
    const mine = Number((($('#ageNow') || {}).textContent || '').trim());
    const head = el('div', 'av-head');
    const ageTxt = Number.isFinite(a.apparentAge) ? `${a.apparentAge}<small>세</small>` : '-';
    let cmp = '';
    if (Number.isFinite(a.apparentAge) && Number.isFinite(mine) && mine > 0) {
      const d = mine - a.apparentAge;
      cmp = ` <span class="av-badge">내 계산 ${mine}세 · ${d === 0 ? '같음' : d > 0 ? `AI가 ${d}세 어리게` : `AI가 ${-d}세 성숙하게`}</span>`;
    }
    head.innerHTML = `<span class="av-age">AI가 본 외관 나이 <em>${ageTxt}</em></span>${cmp}
      <span class="av-badge">${opts.sample ? '예시 사진 · 미리 생성한 분석' : '신뢰도 ' + ({ high: '높음', medium: '보통', low: '낮음' }[a.confidence] || '보통')}</span>`;
    out.appendChild(head);

    if (a.summary) {
      const p = el('p', 'av-summary');
      p.textContent = a.summary;
      out.appendChild(p);
    }

    (a.areas || []).forEach(ar => {
      const card = el('article', 'av-area');
      const top = el('div', 'av-area-top');
      top.innerHTML = `<b>${esc(AREA_NAME[ar.key] || ar.key)}</b><span class="av-score">${ar.score}점</span>`;
      card.appendChild(top);
      const bar = el('div', 'av-bar');
      bar.innerHTML = `<i style="width:${Math.max(2, Math.min(100, ar.score))}%"></i>`;
      card.appendChild(bar);
      if (ar.observation) {
        const p = el('p', 'av-obs');
        p.textContent = ar.observation;
        card.appendChild(p);
      }
      if (ar.signals && ar.signals.length) {
        const ul = el('ul', 'av-sigs');
        ar.signals.forEach(s => {
          const li = el('li');
          li.innerHTML = `<b>${esc(s.label)}</b> ${esc(s.state)}${s.note ? ` · ${esc(s.note)}` : ''}`;
          ul.appendChild(li);
        });
        card.appendChild(ul);
      }
      const keys = (ar.treatments || []).filter(k => TX_NAME[k]);
      if (keys.length) {
        const wrap = el('div', 'av-tx');
        keys.forEach(k => {
          const b = el('button');
          b.type = 'button';
          const price = treatmentPrice(k);
          b.innerHTML = `${esc(TX_NAME[k])}${price ? `<i>${esc(price)}</i>` : ''}`;
          b.addEventListener('click', () => jumpTo(k));
          wrap.appendChild(b);
        });
        card.appendChild(wrap);
      }
      out.appendChild(card);
    });

    if ((a.routine && a.routine.length) || (a.holdOff && a.holdOff.length)) {
      const lists = el('div', 'av-lists');
      if (a.routine && a.routine.length) {
        const d = el('div');
        d.innerHTML = `<h4>오늘부터 할 수 있는 것</h4><ul>${a.routine.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`;
        lists.appendChild(d);
      }
      if (a.holdOff && a.holdOff.length) {
        const d = el('div', 'off');
        d.innerHTML = `<h4>지금은 굳이 안 해도 되는 것</h4><ul>${a.holdOff.map(x => `<li>${esc(x)}</li>`).join('')}</ul>`;
        lists.appendChild(d);
      }
      out.appendChild(lists);
    }
  }

  function jumpTo(key) {
    const card = document.querySelector(`.tx[data-key="${key}"]`);
    if (!card) return;
    const more = card.querySelector('[data-more]');
    if (more && more.getAttribute('aria-expanded') === 'false') more.click();
    card.scrollIntoView({ behavior: 'smooth', block: 'center' });
  }
})();
