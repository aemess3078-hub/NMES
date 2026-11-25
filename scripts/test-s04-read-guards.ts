/**
 * S-04 잔여 권한: 클라이언트가 직접 호출하는 조회·번호 생성 액션이 로그인(또는 리소스 READ) 없이 호출되지 않는지 확인한다.
 * 로컬 *_test DB 전용. 공개 의도 액션(로그인·가입 신청·POP 로그인·AI 상태)은 대상이 아니다.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { cleanupHarness, loginAs, prisma, seedHarness } from "./helpers/action-test-harness"

const GUARDED: Array<[string, string, string]> = [
  ["generateOrderNo", "work-order", "login"],
  ["generateSalesOrderNo", "sales-order", "login"],
  ["generateLotNo", "lot", "login"],
  ["getBomsForItem", "work-order", "login"],
  ["getBomsForItem", "costing", "login"],
  ["getRoutingsForItem", "work-order", "login"],
  ["getWorkCentersForEquipment", "equipment", "login"],
  ["bulkCheckDowntimeReasonsForDelete", "downtime-reason", "login"],
  ["bulkCheckItemCategoriesForDelete", "item-category", "login"],
  ["bulkCheckItemGroupsForDelete", "item-group", "login"],
  ["bulkCheckLocationsForDelete", "location", "login"],
  ["bulkCheckMoldsForDelete", "mold", "login"],
  ["bulkCheckDefectCodesForDelete", "quality", "login"],
  ["getRuleContextTokens", "numbering-rule", "login"],
  ["getContextCodeOptions", "numbering-rule", "login"],
  ["getOperationProgressList", "process-progress", "login"],
  ["getDailyProductionTrend", "production-progress", "login"],
  ["getSiteWithLocations", "site", "login"],
  ["getWarehousesForSite", "receiving", "login"],
  ["getHolds", "wip-hold", "login"],
  ["getSalesOrderFulfillmentStatus", "sales-order", "SALES_ORDER"],
  ["checkInventoryForSalesOrder", "sales-order", "SALES_ORDER"],
  ["getBomExportData", "bom-excel", "BOM"],
  ["getRoutingExportData", "routing-excel", "ROUTING"],
  ["getProjectIssuesByProjectOrder", "project-issue", "PROJECT_ISSUE"],
  ["getProjectIssueProjectOptions", "project-issue", "PROJECT_ISSUE"],
  ["getProjectIssueAssignableUsers", "project-issue", "PROJECT_ISSUE"],
  ["getProjectOrdersAvailableForPricing", "project-order-price", "PROJECT_PRICE"],
  ["getQuotationCandidatesForProjectOrder", "project-order-price", "PROJECT_PRICE"],
  ["getProjectOrderPricingSuggestion", "project-order-price", "PROJECT_PRICE"],
  ["getProjectStageDetail", "project-stage", "PROJECT_STAGE"],
  ["getProjectStageRoutingOptions", "project-stage", "PROJECT_STAGE"],
  ["getItemCurrentStock", "purchase-order", "PURCHASE_ORDER"],
  ["getItemPrice", "purchase-order", "PURCHASE_ORDER"],
  ["getInspectionSpecByOperation", "quality", "QUALITY_INSPECTION"],
  ["getItemPriceForCustomer", "quotation", "QUOTATION"],
  ["getMaterialReturnSites", "material-return", "PURCHASE_ORDER"],
  ["getMaterialReturnSuppliers", "material-return", "PURCHASE_ORDER"],
  ["getMaterialReturnPurchaseOrders", "material-return", "PURCHASE_ORDER"],
  ["getMaterialReturnPoItems", "material-return", "PURCHASE_ORDER"],
  ["getMaterialReturnItemOptions", "material-return", "PURCHASE_ORDER"],
  ["getMaterialReturnItemStock", "material-return", "PURCHASE_ORDER"],
]

// 빌드 매니페스트(.next/server/server-reference-manifest.json)에 노출된 액션 중 가드가 없던 것들(Phase 7 사전 점검).
const TENANT_GUARDED: Array<[string, string, string]> = [
  ["getWipInventoryRows", "work-order", "tenant"],
  ["getConfirmedProductionPlanItemsForWorkOrder", "work-order", "tenant"],
  ["generateManufacturingNo", "work-order", "tenant"],
  ["getCustomers", "sales-order", "tenant"],
  ["getItemsForSales", "sales-order", "tenant"],
  ["generateShipmentNo", "shipment", "tenant"],
  ["getPopWorkQueueRows", "pop", "tenant"],
]
const LOGIN_ONLY_LATE: Array<[string, string]> = [
  ["getSites", "work-order"],
  ["getItemsForWorkOrder", "work-order"],
  ["getEquipments", "work-order"],
]

let pass = 0
async function t(name: string, fn: () => Promise<void>) {
  try { await fn(); pass++; console.log(`PASS ${name}`) } catch (e) { console.error(`FAIL ${name}:`, e instanceof Error ? e.message || e.stack : e); process.exitCode = 1 }
}

function functionBody(source: string, fn: string): string {
  const m = new RegExp(`export async function ${fn}\\s*\\(`).exec(source)
  assert.ok(m, `${fn} not found`)
  return source.slice(m.index, m.index + 1400)
}

async function main() {
  const H = await seedHarness("s4")
  await t("G1 대상 42개 모두 본문 초입에서 로그인/READ 가드를 호출한다(소스 확인)", async () => {
    for (const [fn, mod, guard] of GUARDED) {
      const src = readFileSync(`src/lib/actions/${mod}.actions.ts`, "utf8")
      const body = functionBody(src, fn)
      const pattern = guard === "login" ? /await requireLogin\(\)/ : new RegExp(`await requireResourceReadAccess\\("${guard}"\\)`)
      assert.ok(pattern.test(body), `${mod}.${fn}: guard missing`)
    }
  })
  await t("G2 로그아웃 상태 호출은 모두 UNAUTHORIZED 로 거부된다(실제 호출)", async () => {
    loginAs(null)
    for (const [fn, mod] of GUARDED) {
      const m = require(`../src/lib/actions/${mod}.actions`) as Record<string, (...a: unknown[]) => Promise<unknown>>
      await assert.rejects(() => m[fn]("x", "y", "z"), (e: Error) => /UNAUTHORIZED|인증|권한/.test(e.message), `${mod}.${fn} must reject when logged out`)
    }
  })
  await t("G3 로그인(MANAGER)하면 로그인 전용 로더는 통과한다(번호 생성·옵션 조회)", async () => {
    loginAs(H.users.MANAGER)
    const wo = require("../src/lib/actions/work-order.actions") as typeof import("../src/lib/actions/work-order.actions")
    assert.match(await wo.generateOrderNo(H.tenantId), /^WO-\d{4}-\d{3}$/)
    const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
    assert.match(await so.generateSalesOrderNo(H.tenantId), /^SO-\d{4}-\d{3}$/)
    assert.ok(Array.isArray(await wo.getBomsForItem("none")))
  })
  await t("G4 권한 없는 역할은 리소스 READ 가드에서 거부된다(체크: 권한 행 제거한 VIEWER 의 COSTING)", async () => {
    // 행이 없으면 "미설정=허용" 이므로, 명시적으로 불허 행을 만든다.
    await prisma.rolePermission.deleteMany({ where: { tenantId: H.tenantId, role: "VIEWER", resource: "COSTING" } })
    await prisma.rolePermission.create({ data: { tenantId: H.tenantId, role: "VIEWER", resource: "COSTING", action: "READ", isAllowed: false } })
    loginAs(H.users.VIEWER)
    const c = require("../src/lib/actions/costing.actions") as typeof import("../src/lib/actions/costing.actions")
    await assert.rejects(() => c.getWorkOrdersForItem("x"), (e: Error) => !/UNAUTHORIZED/.test(e.message) && e.message.length > 0)
  })
  await t("G5 노출 액션 중 가드가 없던 11개: 소스 가드 + 로그아웃 거부 + 타 사업장 tenantId 거부", async () => {
    for (const [fn, mod] of TENANT_GUARDED) {
      const src = readFileSync(`src/lib/actions/${mod}.actions.ts`, "utf8")
      const body = functionBody(src, fn)
      // POP 모듈은 일반 RolePermission 과 분리돼 있어(test-pop-tool-usage-integrity) 세션 사업장 확인을 직접 한다.
      const ok = mod === "pop" ? /UNAUTHORIZED[\s\S]*FORBIDDEN/.test(body) : /await requireSessionTenant\(tenantId\)/.test(body)
      assert.ok(ok, `${mod}.${fn}: tenant guard missing`)
    }
    for (const [fn, mod] of LOGIN_ONLY_LATE) {
      const src = readFileSync(`src/lib/actions/${mod}.actions.ts`, "utf8")
      assert.ok(/await requireLogin\(\)/.test(functionBody(src, fn)), `${mod}.${fn}: login guard missing`)
    }
    assert.ok(/await requireSessionTenant\(params\.tenantId\)/.test(functionBody(readFileSync("src/lib/actions/routing.actions.ts", "utf8"), "validateRoutingForItem")))
    loginAs(null)
    for (const [fn, mod] of [...TENANT_GUARDED, ...LOGIN_ONLY_LATE.map(([f, m]) => [f, m, ""] as [string, string, string])]) {
      const m = require(`../src/lib/actions/${mod}.actions`) as Record<string, (...a: unknown[]) => Promise<unknown>>
      await assert.rejects(() => m[fn](H.tenantId), (e: Error) => /UNAUTHORIZED/.test(e.message), `${mod}.${fn} logged out`)
    }
    loginAs(H.users.MANAGER)
    for (const [fn, mod] of TENANT_GUARDED) {
      const m = require(`../src/lib/actions/${mod}.actions`) as Record<string, (...a: unknown[]) => Promise<unknown>>
      await assert.rejects(() => m[fn]("other-tenant"), (e: Error) => /FORBIDDEN/.test(e.message), `${mod}.${fn} other tenant`)
    }
    const so = require("../src/lib/actions/sales-order.actions") as typeof import("../src/lib/actions/sales-order.actions")
    assert.ok(Array.isArray(await so.getCustomers(H.tenantId)))
    const wo = require("../src/lib/actions/work-order.actions") as typeof import("../src/lib/actions/work-order.actions")
    assert.ok(Array.isArray(await wo.getSites()))
  })
  await cleanupHarness(H)
  console.log(`
${pass} passed`)
  await prisma.$disconnect()
}
main().catch((e) => { console.error(e); process.exit(1) })
