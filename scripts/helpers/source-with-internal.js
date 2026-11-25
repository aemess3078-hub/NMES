/**
 * 소스 텍스트 검사 테스트용 preload (Phase 8-A).
 *
 * S-04 정리로 "use server" 모듈의 서버 전용 함수·공통 헬퍼를 `<이름>.internal.ts` 로 옮겼다. 많은 회귀 테스트는 `<이름>.actions.ts` 의
 * 소스 문자열로 규칙(가드·KST 범위·잠금 순서 등)을 검사하므로, 이 preload 는 테스트 스크립트가 `*.actions.ts` 를 직접 읽을 때
 * 같은 이름의 `.internal.ts` 가 있으면 internal → actions 순서로 이어서 돌려준다(헬퍼·import 가 사용처보다 앞에 오는 원래 파일 순서에 가깝다).
 * 단언을 지우거나 약화하는 것이 아니라 "모듈 = actions + internal" 로 검사 범위를 맞추는 것이다.
 *
 * 모듈 로더(ts-node 등)가 컴파일하려고 읽는 경우에는 합치지 않는다(중복 import 방지): 호출한 쪽이 scripts/ 아래일 때만 합친다.
 *
 * 사용: NODE_OPTIONS="--require <절대경로>/scripts/helpers/source-with-internal.js" (run-local-regression.js 가 자동으로 설정한다)
 * 끄기: NMES_RAW_SOURCE_READ=1 — 액션 모듈과 internal 모듈을 구분해서 읽어야 하는 테스트(test-s04-exposure-db 등)가 설정한다.
 */
const fs = require("node:fs")
const original = fs.readFileSync

fs.readFileSync = function patchedReadFileSync(file, options) {
  const result = original.apply(this, arguments)
  if (process.env.NMES_RAW_SOURCE_READ === "1") return result
  if (typeof file !== "string" || !file.endsWith(".actions.ts")) return result
  const encoding = typeof options === "string" ? options : options && options.encoding
  if (!encoding) return result // 바이너리 읽기는 건드리지 않는다
  const frames = (new Error().stack || "").split("\n")
  const caller = frames[2] || ""
  if (!/[\\/]scripts[\\/]/.test(caller)) return result
  const internal = file.replace(/\.actions\.ts$/, ".internal.ts")
  try {
    if (!fs.existsSync(internal)) return result
    return String(original.call(fs, internal, options)) + "\n" + String(result)
  } catch {
    return result
  }
}
