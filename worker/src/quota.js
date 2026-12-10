/* ─────────────────────────────────────────────────────────────
   quota.js — 무료 사용량·지출 상한 카운터 (Durable Object)
   ------------------------------------------------------------------
   왜 Durable Object인가:
   - Workers KV 무료 플랜은 "서로 다른 키 쓰기 1,000회/일"이라 방문자마다 카운터를
     쓰면 하루 1,000명에서 바로 막힌다. (공식 KV limits)
   - Durable Object는 무료 플랜에서도 SQLite 백엔드로 쓸 수 있고,
     하루 100,000 요청 / 100,000 row 쓰기를 준다. 카운터 용도에 정확히 맞다.
   - 객체 하나가 요청을 직렬 처리하므로 read-modify-write 경쟁 조건이 없다.

   상태: { d:'YYYY-MM-DD'(두바이), t:오늘 총 생성 수, s:오늘 지출 USD, ip:{해시:횟수} }
   IP는 원문을 저장하지 않고 SHA-256 앞 16자만 저장한다.

   v29: 비전 '분석'(/api/analyze)은 이미지 '생성'과 단가·한도가 완전히 달라서
   카운터를 따로 둔다(저장 키 'a'). 생성 카운터('s')와 섞이지 않으므로
   기존 이미지 시뮬레이션의 무료 횟수·지출 상한이 분석 호출로 잠식되지 않는다.
     분석 상태: { d, t:오늘 분석 수, s:오늘 분석 지출 USD, ip:{해시:횟수} }
   ───────────────────────────────────────────────────────────── */

const DUBAI_OFFSET_MS = 4 * 3600 * 1000; // Asia/Dubai = UTC+4, 서머타임 없음

export function dayKeyDubai(now = Date.now()) {
  return new Date(now + DUBAI_OFFSET_MS).toISOString().slice(0, 10);
}

export function nextResetIso(now = Date.now()) {
  const shifted = now + DUBAI_OFFSET_MS;
  const next = Math.floor(shifted / 86400000) * 86400000 + 86400000 - DUBAI_OFFSET_MS;
  return new Date(next).toISOString();
}

export async function hashIp(ip, salt = '') {
  const data = new TextEncoder().encode(`${salt}:${ip}`);
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].slice(0, 8).map(b => b.toString(16).padStart(2, '0')).join('');
}

export class Quota {
  constructor(state, env) {
    this.state = state;
    this.env = env;
  }

  async fetch(request) {
    const url = new URL(request.url);
    const route = url.pathname;

    if (route === '/stats') {
      const gen = await this.#load(true);
      const ana = await this.#loadA(true);
      return this.#json({ ...gen, at: ana.t, as: ana.s, aip: ana.ip });
    }

    let body = {};
    if (request.method === 'POST') {
      try { body = await request.json(); } catch (_) { body = {}; }
      if (route === '/reset_ips') return this.#json(await this.#resetIps());
      if (route === '/reserve') return this.#json(await this.#reserve(body));
      if (route === '/refund') return this.#json(await this.#refund(body));
      if (route === '/peek') return this.#json(await this.#peek(body));
      if (route === '/reserve_a') return this.#json(await this.#reserveA(body));
      if (route === '/refund_a') return this.#json(await this.#refundA(body));
      if (route === '/peek_a') return this.#json(await this.#peekA(body));
    }
    return new Response('not found', { status: 404 });
  }

  #json(obj) {
    return new Response(JSON.stringify(obj), {
      headers: { 'content-type': 'application/json; charset=utf-8' }
    });
  }

  async #load(reset) {
    const day = dayKeyDubai();
    let st = await this.state.storage.get('s');
    if (!st || st.d !== day) {
      st = { d: day, t: 0, s: 0, ip: {} };
      if (reset) await this.state.storage.put('s', st);
    }
    return st;
  }

  async #reserve({ ip = 'unknown', freePerDay = 2, globalBudget = 60, priceUsd = 0.067, spendCapUsd = 0 }) {
    const st = await this.#load(false);
    const used = st.ip[ip] || 0;
    const resetAt = nextResetIso();

    if (globalBudget > 0 && st.t >= globalBudget) {
      return { ok: false, reason: 'budget', remaining: 0, usedTotal: st.t, resetAt };
    }
    if (spendCapUsd > 0 && st.s + priceUsd > spendCapUsd) {
      return { ok: false, reason: 'spend', remaining: Math.max(0, freePerDay - used), usedTotal: st.t, resetAt };
    }
    if (freePerDay > 0 && used >= freePerDay) {
      return { ok: false, reason: 'quota', remaining: 0, usedTotal: st.t, resetAt };
    }

    st.ip[ip] = used + 1;
    st.t += 1;
    st.s = Math.round((st.s + priceUsd) * 1e6) / 1e6;
    await this.state.storage.put('s', st);

    return {
      ok: true,
      remaining: Math.max(0, freePerDay - st.ip[ip]),
      usedTotal: st.t,
      spendUsd: st.s,
      resetAt
    };
  }

  async #refund({ ip = 'unknown', priceUsd = 0.067, freePerDay = 2 }) {
    const st = await this.#load(false);
    if (st.ip[ip]) st.ip[ip] = Math.max(0, st.ip[ip] - 1);
    st.t = Math.max(0, st.t - 1);
    st.s = Math.max(0, Math.round((st.s - priceUsd) * 1e6) / 1e6);
    await this.state.storage.put('s', st);
    return { ok: true, remaining: Math.max(0, freePerDay - (st.ip[ip] || 0)), usedTotal: st.t, spendUsd: st.s };
  }

  /* ── 방문자별 카운터만 초기화 (v33) ────────────────────────────
     오늘 장수(t)·지출(s)은 그대로 두므로 전체 일일 상한(GLOBAL_DAILY_BUDGET,
     DAILY_SPEND_CAP_USD)은 계속 살아 있다. IP별 무료 횟수만 0으로 되돌린다. */
  async #resetIps() {
    const gen = await this.#load(false);
    const beforeGen = Object.keys(gen.ip || {}).length;
    gen.ip = {};
    await this.state.storage.put('s', gen);
    const ana = await this.#loadA(false);
    const beforeAna = Object.keys(ana.ip || {}).length;
    ana.ip = {};
    await this.state.storage.put('a', ana);
    return {
      ok: true,
      day: gen.d,
      genIps: beforeGen,
      analyzeIps: beforeAna,
      usedTotal: gen.t,
      spendUsd: gen.s
    };
  }

  /* ── 비전 분석 카운터 (v29) ───────────────────────────────── */

  async #loadA(reset) {
    const day = dayKeyDubai();
    let st = await this.state.storage.get('a');
    if (!st || st.d !== day) {
      st = { d: day, t: 0, s: 0, ip: {} };
      if (reset) await this.state.storage.put('a', st);
    }
    st.ip = st.ip || {};
    return st;
  }

  async #reserveA({ ip = 'unknown', freePerDay = 3, globalBudget = 50, priceUsd = 0.0006, spendCapUsd = 0.2 }) {
    const st = await this.#loadA(false);
    const used = st.ip[ip] || 0;
    const resetAt = nextResetIso();

    if (globalBudget > 0 && st.t >= globalBudget) {
      return { ok: false, reason: 'budget', remaining: 0, usedTotal: st.t, resetAt };
    }
    if (spendCapUsd > 0 && st.s + priceUsd > spendCapUsd) {
      return { ok: false, reason: 'spend', remaining: Math.max(0, freePerDay - used), usedTotal: st.t, resetAt };
    }
    if (freePerDay > 0 && used >= freePerDay) {
      return { ok: false, reason: 'quota', remaining: 0, usedTotal: st.t, resetAt };
    }

    st.ip[ip] = used + 1;
    st.t += 1;
    st.s = Math.round((st.s + priceUsd) * 1e6) / 1e6;
    await this.state.storage.put('a', st);

    return { ok: true, remaining: Math.max(0, freePerDay - st.ip[ip]), usedTotal: st.t, spendUsd: st.s, resetAt };
  }

  async #refundA({ ip = 'unknown', priceUsd = 0.0006, freePerDay = 3 }) {
    const st = await this.#loadA(false);
    if (st.ip[ip]) st.ip[ip] = Math.max(0, st.ip[ip] - 1);
    st.t = Math.max(0, st.t - 1);
    st.s = Math.max(0, Math.round((st.s - priceUsd) * 1e6) / 1e6);
    await this.state.storage.put('a', st);
    return { ok: true, remaining: Math.max(0, freePerDay - (st.ip[ip] || 0)), usedTotal: st.t, spendUsd: st.s };
  }

  async #peekA({ ip = 'unknown', freePerDay = 3 }) {
    const st = await this.#loadA(false);
    return {
      ok: true,
      remaining: Math.max(0, freePerDay - (st.ip[ip] || 0)),
      freePerDay,
      usedTotal: st.t,
      spendUsd: st.s,
      resetAt: nextResetIso()
    };
  }

  async #peek({ ip = 'unknown', freePerDay = 2 }) {
    const st = await this.#load(false);
    return {
      ok: true,
      remaining: Math.max(0, freePerDay - (st.ip[ip] || 0)),
      freePerDay,
      usedTotal: st.t,
      spendUsd: st.s,
      resetAt: nextResetIso()
    };
  }
}
