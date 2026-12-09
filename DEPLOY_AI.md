# AI 시뮬레이션 켜는 순서 (1 → 2 → 3)

> **v29 (2026-12-10): AI '정밀 분석'이 추가되었습니다.**
> `POST /api/analyze` — 사진 한 장을 Gemini `gemini-3.1-flash-lite`에 보내 **7개 부위 관찰·외관 나이·맞춤 시술**을 JSON으로 받습니다.
> 이미지 생성과 **다른 카운터**를 씁니다: IP당 3회/일, 전체 50회/일, 지출 상한 $0.20/일.
> 실호출 확인: 1회 5초 안팎, 입력 2,500~2,700 · 출력 1,600 토큰. 무료 등급에서는 과금 $0, 유료 환산 시 약 4원.
> 환경 변수: `ANALYZE_MODEL`, `ANALYZE_FREE_PER_DAY`, `ANALYZE_GLOBAL_DAILY`, `DAILY_ANALYZE_CAP_USD`, `PRICE_PER_ANALYZE_USD`, `MAX_ANALYZE_BYTES`.
> 의료법 위험 단어(진단·처방·질환·치료·의사·전문의·진료·병명)는 시스템 프롬프트와 `src/legal.js` 후처리 **2중**으로 막고 테스트로 검증합니다.
> 예시 사진은 `assets/ai-sample.json`(미리 생성한 분석)을 그대로 보여 주므로 호출 비용이 없습니다.

> **이전 상태 (2026-12-09 밤, v26): AI 시뮬레이션이 라이브에 켜져 있습니다.**
> `https://uae-desk.github.io/face-quote/` 상단 칩 `v26`, Flash 모델 1장 88원, 1인 하루 1회,
> 하루 선착순 10명($0.80 상한). 끄려면 `index.html`의 `window.FACE_QUOTE_AI` 줄을 지우면 됩니다.

준비물: Google AI Studio API 키 + 결제($5 선불), Cloudflare 무료 계정. (자세한 조건은 `AI_API_COMPARISON.md` §2·§4)

---

## 0. 지금 실제 상태 (2026-12-09 밤, 마루가 직접 실행·검증)

| 항목 | 상태 |
|---|---|
| Google AI Studio API 키 | **발급 완료** — 키 이름 `face-quote-ai`, 프로젝트 `Default Gemini Project`(gen-lang-client-0470566245), 결제 등급 **무료**. 값은 앱 vault `GEMINI_API_KEY`에 저장(앞자리 `AIzaSy`) |
| Google Cloud 결제(카드+$5) | **미연결 — 정현님 결정 필요.** 그래서 이미지 생성은 아래처럼 막혀 있음 |
| Cloudflare 계정 | **생성·이메일 인증 완료** — `sonjunghyun1217@gmail.com`, 계정 ID `a3e86954b5d5564a0bfc5640da4d290e`, workers.dev 서브도메인 `uae-desk` |
| 워커 | **배포 완료** → **https://face-quote-ai.uae-desk.workers.dev** (스크립트명 `face-quote-ai`) |
| 워커 시크릿 | `GOOGLE_API_KEY`(=vault GEMINI_API_KEY), `ADMIN_TOKEN`(=vault FACE_QUOTE_ADMIN_TOKEN) 등록 완료 |
| 배포용 API 토큰 | Cloudflare 토큰 이름 `face-quote-worker-deploy`(Workers Scripts:Edit, 만료 없음) → vault `CLOUDFLARE_API_TOKEN` |
| 프론트(AI 버튼) | **꺼 둠.** 지금 켜면 100% 실패하므로 `index.html`·`app.js`·깃은 손대지 않음 |

**실제 호출로 확인한 사실**
- `GET /health` → `{"ok":true,"provider":"gemini","model":"gemini-3.1-flash-image",...}` (정상)
- `GET /api/quota` → 남은 무료 2회, 리셋 20:00Z(Dubai 자정)
- `POST /api/simulate`(정현님 사진) → **502 `provider_error`** — Gemini가 **HTTP 429 `RESOURCE_EXHAUSTED`**, `generate_content_free_tier_requests` **limit: 0** 으로 거절. 즉 **무료 등급에는 이미지 모델 일일 한도가 0**(`gemini-3.1-flash-lite-image`, `gemini-2.5-flash-image`도 동일). 결제 연결 없이는 이미지 1장도 생성 불가.
- 실패 후 쿼터 **자동 환불(2회로 복구)**, `/api/stats` 지출 0 — 쿼터·환불·관리자 조회 실동작 확인.
- 이미지 모델의 실제 노출 메서드는 `generateContent`뿐이라 `wrangler.toml`의 `GEMINI_API_STYLE`을 **`generateContent`** 로 바꿔 배포함(Interactions 방식은 이 계정 모델 목록에 없음).

**결제를 연결한 뒤 할 일**: ① `POST /api/simulate`로 사진 1장 실측(≈88원) → ② 결과 확인 후 `index.html`에 2줄 삽입 + 문구 3곳 교체(아래 2단계) → ③ gh-pages 배포.

### 결제 화면에서 실제로 물어보는 것 (2026-12-09 확인, 진행 안 함)

`aistudio.google.com/api-keys` → 해당 키의 **“결제 설정”** 버튼 → `Google Cloud Billing 계정 설정` 화면(iframe):

1. **국가** — 기본값 `대한민국`(계정 가입 국가). 목록에 **`아랍에미리트` 있음** → 정현님이 UAE 카드/주소로 열려면 여기서 UAE 선택.
2. **서비스 약관** — 필수 체크 1건(Google Cloud Platform + 관련 서비스/API 약관 동의) + 선택 1건(상업적 목적 사용 계획).
3. **이메일 업데이트** — 선택(마케팅 수신).
4. “동의 및 계속”을 누르면 Cloud Billing 계정 생성 단계로 넘어가고, 그 다음에 **카드(신용/체크) 정보**를 받습니다.

동의·카드 입력은 모두 결제 계정 생성으로 이어지므로 **하지 않고 “온보딩 설정 취소”로 닫았습니다.** 현재 두 키 모두 여전히 `무료 등급`입니다.

---

## 1단계 — 워커 배포 (5분)

> **이 워크스페이스에는 node가 없어 `npx wrangler`를 쓸 수 없습니다.** 대신 Cloudflare 공식 REST API로 배포하는 스크립트를 `worker/deploy_api.py`에 두었고, 실제 배포도 이 방법으로 했습니다(검증됨).
>
> ```bash
> cd work/face-quote/worker
> CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" python3 deploy_api.py            # 코드만
> CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" GEMINI_API_KEY="$GEMINI_API_KEY" \
>   FACE_QUOTE_ADMIN_TOKEN="$FACE_QUOTE_ADMIN_TOKEN" python3 deploy_api.py --secrets   # 시크릿까지
> ```
> 토큰·키 값은 vault 이름으로만 다루면 되고 화면·기록에 남지 않습니다. 마이그레이션(`v1`)이 이미 적용된 뒤 재배포하면 스크립트가 자동으로 "변경 없음" 형태로 재시도합니다.
>
> node가 있는 환경이라면 아래 wrangler 경로도 그대로 쓸 수 있습니다.

```bash
cd work/face-quote/worker
npx wrangler login            # 브라우저로 Cloudflare 로그인
npx wrangler secret put GOOGLE_API_KEY     # AI Studio 키 붙여넣기
npx wrangler secret put ADMIN_TOKEN        # 아무 긴 문자열 (통계 조회용)
npx wrangler deploy
```

배포 주소는 이미 **https://face-quote-ai.uae-desk.workers.dev** 입니다. 확인:

```bash
curl https://face-quote-ai.uae-desk.workers.dev/health
# {"ok":true,"provider":"gemini","model":"gemini-3.1-flash-image","pricePerImageUsd":0.067,
#  "freePerDay":2,"today":{"generated":0,"spendUsd":0,"day":"2026-12-09"}}
```

**`IP_SALT`는 이미 임의값으로 교체해 배포했습니다.** (다른 값으로 바꾸려면 `wrangler.toml` 수정 후 재배포)
(IP를 그대로 저장하지 않기 위한 해시 솔트입니다.)

### 여기서 실제 1장 테스트 (권장, 100원 이하)

```bash
IMG=$(base64 -w0 ~/사진.jpg)
curl -s https://face-quote-ai.uae-desk.workers.dev/api/simulate \
  -H 'content-type: application/json' \
  -d "{\"image\":\"data:image/jpeg;base64,$IMG\",\"treatments\":[\"eye_fat\",\"botox3\"],\"consent\":true}" \
  | head -c 300
```

- `ok:true` + `data:image/...` → 성공. 이때 나온 이미지를 꼭 눈으로 확인하세요.
- `no_image` → 그 사진에서 모델이 결과를 못 만든 것. 다른 사진으로 1회 더.
- `provider_error` + HTTP 400/403 → 키·결제 문제. `npx wrangler tail` 로 상세 확인.
- Gemini 쪽에서 `response_format` 필드를 거부하면 `wrangler.toml`의
  `GEMINI_API_STYLE = "generateContent"` 로 바꿔 재배포하면 구형 호출 방식으로 나갑니다.

---

## 2단계 — 프론트 켜기 (2줄 + 문구 3곳)

### 2-1. `index.html` 하단, `app.js` 불러오는 줄 **바로 앞**에 추가

```html
<script>window.FACE_QUOTE_AI={workerUrl:'https://face-quote-ai.uae-desk.workers.dev'};</script>
<script src="ai-mode.js" defer></script>
```

`workerUrl`을 비우면(`''`) 기능이 **완전히 꺼집니다** — 롤백은 이 한 줄만 지우면 됩니다.

### 2-2. `ai-mode.js` 파일을 `work/face-quote/ai/ai-mode.js` → `work/face-quote/ai-mode.js`로 복사

### 2-3. 사진 처리 문구 3곳 수정 (필수 — 안 하면 거짓말이 됩니다)

| 위치 | 지금 문구 | 바꿀 문구 |
|---|---|---|
| `index.html` 상단 `<meta name="twitter:description">` | "…사진은 브라우저 안에서만 처리됩니다." | "…기본 분석은 브라우저 안에서만, AI 시뮬레이션을 누를 때만 사진이 AI 제공자에게 전송됩니다." |
| 히어로 이용 조건 `<li>` | "✓사진은 서버로 전송·저장되지 않음" | "✓기본 분석은 브라우저 안에서만 (AI 생성 시에만 전송)" |
| "사진은 어디로 가나요" 문단 | "업로드한 사진은 서버로 전송되거나 저장되지 않습니다. …" | 아래 문단으로 교체 |

교체용 문단:

> 업로드한 사진은 **기본 분석·보정 단계에서** 서버로 전송되거나 저장되지 않습니다. 분석과 보정 시뮬레이션은 모두 이 브라우저 안에서(HTML5 Canvas) 처리되고, 새로고침하면 사진과 결과가 사라집니다. 다만 아래 **AI 시술 시뮬레이션** 버튼을 직접 누를 때만, 그 한 장이 결과 이미지를 만들기 위해 AI 제공자(Google Gemini)로 전송됩니다. 저희는 그 사진을 따로 저장하지 않으며, 생성된 이미지도 브라우저 안에만 남습니다.

### 2-4. 배포

```bash
cd work/face-quote
git add ai-mode.js index.html
git commit -m "AI 시뮬레이션 옵션 연결 (워커 프록시 · 무료 2회/일)"
git push origin main
git checkout gh-pages && git checkout main -- . && git commit -m "Deploy: AI 옵션" && git push origin gh-pages
git checkout main
```

---

## 3단계 — 켠 뒤 확인 (5분)

- [ ] 사진 올리고 시술 1개 선택 → "AI로 시술 후 사진 만들기" → **10~30초 안에** 결과가 프레임에 겹쳐 보임
- [ ] 비교 막대를 밀면 **AI 결과와 원본이 같이 갈라짐** (오버레이가 슬라이더를 따라감)
- [ ] 시술을 바꾸면 이전 AI 결과가 사라지고 "다시 생성" 안내가 뜸 (엉뚱한 조합 결과가 남지 않음)
- [ ] 같은 브라우저에서 3번째 요청 → "오늘 무료 2회를 모두 사용했습니다" 안내
- [ ] `curl .../health` 의 `today.generated`·`today.spendUsd` 가 늘어남
- [ ] 사진 없이/동의 없이 누르면 서버가 거절 (브라우저 콘솔에서 400 확인)

---

## 비용 조절 손잡이 (`wrangler.toml` → 재배포)

| 변수 | 기본값 | 의미 | 1일 최대 비용(Gemini 3.1 Flash Image 기준) |
|---|---|---|---|
| `FREE_PER_DAY` | 1 (v26) | 방문자 1명(IP)당 무료 횟수 | — |
| `GLOBAL_DAILY_BUDGET` | 10 (v26) | 하루 전체 생성 장수 | **$0.67 (약 880원)** |
| `DAILY_SPEND_CAP_USD` | 0.80 (v26) | 하루 지출 USD 상한 | **$0.80 (약 1,050원)** |
| `PRICE_PER_IMAGE_USD` | 0.067 | 지출 계산 단가 | 모델 바꾸면 같이 바꾸세요 |
| `MODEL` | gemini-3.1-flash-image | 44원짜리로 내리려면 `gemini-nano-banana-3` | **$2.02 (약 2,660원)** |
| `PROVIDER` | gemini | `openai` / `fal` / `replicate` | 모델별로 다름 |
| `FREE_PER_DAY=1` | — | 체험 1회로 줄이면 같은 예산으로 방문자 2배 | — |

> 지출은 Durable Object에 USD로 누적되고, 상한을 넘으면 **생성 자체를 거절**합니다(429).
> `/api/stats` 로 오늘 사용량을 확인할 수 있습니다:
> `curl -H "Authorization: Bearer <ADMIN_TOKEN>" .../api/stats`

---

## 롤백 (30초)

1. `index.html`에서 `<script>window.FACE_QUOTE_AI=...` 한 줄 삭제 → AI 버튼 사라지고 기존 사이트 그대로.
2. 워커까지 내리려면 `npx wrangler delete`.
3. Gemini 결제를 멈추려면 Google AI Studio 결제 계정에서 예산/결제 해제.

---

## 문제 해결

| 증상 | 원인 | 조치 |
|---|---|---|
| `no_key` (500) | secret 미설정 | `npx wrangler secret put GOOGLE_API_KEY` |
| `provider_error` 400/403 | 결제 미연결·키 권한 | AI Studio 결제 상태 확인, `wrangler tail` 로 원문 확인 |
| `no_image` | 모델이 결과 거부(얼굴 인식 실패·정책) | 다른 사진, 시술 수 줄이기 |
| `quota` (429) | 그 IP가 오늘 2회 사용 | 정상 동작. `FREE_PER_DAY` 조정 |
| `budget` (429) | 전체 일일 상한 도달 | `GLOBAL_DAILY_BUDGET` 상향 |
| CORS 오류 | `ALLOWED_ORIGINS`에 도메인 없음 | `https://uae-desk.github.io` 확인 |
| 결과가 원본과 똑같음 | 모델이 변경을 거부 | 시술 수 2~3개로, `intensity`를 `strong`으로 |

---

## 2026-12-09 밤 — strong 강도·3:4 비율 개정 (마루 실행·검증)

정현님 피드백 `"강도높여야지 똑같구만"` 반영. **워커만 재배포했고 라이브 사이트(index.html)는 그대로.**

| 항목 | 이전 | 지금 |
|---|---|---|
| 기본 강도 | `normal` | **`strong`** (`DEFAULT_INTENSITY`) — 요청에 intensity가 없으면 병원 전후 사례 수준(80~95%) |
| 비율 | `1:1` 고정 | **`ASPECT_RATIO="auto"`** — 클라이언트 값 → 사진 실제 비율(헤더에서 읽음) → 3:4. 3:4 사진은 896×1200으로 나온다 |
| 프롬프트 | 보수적(15~50%) | `strong` = 80~95%, 시술별 지시를 "누구든 1초에 알아보게" 수준으로 강화 + 눈·눈썹·코·입술·표정·수염·헤어·옷·배경·각도 100% 고정 명시 + 반환 전 자기점검 3문항 |
| `ai/ai-mode.js` | `intensity:'normal'` | `strong` + 사진 비율 자동 전송 (아직 라이브 아님) |

검증: 테스트 136건 통과 → 재배포 → 정현님 사진으로 1장 실제 생성(896×1200, 3:4, 약 88원). 결과·비교 이미지 `downloads/gemini-test-strong.png`, `downloads/gemini-test/cmp-strong-phone.png`, `downloads/gemini-test/zoom-strong.png`. 정렬 오차 2~3px, 배경 변화 0%.

---

## 2026-12-09 밤 — v26 라이브 연결 (마루 실행·검증)

정현님이 `"88"`을 선택 → **Flash(1장 88원) + 1인 하루 1회 + 하루 선착순 10명($0.80 상한)** 조건으로 라이브 반영.

| 항목 | 이전 | v26 |
|---|---|---|
| `MODEL` | gemini-3.1-flash-image | gemini-3.1-flash-image (그대로) |
| `FREE_PER_DAY` | 2 | **1** |
| `GLOBAL_DAILY_BUDGET` | 60 | **10** |
| `DAILY_SPEND_CAP_USD` | 4.00 | **0.80** |
| `PRICE_PER_IMAGE_USD` | 0.067 | 0.067 |
| `botox3` 프롬프트 | 이마·미간 주름 일반 지시 | Pro 테스트 문구 반영: "vertical glabellar frown lines (11 lines) and horizontal forehead creases are completely smoothed out" |
| 프론트 | AI 버튼 없음 | `index.html`에 `window.FACE_QUOTE_AI` + `ai/ai-mode.js?v=26`, 칩 `v26` |

- 사진 처리 문구는 `index.html` 메타 설명·트위터 설명·히어로 이용 조건·"사진은 어디로 가나요"·푸터, 그리고 `README.md`·`llms.txt`까지 사실대로 고쳤습니다(기본 분석은 브라우저, AI 버튼을 누를 때만 Gemini 전송).
- `noindex,nofollow`와 `robots.txt Disallow: /`는 그대로.
- 테스트 136건 통과 → `deploy_api.py` 재배포 → `/health` = `freePerDay:1`, `model:gemini-3.1-flash-image`.
