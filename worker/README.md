# face-quote AI 워커 (Cloudflare Workers)

정적 사이트(GitHub Pages)는 API 키를 가질 수 없어서, 키를 숨기고 호출·쿼터·프롬프트를 담당하는 프록시입니다.
**무료 플랜에서 그대로 돌아갑니다** (Workers 100k req/일, Durable Object 100k req·100k row/일).

## 파일

| 파일 | 역할 |
|---|---|
| `src/index.js` | 라우팅·검증·CORS·쿼터 예약/환불·에러 처리 (엔트리) |
| `src/prompt.js` | 시술 14종 → 영어 정밀 편집 프롬프트 조립 (부위·효과·금지 + 상충 조합 규칙 + 강도 3단계) |
| `src/providers.js` | Gemini / OpenAI / fal / Replicate 어댑터 + 공식 단가표 |
| `src/quota.js` | Durable Object: IP해시 일일 횟수·전체 장수·USD 상한·환불·peek |
| `wrangler.toml` | 배포 설정(모델·한도·CORS·DO·버스트 제한) |
| `test/worker.test.js` | 100개 검증 (Deno, fetch 모킹 · 외부 호출 없음) |

## 엔드포인트

| 메서드 | 경로 | 설명 |
|---|---|---|
| GET | `/health` | 상태·모델·단가·오늘 사용량(익명) |
| GET | `/api/quota` | 이 방문자의 남은 무료 횟수 + 리셋 시각 |
| POST | `/api/simulate` | `{image, mime?, treatments[], intensity?, aspectRatio?, consent:true}` → `{ok, image(dataURL), meta}` |
| GET | `/api/stats` | 관리자 전용 (`Authorization: Bearer ADMIN_TOKEN`) |

응답 코드: `400` 동의/시술/이미지 오류 · `413` 크기 초과 · `415` MIME · `429` 쿼터/버스트 · `502` 제공자 실패 · `500` 키 없음.

**강도·비율 기본값 (2026-12-09 밤 개정)**

| 항목 | 동작 |
|---|---|
| `intensity` | 요청에 없으면 `DEFAULT_INTENSITY`(=`strong`)로 생성. `strong` = 병원 공식 전후 사례 수준(80~95% 회복) 요구 |
| `aspectRatio` | (1) 요청 값 → (2) `ASPECT_RATIO`가 `auto`가 아니면 그 값 → (3) **사진 실제 비율**(JPEG/PNG 헤더에서 읽어 지원 비율로 스냅) → (4) `3:4`. 1:1 고정으로 3:4 사진이 잘리던 문제 해결 |
| `meta` | `intensity`, `aspectRatio`를 함께 돌려준다 |

## 테스트

```bash
# Deno 필요 (node 불필요). 이 워크스페이스에는 .deno/bin/deno 로 설치되어 있다.
/workspace/.deno/bin/deno run --allow-all test/worker.test.js
# → 통과 136 · 실패 0
```

`test/worker.test.js`는 실제 `src/*.js`를 import 해서 ① 프롬프트 조립 ② 4개 제공자 요청 형식/응답 파싱
③ 쿼터 3종 상한·환불 ④ 워커 라우팅·CORS·검증·에러를 모두 확인합니다. 네트워크는 전부 모킹되어 돈이 나가지 않습니다.

## 단가표 (코드 내 `PRICE_USD`, 2026-12-09 공식가)

| provider:model | USD/장 |
|---|---|
| `gemini:gemini-nano-banana-3` | 0.0336 |
| `gemini:gemini-3.1-flash-image` | 0.067 |
| `gemini:gemini-3-pro-image` | 0.134 |
| `openai:gpt-image-2` | 0.053 (medium 1024²) |
| `fal:fal-ai/nano-banana-2/edit` | 0.08 |
| `fal:fal-ai/nano-banana-pro/edit` | 0.15 |
| `replicate:google/nano-banana-2` | 0.067 |

## 설계 메모

- **키는 워커에만**: 브라우저 번들·HTML에 키가 절대 들어가지 않습니다.
- **IP 원문 미저장**: `SHA-256(salt:ip)` 앞 16자만 저장. `IP_SALT`는 배포 전 교체.
- **CORS 화이트리스트**: `ALLOWED_ORIGINS`. Origin은 위조 가능하므로 보안 경계로 쓰지 않고, 실제 방어는 일일 상한입니다.
- **이미지 리사이징은 브라우저에서**: Workers 무료 CPU가 10ms라 서버 리사이즈는 불가. 프론트가 1024px JPEG(보통 150~350KB)로 줄여 보내고, 워커는 크기·MIME·base64 유효성만 검사합니다. 이미 base64로 온 사진은 재인코딩하지 않고 그대로 넘깁니다(CPU 절약).
- **타임아웃 55초**: Nano Banana 계열 실제 실행이 25초 안팎(Replicate 공개 로그)이라 여유를 둔 값.
- **실패는 환불**: 제공자 오류 시 `/refund`로 사용 횟수를 되돌립니다.
- **프롬프트는 영어 고정**: 3사 모두 영어 지시에서 가장 안정적. 한국어 시술명은 트리거 키로만 씁니다.

## 배포

이 워크스페이스에는 node가 없어 `npx wrangler` 대신 **공식 REST API 업로드**를 씁니다.

```bash
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" python3 deploy_api.py          # 코드만
CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" GEMINI_API_KEY="$GEMINI_API_KEY" \
  FACE_QUOTE_ADMIN_TOKEN="$FACE_QUOTE_ADMIN_TOKEN" python3 deploy_api.py --secrets
```

현재 라이브: **https://face-quote-ai.uae-desk.workers.dev** (`/health` 확인 가능).
자세한 3단계는 `../DEPLOY_AI.md` 참고.
