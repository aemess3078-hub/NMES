/**
 * S-16: AI API 비인가 호출 차단 테스트. 외부 AI(OpenAI)는 호출하지 않는다 — `openai` 모듈을 가짜로 대체하고
 * 호출 횟수를 센다. 실제 키·실제 네트워크 호출 없음.
 */
import assert from "node:assert/strict"
import Module from "node:module"
import { NextRequest } from "next/server"
import {
  cleanupHarness, loginAs, prisma, seedHarness, setRawToken, type Harness,
} from "./helpers/action-test-harness"

let aiCalls = 0
let lastSystemPrompt = ""
class FakeOpenAI {
  chat = {
    completions: {
      create: async (args: { messages: Array<{ role: string; content: string }>; stream?: boolean }) => {
        aiCalls += 1
        lastSystemPrompt = args.messages.find((m) => m.role === "system")?.content ?? ""
        if (args.stream) {
          return (async function* () { yield { choices: [{ delta: { content: "ok" } }] } })()
        }
        return { choices: [{ message: { content: "# fake report" } }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }
      },
    },
  }
}
const moduleInternals = Module as unknown as { _load: (r: string, p: unknown, m: boolean) => unknown }
const previousLoad = moduleInternals._load
moduleInternals._load = function (request: string, parent: unknown, isMain: boolean) {
  if (request === "openai") return { __esModule: true, default: FakeOpenAI, OpenAI: FakeOpenAI }
  return previousLoad(request, parent, isMain)
}

let passed = 0
function ok(value: unknown, label: string) { assert.ok(value, label); passed += 1; console.log(`PASS ${label}`) }

function post(path: string, body: unknown) {
  return new NextRequest(`http://localhost:3000${path}`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
}

async function main() {
  const h: Harness = await seedHarness("p1ai")
  const chat = require("../src/app/api/ai-chat/stream/route") as typeof import("../src/app/api/ai-chat/stream/route")
  const report = require("../src/app/api/ai-report/route") as typeof import("../src/app/api/ai-report/route")
  const chatActions = require("../src/lib/actions/ai-chat.actions") as typeof import("../src/lib/actions/ai-chat.actions")
  const mrp = require("../src/lib/actions/mrp.actions") as typeof import("../src/lib/actions/mrp.actions")

  const convo = [{ role: "user", content: "생산 현황" }, { role: "assistant", content: "현황입니다" }]
  const emptyMrp = { planId: "p", items: [], summary: {} } as never
  try {
    // ── AI 비활성화(기본) ─────────────────────────────────────────────────────
    process.env.AI_ENABLED = "false"
    delete process.env.OPENAI_API_KEY
    loginAs(null)
    let res = await chat.POST(post("/api/ai-chat/stream", { message: "hi" }))
    ok(res.status === 401, "비로그인 + AI 비활성: chat 401 (인증이 먼저)")
    loginAs(h.users.OWNER)
    res = await chat.POST(post("/api/ai-chat/stream", { message: "hi" }))
    ok(res.status === 503, "로그인 + AI 비활성: chat 503 (AI_ENABLED 설정 유지)")
    res = await report.POST(post("/api/ai-report", { messages: convo }))
    ok(res.status === 503, "로그인 + AI 비활성: report 503")
    ok(aiCalls === 0, "AI 비활성 상태에서 외부 AI 호출 0회")

    // ── AI 활성화(가짜 키·가짜 클라이언트) ─────────────────────────────────────
    process.env.AI_ENABLED = "true"
    process.env.OPENAI_API_KEY = "test-only-not-a-real-key"
    // 가짜 openai 모듈을 쓰는 테스트임을 가드에 알린다: 로컬 시험 환경에서는 루프백 기준 주소만 허용된다(Phase 8-A).
    process.env.OPENAI_BASE_URL = "http://127.0.0.1:9"

    loginAs(null)
    res = await chat.POST(post("/api/ai-chat/stream", { message: "생산 현황 알려줘" }))
    ok(res.status === 401 && aiCalls === 0, "비로그인: chat 401, AI 호출 0회")
    res = await report.POST(post("/api/ai-report", { messages: convo }))
    ok(res.status === 401 && aiCalls === 0, "비로그인: report 401, AI 호출 0회")
    setRawToken("a.b.c")
    res = await chat.POST(post("/api/ai-chat/stream", { message: "hi" }))
    ok(res.status === 401 && aiCalls === 0, "위조 토큰: chat 401, AI 호출 0회")
    res = await report.POST(post("/api/ai-report", { messages: convo }))
    ok(res.status === 401 && aiCalls === 0, "위조 토큰: report 401, AI 호출 0회")
    const chatAction = await chatActions.sendAIChatMessage("hello")
    ok("error" in chatAction && aiCalls === 0, "위조 토큰: sendAIChatMessage 거부, AI 호출 0회")
    ok(await mrp.getAISuggestion(emptyMrp).then(() => false, () => true) && aiCalls === 0, "위조 토큰: getAISuggestion 거부, AI 호출 0회")

    for (const key of ["DEVELOPER", "OWNER", "ADMIN", "MANAGER", "OPERATOR", "VIEWER"] as const) {
      loginAs(h.users[key])
      const before = aiCalls
      res = await chat.POST(post("/api/ai-chat/stream", { message: "수주 현황 알려줘" }))
      const text = await res.text()
      ok(res.status === 200 && text.includes("[DONE]") && aiCalls === before + 1, `${key}: 정상 사용자 AI chat 동작(스트림 완료, 호출 1회)`)
    }

    // 데이터 범위: SALES_ORDER READ 가 명시적으로 막힌 역할에는 수주 요약을 넣지 않는다
    await prisma.rolePermission.deleteMany({ where: { tenantId: h.tenantId, role: "VIEWER", resource: "SALES_ORDER", action: "READ" } })
    await prisma.rolePermission.create({ data: { tenantId: h.tenantId, role: "VIEWER", resource: "SALES_ORDER", action: "READ", isAllowed: false } })
    loginAs(h.users.VIEWER)
    await (await chat.POST(post("/api/ai-chat/stream", { message: "수주 현황 알려줘" }))).text()
    ok(!lastSystemPrompt.includes("[수주현황 데이터]"), "VIEWER(SALES_ORDER READ 거부): 수주현황 데이터가 AI 컨텍스트에 포함되지 않음")
    loginAs(h.users.OWNER)
    await (await chat.POST(post("/api/ai-chat/stream", { message: "수주 현황 알려줘" }))).text()
    ok(lastSystemPrompt.includes("[수주현황 데이터]"), "OWNER: 수주현황 데이터 포함(정상 기능 유지)")

    // report
    const beforeReport = aiCalls
    res = await report.POST(post("/api/ai-report", { messages: convo }))
    ok(res.status === 200 && (await res.json()).content.includes("fake report") && aiCalls === beforeReport + 1, "로그인: ai-report 정상 동작")
    res = await report.POST(post("/api/ai-report", { messages: Array.from({ length: 61 }, (_, i) => ({ role: i % 2 ? "assistant" : "user", content: "x" })) }))
    ok(res.status === 413 && aiCalls === beforeReport + 1, "과도하게 큰 report 요청은 413, AI 호출 증가 없음")
    res = await report.POST(post("/api/ai-report", { messages: [{ role: "user", content: "x".repeat(81000) }, { role: "assistant", content: "y" }] }))
    ok(res.status === 413 && aiCalls === beforeReport + 1, "총 글자 수 초과 report 요청은 413")

    // server actions
    const okAction = await chatActions.sendAIChatMessage("hello")
    ok(!("error" in okAction) || !/로그인/.test(String((okAction as { error?: string }).error)), "로그인: sendAIChatMessage 인증 통과")

    // 키/비밀이 응답에 노출되지 않는다
    res = await chat.POST(post("/api/ai-chat/stream", { message: "hi" }))
    ok(!(await res.text()).includes("test-only-not-a-real-key"), "응답에 API 키가 노출되지 않음")

    console.log(`\nai api authorization: ${passed} PASS`)
  } finally {
    process.env.AI_ENABLED = "false"
    await cleanupHarness(h)
    await prisma.$disconnect()
  }
}
main().catch((e) => { console.error(e); process.exit(1) })
