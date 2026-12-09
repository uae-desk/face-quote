"""face-quote AI 워커 — Cloudflare 공식 REST API 배포 스크립트 (node/wrangler 불필요)

이 워크스페이스에는 node가 없어 `npx wrangler deploy`를 쓸 수 없습니다.
이 스크립트는 wrangler가 보내는 것과 동일한 multipart 업로드를 직접 만들어
`PUT /accounts/{account_id}/workers/scripts/{name}` 로 보냅니다.

준비물 (모두 vault에 저장되어 있음)
  CLOUDFLARE_API_TOKEN      Workers Scripts:Edit 권한이 있는 API 토큰
  GEMINI_API_KEY            시크릿을 밀어넣을 때만 필요 (--secrets)
  FACE_QUOTE_ADMIN_TOKEN    시크릿을 밀어넣을 때만 필요 (--secrets)

사용
  CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" python3 deploy_api.py            # 코드만 배포
  CLOUDFLARE_API_TOKEN="$CLOUDFLARE_API_TOKEN" GEMINI_API_KEY="$GEMINI_API_KEY" \
    FACE_QUOTE_ADMIN_TOKEN="$FACE_QUOTE_ADMIN_TOKEN" python3 deploy_api.py --secrets   # + 시크릿

배포 후 자동으로 workers.dev 라우트를 켭니다(이미 켜져 있으면 그대로).
"""
import json
import os
import pathlib
import sys
import tomllib
import urllib.error
import urllib.request
import uuid

ROOT = pathlib.Path(__file__).resolve().parent
ACCOUNT_ID = os.environ.get("CF_ACCOUNT_ID", "a3e86954b5d5564a0bfc5640da4d290e")
TOKEN = os.environ.get("CLOUDFLARE_API_TOKEN", "")
MODULES = ["index.js", "prompt.js", "providers.js", "quota.js", "vision.js", "legal.js"]
API = "https://api.cloudflare.com/client/v4"


def call(method, path, body=None, ctype="application/json"):
    req = urllib.request.Request(
        API + path,
        data=body,
        method=method,
        headers={"Authorization": f"Bearer {TOKEN}", "Content-Type": ctype},
    )
    try:
        with urllib.request.urlopen(req, timeout=120) as r:
            return r.status, json.loads(r.read())
    except urllib.error.HTTPError as e:
        raw = e.read().decode(errors="replace")
        try:
            return e.code, json.loads(raw)
        except Exception:
            return e.code, {"raw": raw[:800]}


def build_metadata(cfg):
    bindings = [{"type": "plain_text", "name": k, "text": str(v)} for k, v in cfg.get("vars", {}).items()]
    for b in cfg.get("durable_objects", {}).get("bindings", []):
        bindings.append({"type": "durable_object_namespace", "name": b["name"], "class_name": b["class_name"]})
    for r in cfg.get("ratelimits", []):
        bindings.append({
            "type": "ratelimit",
            "name": r["name"],
            "namespace_id": str(r["namespace_id"]),
            "simple": {"limit": r["simple"]["limit"], "period": r["simple"]["period"]},
        })
    migrations = {}
    for m in cfg.get("migrations", []):
        if "new_sqlite_classes" in m:
            migrations = {"new_tag": m["tag"], "new_sqlite_classes": m["new_sqlite_classes"]}
        elif "new_classes" in m:
            migrations = {"new_tag": m["tag"], "new_classes": m["new_classes"]}
    return {
        "main_module": "index.js",
        "compatibility_date": cfg["compatibility_date"],
        "bindings": bindings,
        "migrations": migrations,
        "observability": {"enabled": True},
    }


def upload(cfg, migrations_override=None):
    meta = build_metadata(cfg)
    if migrations_override is not None:
        meta["migrations"] = migrations_override
    boundary = "----facequote" + uuid.uuid4().hex
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="metadata"; filename="metadata"\r\n'
        f"Content-Type: application/json\r\n\r\n{json.dumps(meta)}\r\n".encode()
    ]
    for f in MODULES:
        data = (ROOT / "src" / f).read_bytes()
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{f}"; filename="{f}"\r\n'
            f"Content-Type: application/javascript+module\r\n\r\n".encode() + data + b"\r\n"
        )
    parts.append(f"--{boundary}--\r\n".encode())
    path = f"/accounts/{ACCOUNT_ID}/workers/scripts/{cfg['name']}"
    status, out = call("PUT", path, b"".join(parts), f"multipart/form-data; boundary={boundary}")
    ok = status == 200 and out.get("success")

    # 이미 적용된 마이그레이션을 다시 보내면 10079(태그 불일치)가 난다.
    # 그때는 이전 태그 = 새 태그로 "변경 없음"을 알려 재배포한다.
    if not ok and any(e.get("code") == 10079 for e in out.get("errors", [])):
        tag = meta["migrations"].get("new_tag")
        print(f"upload: 마이그레이션 태그 {tag} 이미 적용됨 → 변경 없음으로 재시도")
        status, out, ok = upload_noop_retry(cfg, path, tag)

    print(f"upload: HTTP {status} success={ok}")
    if not ok:
        print(json.dumps(out.get("errors", out), ensure_ascii=False)[:1500])
        return False
    status, out = call("POST", f"/accounts/{ACCOUNT_ID}/workers/scripts/{cfg['name']}/subdomain",
                       json.dumps({"enabled": True, "previews_enabled": False}).encode())
    print(f"workers.dev route: HTTP {status} {out.get('result')}")
    return True


def upload_noop_retry(cfg, path, tag):
    """migrations 를 {old_tag: tag, new_tag: tag} 로만 보내 스크립트 본문만 갱신한다."""
    old = build_metadata(cfg)
    boundary = "----facequote" + uuid.uuid4().hex
    meta = dict(old)
    meta["migrations"] = {"old_tag": tag, "new_tag": tag}
    parts = [
        f'--{boundary}\r\nContent-Disposition: form-data; name="metadata"; filename="metadata"\r\n'
        f"Content-Type: application/json\r\n\r\n{json.dumps(meta)}\r\n".encode()
    ]
    for f in MODULES:
        data = (ROOT / "src" / f).read_bytes()
        parts.append(
            f'--{boundary}\r\nContent-Disposition: form-data; name="{f}"; filename="{f}"\r\n'
            f"Content-Type: application/javascript+module\r\n\r\n".encode() + data + b"\r\n"
        )
    parts.append(f"--{boundary}--\r\n".encode())
    status, out = call("PUT", path, b"".join(parts), f"multipart/form-data; boundary={boundary}")
    return status, out, (status == 200 and out.get("success"))


def push_secrets():
    pairs = [("GOOGLE_API_KEY", os.environ.get("GEMINI_API_KEY")),
             ("ADMIN_TOKEN", os.environ.get("FACE_QUOTE_ADMIN_TOKEN"))]
    for name, value in pairs:
        if not value:
            print(f"secret {name}: 환경변수 없음 — 건너뜀")
            continue
        body = json.dumps({"name": name, "text": value, "type": "secret_text"}).encode()
        status, out = call("PUT", f"/accounts/{ACCOUNT_ID}/workers/scripts/{tomllib.loads((ROOT / 'wrangler.toml').read_text())['name']}/secrets", body)
        print(f"secret {name}: HTTP {status} success={out.get('success')}")


def main():
    if not TOKEN:
        sys.exit("CLOUDFLARE_API_TOKEN 이 없습니다 (vault의 CLOUDFLARE_API_TOKEN).")
    cfg = tomllib.loads((ROOT / "wrangler.toml").read_text())
    if not upload(cfg):
        sys.exit(1)
    if "--secrets" in sys.argv:
        push_secrets()
    print(f"live: https://{cfg['name']}.uae-desk.workers.dev/health")


if __name__ == "__main__":
    main()
