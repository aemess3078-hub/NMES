/**
 * 로컬 시험 서버가 운영 Supabase·OpenAI 등 외부 서비스에 연결되지 않도록 막는 fail-closed 가드 (Phase 8-A 사고 재발 방지).
 *
 * 배경: 환경변수를 `delete` 로 지우기만 하면 Next 가 프로젝트의 `.env.local` 등에서 실제 값을 다시 읽는다.
 * 그래서 이 가드는 "Next 가 실제로 쓰게 될 값"(= .env 파일들 위에 프로세스 환경변수를 덮은 결과)을 계산해서,
 * 거기에 외부 서비스 값(Supabase URL/ref/호스트·서비스 키·관리 토큰, OpenAI 키)이 있으면 **실행을 거부**한다.
 * 파일을 지우거나 값을 덮어쓰는 것에 의존하지 않고, 덮어쓰지 못한 값이 하나라도 있으면 막는다.
 *
 * 값 자체는 어떤 출력·오류 메시지에도 넣지 않는다(키 이름과 종류만).
 */
const fs = require("node:fs")
const path = require("node:path")

// 알려진 청운·고객 Supabase 프로젝트 ref (운영 가능성이 있는 값은 무조건 차단)
const KNOWN_REMOTE_REFS = ["exampleprojectref0003", "exampleprojectref0001", "exampleprojectref0002"]

const LOOPBACK_HOST = /^(127\.0\.0\.1|localhost|\[::1\]|::1)$/i

const RULES = [
  { kind: "supabase-host", test: (v) => /(^|[/@.])([a-z0-9]{20})\.(supabase\.(co|com)|pooler\.supabase\.com)\b/i.test(v) || /pooler\.supabase\.com/i.test(v) || /\bapi\.supabase\.com\b/i.test(v) },
  { kind: "known-project-ref", test: (v) => KNOWN_REMOTE_REFS.some((r) => v.includes(r)) },
  { kind: "service-jwt", test: (v) => /^eyJ[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{15,}\.[A-Za-z0-9_-]{10,}$/.test(v.trim()) },
  { kind: "management-token", test: (v) => /^sbp_[A-Za-z0-9]{20,}/.test(v.trim()) },
  { kind: "openai-key", test: (v) => /^sk-[A-Za-z0-9_-]{20,}/.test(v.trim()) },
  { kind: "postgres-remote-host", test: (v) => /^postgres(ql)?:\/\//i.test(v) && !/@(127\.0\.0\.1|localhost|\[::1\])(:|\/|\?|$)/i.test(v) },
]

// 값을 점검하지 않아도 되는 키(해시·시크릿이 아니라 설정값이거나 로컬 전용 값)
const IGNORED_KEYS = new Set(["JWT_SECRET", "POP_PIN_SECRET", "POP_WORKER_SESSION_SECRET"])

function parseEnvText(text) {
  const out = {}
  for (const raw of String(text).split(/\r?\n/)) {
    const line = raw.trim()
    if (!line || line.startsWith("#")) continue
    const m = /^(?:export\s+)?([A-Za-z_][A-Za-z0-9_]*)\s*=\s*(.*)$/.exec(line)
    if (!m) continue
    let v = m[2].trim()
    if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) v = v.slice(1, -1)
    else v = v.replace(/\s+#.*$/, "")
    out[m[1]] = v
  }
  return out
}

/** Next 가 해당 모드에서 읽는 .env 파일 목록(앞쪽이 우선). 존재하는 파일만 돌려준다. */
function nextEnvFiles(root, mode) {
  const names = mode === "production"
    ? [".env.production.local", ".env.local", ".env.production", ".env"]
    : mode === "test"
      ? [".env.test.local", ".env.test", ".env"]
      : [".env.development.local", ".env.local", ".env.development", ".env"]
  return names.map((n) => path.join(root, n)).filter((p) => fs.existsSync(p))
}

/** Next 가 실제로 쓰게 될 환경 = (.env 파일들, 앞쪽 우선) 위에 프로세스 환경변수(정의된 값 우선)를 덮은 결과. */
function effectiveEnv(root, mode, childEnv) {
  const fromFiles = {}
  for (const file of nextEnvFiles(root, mode).reverse()) Object.assign(fromFiles, parseEnvText(fs.readFileSync(file, "utf8")))
  const merged = { ...fromFiles }
  for (const [k, v] of Object.entries(childEnv || {})) if (v !== undefined) merged[k] = v
  return { merged, fromFiles }
}

/** 외부 서비스 값으로 보이는 항목을 {key, kind, source} 로만 돌려준다(값은 담지 않는다). */
function findRemoteServiceValues(merged, fromFiles = {}, childEnv = {}) {
  const hits = []
  for (const [key, value] of Object.entries(merged)) {
    if (IGNORED_KEYS.has(key) || typeof value !== "string" || value === "") continue
    // 닿을 수 없는 로컬 값(루프백 URL·자리표시)은 통과
    if (/^local-disabled$/.test(value)) continue
    try { if (/^https?:\/\//i.test(value) && LOOPBACK_HOST.test(new URL(value).hostname)) continue } catch { /* 그대로 규칙 검사 */ }
    for (const rule of RULES) {
      if (rule.test(value)) {
        const source = childEnv[key] !== undefined ? "process-env" : key in fromFiles ? "env-file" : "unknown"
        hits.push({ key, kind: rule.kind, source })
        break
      }
    }
  }
  return hits
}

/**
 * 로컬 서버를 띄우기 전에 호출한다. 외부 서비스 값이 하나라도 남아 있으면 예외를 던진다(키 이름만 포함).
 * @param {string} root 프로젝트 루트(Next 가 .env 를 읽는 위치)
 * @param {"development"|"production"|"test"} mode
 * @param {Record<string, string|undefined>} childEnv 자식 프로세스에 줄 환경변수
 */
function assertNoRemoteServiceEnv(root, mode, childEnv) {
  const { merged, fromFiles } = effectiveEnv(root, mode, childEnv)
  const hits = findRemoteServiceValues(merged, fromFiles, childEnv)
  if (hits.length) {
    const list = hits.map((h) => `${h.key}(${h.kind}, ${h.source})`).join(", ")
    const err = new Error(
      `REFUSED: 로컬 시험 서버가 외부 서비스에 연결될 수 있어 실행하지 않습니다 — ${list}. ` +
        "해당 값을 닿을 수 없는 로컬 값(예: http://127.0.0.1:9, local-disabled)으로 고정하거나 .env 파일에서 제거하세요(값은 출력하지 않음).",
    )
    err.code = "REMOTE_ENV_REFUSED"
    err.hits = hits
    throw err
  }
  return { checkedFiles: nextEnvFiles(root, mode).map((p) => path.basename(p)) }
}

module.exports = { assertNoRemoteServiceEnv, effectiveEnv, findRemoteServiceValues, parseEnvText, nextEnvFiles, KNOWN_REMOTE_REFS }
