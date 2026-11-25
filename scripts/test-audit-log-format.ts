// 감사로그 표시 계층(src/lib/audit-log-format.ts) 단위 검증. DB 접속 없이 실행된다.
//   npm run test:audit-log-format
import assert from "node:assert/strict"
import {
  formatAuditChangesAsText,
  formatAuditValue,
  getAuditChanges,
  getAuditSummary,
  maskAuditData,
  type AuditFormatInput,
} from "../src/lib/audit-log-format"

function input(partial: Partial<AuditFormatInput>): AuditFormatInput {
  return {
    entityType: "TenantUser",
    action: "CREATE",
    actorName: "개발자(test)",
    beforeData: null,
    afterData: null,
    ...partial,
  }
}

const rowMap = (i: AuditFormatInput) => {
  const { rows } = getAuditChanges(i)
  return Object.fromEntries(rows.map((r) => [r.label, r]))
}

let passed = 0
function check(name: string, fn: () => void) {
  fn()
  passed++
  console.log(`  ✓ ${name}`)
}

// CASE 1. 가입 신청 승인 (before 없음 / after 있음)
check("CASE 1 가입 승인: after 항목만 한글로 표시", () => {
  const i = input({
    entityType: "SignupRequest",
    action: "APPROVE",
    targetLabel: "테스트 / cwc@cwc.co.kr",
    afterData: {
      name: "테스트",
      email: "cwc@cwc.co.kr",
      loginId: "admin",
      profileId: "cmuvy0abcdefghijklmnopqr",
      grantedRole: "OWNER",
      mustChangePw: false,
      popPinConfigured: true,
    },
  })
  const { mode, rows } = getAuditChanges(i)
  assert.equal(mode, "create")
  const m = rowMap(i)
  assert.equal(m["이름"].after?.text, "테스트")
  assert.equal(m["로그인 ID"].after?.text, "admin")
  assert.equal(m["이메일"].after?.text, "cwc@cwc.co.kr")
  assert.equal(m["사용자 권한"].after?.text, "오너")
  assert.equal(m["비밀번호 변경 필요"].after?.text, "불필요")
  assert.equal(m["POP PIN"].after?.text, "설정됨")
  assert.ok(rows.every((r) => r.before === null), "생성 로그의 변경 전은 '-'")
  assert.match(getAuditSummary(i), /가입 신청을 승인했습니다/)
})

// CASE 2. 수정: 실제로 바뀐 필드만
check("CASE 2 사용자 수정: 변경된 항목만 표시", () => {
  const i = input({
    action: "UPDATE",
    beforeData: { name: "김철수", email: "a@a.com", role: "OPERATOR" },
    afterData: { name: "김철수", email: "a@a.com", role: "ADMIN" },
  })
  const { rows } = getAuditChanges(i)
  assert.equal(rows.length, 1)
  assert.equal(rows[0].label, "권한")
})

// CASE 3. 권한 변경
check("CASE 3 권한 변경: 코드가 역할명으로 표시", () => {
  const i = input({
    action: "UPDATE",
    targetLabel: "김철수",
    beforeData: { name: "김철수", role: "OPERATOR" },
    afterData: { name: "김철수", role: "ADMIN" },
  })
  const { rows } = getAuditChanges(i)
  assert.equal(rows[0].before?.text, "작업자")
  assert.equal(rows[0].after?.text, "관리자")
  assert.match(getAuditSummary(i), /김철수 사용자의 권한을 작업자에서 관리자로 변경했습니다/)
})

// CASE 4. 삭제
check("CASE 4 삭제: before 만 표시", () => {
  const i = input({ action: "DELETE", beforeData: { name: "홍길동", email: "h@h.com" }, afterData: null })
  const { mode, rows } = getAuditChanges(i)
  assert.equal(mode, "delete")
  assert.ok(rows.length >= 2 && rows.every((r) => r.after === null && r.before !== null))
  assert.match(getAuditSummary(i), /삭제했습니다/)
})

// CASE 5. boolean
check("CASE 5 boolean: true/false 원문 미노출", () => {
  const i = input({ entityType: "Equipment", action: "UPDATE", beforeData: { isActive: false, isDefault: true }, afterData: { isActive: true, isDefault: false } })
  const text = formatAuditChangesAsText(i)
  assert.ok(!/\btrue\b|\bfalse\b/.test(text), text)
  assert.match(text, /사용 여부: 미사용 → 사용/)
  assert.match(text, /기본 여부: 예 → 아니오/)
})

// CASE 6. 내부 ID
check("CASE 6 내부 ID: profileId/userId/tenantId 등 숨김, 이름으로 대체", () => {
  const i = input({
    entityType: "Item",
    action: "UPDATE",
    refNames: { cmuvy0siteidabcdefghijkl: "청운커팅 공장", cmuvy0itemidabcdefghijkl: "ITEM-001 / 샤프트" },
    beforeData: { id: "cmuvy0abcdefghijklmnopqr", userId: "cmuvy0abcdefghijklmnopqr", tenantId: "cheongun-cutting", siteId: "cmuvy0siteidabcdefghijkl", itemId: "cmuvy0itemidabcdefghijkl", status: "ACTIVE" },
    afterData: { id: "cmuvy0abcdefghijklmnopqr", userId: "cmuvy0abcdefghijklmnopqr", tenantId: "cheongun-cutting", siteId: "cmuvy0siteidabcdefghijkl", itemId: "cmuvy0itemidabcdefghijkl", status: "INACTIVE" },
  })
  const text = formatAuditChangesAsText(i)
  assert.ok(!text.includes("cmuvy0"), text)
  assert.ok(!/profileId|userId|tenantId/.test(text))
  const create = input({
    entityType: "Item",
    action: "CREATE",
    refNames: { cmuvy0siteidabcdefghijkl: "청운커팅 공장", cmuvy0itemidabcdefghijkl: "ITEM-001 / 샤프트" },
    afterData: { siteId: "cmuvy0siteidabcdefghijkl", itemId: "cmuvy0itemidabcdefghijkl", profileId: "cmuvy0xxxxxxxxxxxxxxxxxx" },
  })
  const m = rowMap(create)
  assert.equal(m["사업장"].after?.text, "청운커팅 공장")
  assert.equal(m["품목"].after?.text, "ITEM-001 / 샤프트")
  assert.equal(Object.keys(m).length, 2, "profileId 는 숨김")
  // 이름을 못 찾은 참조 ID 는 값 자체를 노출하지 않는다
  const unknown = input({ action: "CREATE", afterData: { siteId: "cmuvy0unknownunknownunkn" } })
  assert.equal(getAuditChanges(unknown).rows.length, 0)
})

// CASE 7. 복잡한 object / array
check("CASE 7 배열/객체: [object Object]·긴 JSON 한 줄 금지", () => {
  const i = input({
    entityType: "RolePermission",
    action: "UPDATE",
    beforeData: {
      count: 2,
      permissions: [
        { id: "x1", role: "OPERATOR", resource: "ITEM", action: "READ", isAllowed: true },
        { id: "x2", role: "OPERATOR", resource: "ITEM", action: "UPDATE", isAllowed: false },
      ],
    },
    afterData: {
      count: 2,
      permissions: [
        { id: "x1", role: "OPERATOR", resource: "ITEM", action: "READ", isAllowed: true },
        { id: "x2", role: "OPERATOR", resource: "ITEM", action: "UPDATE", isAllowed: true },
      ],
    },
  })
  const { rows } = getAuditChanges(i)
  assert.equal(rows.length, 1, "허용 여부가 바뀐 권한만")
  assert.equal(rows[0].after?.lines?.[0], "작업자 · 품목정보 · 수정: 허용")
  const nested = formatAuditValue("items", [{ itemId: "a", qty: 3, deep: { a: { b: { c: 1 } } } }, { qty: 5 }])
  assert.ok(!nested.text.includes("[object Object]"))
  assert.ok(nested.lines?.every((l) => !l.includes("[object Object]")))
  assert.deepEqual(formatAuditValue("tags", ["A", "B"]).text, "A, B")
})

// CASE 8. 알 수 없는 새 필드
check("CASE 8 미등록 필드: 오류 없이 fallback 라벨", () => {
  const i = input({
    entityType: "BrandNewEntity",
    action: "CREATE",
    afterData: { someNewFieldName: "값", weird_snake_field: 3, nested: { a: 1 }, nothing: null, list: [] },
  })
  const m = rowMap(i)
  assert.equal(m["Some New Field Name"].after?.text, "값")
  assert.equal(m["Weird snake field"].after?.text, "3")
  assert.ok(getAuditSummary(i).length > 0)
  assert.doesNotThrow(() => getAuditChanges(input({ beforeData: "string" as unknown, afterData: 42 as unknown })))
})

// CASE 9. 민감정보
check("CASE 9 민감정보: password/token/PIN 원문 미노출", () => {
  const i = input({
    entityType: "UserCredential",
    action: "UPDATE",
    afterData: {
      passwordReset: true,
      mustChangePw: true,
      password: "Plain@1234",
      passwordHash: "$2a$12$abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc",
      popPin: "1234",
      popPinHash: "xyz",
      popPinFingerprint: "fp",
      accessToken: "tok",
      note: "$2a$12$abcdefghijklmnopqrstuvwxyzabcdefghijklmnopqrstuvwxyzabc",
    },
  })
  const text = formatAuditChangesAsText(i)
  for (const secret of ["Plain@1234", "$2a$12$", "1234", "tok", "fp"]) assert.ok(!text.includes(secret), `${secret} leaked: ${text}`)
  assert.match(text, /비밀번호 초기화: 초기화함/)
  assert.match(getAuditSummary(i), /비밀번호를 초기화했습니다/)
  const raw = JSON.stringify(maskAuditData(i.afterData))
  for (const secret of ["Plain@1234", "$2a$12$", "\"1234\"", "tok"]) assert.ok(!raw.includes(secret), `${secret} leaked in raw: ${raw}`)
})

console.log(`\naudit-log-format: ${passed}/9 cases passed`)
