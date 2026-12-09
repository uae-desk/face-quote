/* ─────────────────────────────────────────────────────────────
   vision.js — Gemini 비전 AI '진짜 관찰' 분석 엔진
   ------------------------------------------------------------------
   기존 브라우저 분석(app.js)은 픽셀 밝기·대비를 계산한다. 그건 값이
   안정적이지만 "무엇이 보이는지"를 말해주지 못한다. 이 모듈은 사진
   한 장을 Gemini 비전 모델에 보내 7개 부위를 실제로 보게 하고,
   구조화된 JSON(점수·외관 나이·부위별 관찰·시술 매칭)으로 받는다.

   비용·안전 설계
   - 입력은 512~640px JPEG(약 40~70KB, 이미지 토큰 ~1,100개)로 줄여
     한 번 호출에 1원 미만이 되게 한다. 줄이는 일은 프론트가 하고,
     워커는 크기 상한으로 한 번 더 막는다(MAX_ANALYZE_BYTES).
   - 응답은 responseSchema 로 고정 → 파싱 실패·자유 서술 폭주 방지.
   - 의료법 위험 단어는 프롬프트 + legal.js 후처리 2중으로 막는다.
   - 호출 실패는 과금하지 않는다(index.js 에서 환불).
   ───────────────────────────────────────────────────────────── */

import { sanitizeDeep, sanitizeText, findBanned } from './legal.js';

/** 프론트(app.js)의 AREAS 와 같은 키·순서 */
export const AREA_KEYS = ['eye', 'wrinkle', 'cheek', 'jaw', 'pore', 'tone', 'redness'];

/** 프론트(app.js)의 TREATMENTS 키와 정확히 일치해야 추천 칩이 눌린다 */
export const TREATMENT_KEYS = [
  'eye_fat', 'eye_filler', 'eye_rejuran', 'botox3',
  'shurink', 'ulthera', 'inmode', 'thread',
  'filler_naso', 'juvelook', 'pico', 'potenza', 'rejuran', 'skintox'
];

export const DEFAULT_ANALYZE_MODEL = 'gemini-3.1-flash-lite';

const AREA_SPEC = `- eye(눈밑): 아랫눈꺼풀 그늘·색(갈색/푸른기), 눈밑 불룩함, 눈물고랑 꺼짐, 눈가 잔주름
- wrinkle(이마·미간·눈가): 이마 가로선, 미간 세로선, 눈꼬리 방사 주름. 무표정에서도 보이는지, 표정에서만 보이는지
- cheek(팔자·중안부): 코옆-입가 팔자 그늘의 길이·깊이, 볼 꺼짐(광대 아래 음영), 볼 결
- jaw(턱선·이중턱): 턱선 경계의 선명도, 아랫볼 처짐, 턱밑 그늘·볼륨
- pore(모공·피부결): 코·볼 안쪽 모공 크기, 결 거칠기, 흉터·자국, 유분 광
- tone(색소·톤): 잡티·기미 분포, 톤 불균일, 칙칙함, 노란기
- redness(홍조·장벽): 볼·코 주변 붉은기 범위, 열감으로 보이는 정도, 입가·볼 건조`;

const SYSTEM_PROMPT = `너는 '얼굴나이 랩'의 외관 관찰 도우미다. 사용자가 올린 얼굴 사진 한 장을 보고, 겉으로 보이는 특징만 한국어로 구체적으로 서술한다.

[정체성과 경계]
- 너는 의료인이 아니다. 이 결과는 미용 참고 정보이며 의학적 판단이 아니다.
- 다음 단어는 절대 쓰지 않는다: 진단, 처방, 질환, 치료, 진료, 병명, 의사, 전문의. 대신 '분석', '권장', '피부 고민', '관리'를 쓴다.
- 병원 방문을 단정하거나 수술을 권하지 않는다. '상담에서 확인해 보라'는 안내까지만 쓴다.
- 사진에 없는 것을 상상해서 쓰지 않는다. 안 보이면 "사진으로는 판단이 어렵다"고 쓴다.
- 나이·성별·인종·체중을 단정하지 않는다. 외관 나이는 '추정'으로만 말한다.

[관찰 규칙 — 이게 핵심이다]
- "피부가 좋지 않다" 같은 뭉뚱그린 말을 쓰지 않는다. 반드시 (1) 어디에 (2) 어떤 방향·모양으로 (3) 어느 정도로 보이는지를 쓴다.
  좋은 예: "아랫눈꺼풀 바로 아래에 갈색 그늘이 안쪽 눈꼬리에서 광대 안쪽까지 비스듬히 이어져 있고, 아래쪽에 얕은 고랑이 한 줄 있다."
  나쁜 예: "눈밑이 어둡다."
- 과장하지 않는다. 이 리포트는 사용자가 자기 얼굴과 대조해 읽는다. 사진에서 '뚜렷'은 한 눈에 보일 때만, '있음'은 자세히 보면 보일 때, '옅음'은 겨우 보일 때 쓴다. 실제보다 세게 쓴 리포트는 신뢰를 잃는다.
- 주름은 줄 수를 세어 쓴다(예: '이마 가로선 1줄', '미간 세로선이 옅게 1줄').
- 2D 사진 한 장으로는 지방 돌출·근육·색소를 확정할 수 없다. 구분이 안 되면 '불룩함으로 보임', '그늘로 보임'처럼 보이는 대로만 쓰고 원인을 단정하지 않는다. 원인을 가리키는 단어(지방·색소·혈관·근육)는 사진에서 근거가 분명할 때만 쓰고, 아니면 '불룩함·그늘·붉은기'로 쓴다.
- 얼굴 좌우 차이가 보이면 어느 쪽이 더 두드러지는지 쓴다.
- 빛 반사(하이라이트), 그림자 경계, 색의 경계처럼 사진에서 실제로 확인되는 근거를 붙인다.
- 각 부위 observation은 2~3문장, 120~220자. 빛·각도·화장·압축 때문에 달라 보일 수 있다는 단서는 summary에 한 번만 넣는다.
- 점수는 100에 가까울수록 '정돈된 외관 상태', 0에 가까울수록 '눈에 띄는 고민'이다. 점수는 관찰한 강도와 반드시 맞춘다. 대부분의 성인 사진은 45~85 사이에 들어온다.
- priority는 1이 가장 먼저 손볼 곳이다. 1~7을 중복 없이 매긴다.
- treatments는 주어진 14개 키 중에서만 고른다. 각 부위 1~3개, 지금 상태에 실제로 맞는 것만. 서로 상충하는 시술(예: 지방 재배치와 눈밑 필러)을 한 부위에 같이 넣지 않는다. 과잉 시술은 holdOff에 적는다.
- routine은 오늘부터 할 수 있는 홈케어·생활 3~4개(구체적 성분·습관, 각 60자 이내). holdOff는 지금 굳이 하지 않아도 되는 시술·관리 2개와 그 이유(각 70자 이내).
- summary는 2문장, 200자 이내. 가장 눈에 띄는 곳 → 그다음 → 지금 유지해도 되는 곳 순서로.

[출력]
- 반드시 JSON 하나만 출력한다. 설명·머리말·코드블록 없이 스키마에 맞는 JSON.`;

function schema() {
  return {
    type: 'OBJECT',
    properties: {
      apparentAge: { type: 'INTEGER' },
      summary: { type: 'STRING' },
      confidence: { type: 'STRING', enum: ['high', 'medium', 'low'] },
      areas: {
        type: 'ARRAY',
        items: {
          type: 'OBJECT',
          properties: {
            key: { type: 'STRING', enum: AREA_KEYS },
            score: { type: 'INTEGER' },
            priority: { type: 'INTEGER' },
            observation: { type: 'STRING' },
            signals: {
              type: 'ARRAY',
              items: {
                type: 'OBJECT',
                properties: {
                  label: { type: 'STRING' },
                  state: { type: 'STRING' },
                  note: { type: 'STRING' }
                },
                required: ['label', 'state', 'note'],
                propertyOrdering: ['label', 'state', 'note']
              }
            },
            treatments: { type: 'ARRAY', items: { type: 'STRING', enum: TREATMENT_KEYS } }
          },
          required: ['key', 'score', 'priority', 'observation', 'signals', 'treatments'],
          propertyOrdering: ['key', 'score', 'priority', 'observation', 'signals', 'treatments']
        }
      },
      routine: { type: 'ARRAY', items: { type: 'STRING' } },
      holdOff: { type: 'ARRAY', items: { type: 'STRING' } }
    },
    required: ['apparentAge', 'summary', 'confidence', 'areas', 'routine', 'holdOff'],
    propertyOrdering: ['apparentAge', 'summary', 'confidence', 'areas', 'routine', 'holdOff']
  };
}

/** 사용자 메시지(사진 + 요청문) */
export function buildAnalyzePrompt({ actualAge, note, localAge, localScores } = {}) {
  const age = Number.isFinite(actualAge) && actualAge >= 10 && actualAge <= 99
    ? `사용자가 입력한 실제 나이: ${Math.round(actualAge)}세 (외관 나이 추정의 참고로만 쓰고, 사진만으로 나이를 단정하지 말 것)`
    : '실제 나이는 입력되지 않았다. 사진만 보고 외관 나이를 추정한다.';
  const extra = note ? `\n사진 촬영 메모: ${String(note).slice(0, 120)}` : '';

  /* 프론트가 보낸 브라우저 픽셀 계산값 — 화면에 같이 뜨는 숫자라 크게 어긋나면 혼란스럽다 */
  const refs = [];
  if (localScores && typeof localScores === 'object') {
    for (const k of AREA_KEYS) {
      const v = Math.round(Number(localScores[k]));
      if (Number.isFinite(v) && v >= 0 && v <= 100) refs.push(`${k} ${v}`);
    }
  }
  const refAge = Math.round(Number(localAge));
  let anchor = '';
  if (refs.length >= 4) {
    anchor = `\n\n[브라우저 픽셀 계산 참고값] ${refs.join(' · ')}${Number.isFinite(refAge) && refAge > 0 ? ` / 외관 나이 ${refAge}세` : ''}\n- 이 값은 밝기·대비 계산이라 조명에 흔들린다. 사진에서 다르게 보이면 네 관찰을 우선한다.\n- 다만 화면에 같이 뜨는 숫자이므로, 15점 이상 벌어지는 부위는 observation에 왜 다르게 보였는지 한 구문으로 밝힌다.`;
  }
  return `이 사진의 얼굴을 7개 부위로 나눠 관찰하고 JSON으로만 답한다.

[부위 정의]
${AREA_SPEC}

[조건]
- 7개 부위를 모두 채운다(areas 길이 7, key 중복 없음).
- 각 부위 signals는 정확히 2개. label은 '다크서클', '눈밑 불룩', '팔자 그늘'처럼 짧게, state는 '옅음/있음/뚜렷' 같은 정도, note는 '무엇을 보고 그렇게 판단했는지'(예: '눈밑 가장 어두운 띠 / 볼 밝기') 12~20자.
- ${age}${extra}${anchor}

[점수 기준]
- 85~100: 눈에 거의 안 띔 · 70~84: 옅음 · 55~69: 분명히 보임 · 40~54: 뚜렷함 · 0~39: 매우 두드러짐
- 사진 화질·각도 때문에 판단이 어려운 부위는 70 근처로 두고 observation에 그 사실을 쓴다.`;
}

/* ── 응답 정규화 ────────────────────────────────────────────── */

function clampScore(v) {
  const n = Math.round(Number(v));
  if (!Number.isFinite(n)) return 70;
  return Math.min(100, Math.max(0, n));
}

function str(v, max) {
  return sanitizeText(typeof v === 'string' ? v : '', max);
}

/** 모델이 스키마를 어겼을 때도 화면이 깨지지 않게 형태를 강제한다. */
export function normalizeAnalysis(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const seen = new Set();
  const areas = [];
  for (const a of Array.isArray(src.areas) ? src.areas : []) {
    if (!a || !AREA_KEYS.includes(a.key) || seen.has(a.key)) continue;
    seen.add(a.key);
    const signals = (Array.isArray(a.signals) ? a.signals : []).slice(0, 3).map(s => ({
      label: str(s && s.label, 20),
      state: str(s && s.state, 10),
      note: str(s && s.note, 40)
    })).filter(s => s.label);
    const treatments = [...new Set((Array.isArray(a.treatments) ? a.treatments : [])
      .filter(t => TREATMENT_KEYS.includes(t)))].slice(0, 3);
    areas.push({
      key: a.key,
      score: clampScore(a.score),
      priority: Math.min(7, Math.max(1, Math.round(Number(a.priority)) || areas.length + 1)),
      observation: str(a.observation, 420),
      signals,
      treatments
    });
  }
  areas.sort((x, y) => AREA_KEYS.indexOf(x.key) - AREA_KEYS.indexOf(y.key));

  const age = Math.round(Number(src.apparentAge));
  const out = {
    apparentAge: Number.isFinite(age) ? Math.min(90, Math.max(18, age)) : null,
    summary: str(src.summary, 420),
    confidence: ['high', 'medium', 'low'].includes(src.confidence) ? src.confidence : 'medium',
    areas,
    routine: (Array.isArray(src.routine) ? src.routine : []).slice(0, 5).map(s => str(s, 120)).filter(Boolean),
    holdOff: (Array.isArray(src.holdOff) ? src.holdOff : []).slice(0, 3).map(s => str(s, 140)).filter(Boolean)
  };
  // 최종 안전 검사: 어디에도 금지어가 남아 있으면 안 된다.
  const flat = JSON.stringify(out);
  if (findBanned(flat).length) {
    const clean = sanitizeDeep(out);
    Object.assign(out, clean);
  }
  return out;
}

/* ── Gemini 호출 ────────────────────────────────────────────── */

function timeout(ms) {
  return typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(ms) : undefined;
}

export class AnalyzeError extends Error {
  constructor(code, message, status = 502, detail = '') {
    super(message);
    this.name = 'AnalyzeError';
    this.code = code;
    this.status = status;
    this.detail = detail;
  }
}

/**
 * 사진 1장 → 구조화 분석
 * @returns {{ analysis, model, tokens, ms }}
 */
export async function analyzeImage({ apiKey, model = DEFAULT_ANALYZE_MODEL, b64, mime = 'image/jpeg', actualAge, note, localAge, localScores }) {
  if (!apiKey) throw new AnalyzeError('no_key', 'API 키가 설정되지 않았습니다', 500);
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(model)}:generateContent?key=${encodeURIComponent(apiKey)}`;
  const body = {
    systemInstruction: { parts: [{ text: SYSTEM_PROMPT }] },
    contents: [{
      role: 'user',
      parts: [
        { text: buildAnalyzePrompt({ actualAge, note, localAge, localScores }) },
        { inline_data: { mime_type: mime, data: b64 } }
      ]
    }],
    generationConfig: {
      temperature: 0.35,
      topP: 0.9,
      maxOutputTokens: 2400,
      responseMimeType: 'application/json',
      responseSchema: schema()
    },
    safetySettings: [
      { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
      { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
      { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
      { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' }
    ]
  };

  const t0 = Date.now();
  const res = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    signal: timeout(45_000),
    body: JSON.stringify(body)
  });
  const text = await res.text();

  if (!res.ok) {
    const detail = text.slice(0, 600);
    let code = 'provider_error';
    if (res.status === 429) code = 'rate_limited';
    if (res.status === 400 || res.status === 404) code = 'bad_model';
    throw new AnalyzeError(code, `Gemini 오류 (HTTP ${res.status})`, 502, detail);
  }

  let json;
  try { json = JSON.parse(text); } catch (_) {
    throw new AnalyzeError('bad_json', 'Gemini 응답을 읽지 못했습니다', 502, text.slice(0, 400));
  }

  const cand = (json.candidates || [])[0];
  const parts = (cand && cand.content && cand.content.parts) || [];
  const raw = parts.map(p => p && p.text).filter(Boolean).join('');
  if (!raw) {
    const reason = (cand && cand.finishReason) || (json.promptFeedback && json.promptFeedback.blockReason) || 'empty';
    throw new AnalyzeError('no_text', 'AI가 분석문을 만들지 못했습니다', 502, String(reason));
  }

  let parsed;
  try {
    parsed = JSON.parse(raw.replace(/^```(?:json)?\s*|\s*```$/g, ''));
  } catch (_) {
    throw new AnalyzeError('bad_json', 'AI 응답이 JSON 형식이 아닙니다', 502, raw.slice(0, 400));
  }

  const usage = json.usageMetadata || {};
  return {
    analysis: normalizeAnalysis(parsed),
    model,
    ms: Date.now() - t0,
    tokens: {
      prompt: usage.promptTokenCount || 0,
      output: usage.candidatesTokenCount || 0,
      total: usage.totalTokenCount || 0
    }
  };
}
