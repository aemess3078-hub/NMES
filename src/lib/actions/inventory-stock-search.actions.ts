"use server"

/**
 * 재고현황·자재재고현황 서버 검색·페이지·전체 엑셀. 계산은 inventory/stock-query.server 가 하고, 여기서는 권한(INVENTORY 조회)과 입력 정규화만 한다.
 */
import { getTenantId } from "@/lib/auth"
import { requireResourceReadAccess } from "@/lib/auth/role-permissions"
import { actionError, actionOk, type ActionResult } from "@/lib/errors/action-result"
import { UserError } from "@/lib/errors/user-error"
import {
  exportStockGroups,
  getStockFilterOptions,
  queryStockPage,
  type StockGroup,
  type StockPageResult,
  type StockQueryParams,
} from "@/lib/inventory/stock-query.server"

/** 서버 컴포넌트(페이지)가 부르는 한 페이지 조회. 권한이 없으면 던진다(기존 grouped 조회와 같은 동작). */
export async function getStockPage(params: StockQueryParams): Promise<StockPageResult> {
  await requireResourceReadAccess("INVENTORY")
  const tenantId = await getTenantId()
  return queryStockPage(tenantId, params)
}

export async function getStockFilters() {
  await requireResourceReadAccess("INVENTORY")
  const tenantId = await getTenantId()
  return getStockFilterOptions(tenantId)
}

/** 검색·필터 조건에 맞는 전체 결과(페이지 구분 없음). 상한을 넘으면 거부하고 조건을 좁히도록 안내한다. */
export async function exportStockResult(params: StockQueryParams): Promise<ActionResult<{ groups: StockGroup[]; lines: number; groupsCount: number }>> {
  try {
    await requireResourceReadAccess("INVENTORY")
    const tenantId = await getTenantId()
    const result = await exportStockGroups(tenantId, params)
    if (!result.ok) {
      throw new UserError(`조회 결과가 ${result.lines.toLocaleString("ko-KR")}행이라 다운로드 상한(${result.max.toLocaleString("ko-KR")}행)을 넘습니다. 검색어·사업장·창고·품목유형으로 범위를 줄여 다시 내려받아 주세요.`, "EXPORT_LIMIT")
    }
    return actionOk({ groups: result.groups, lines: result.lines, groupsCount: result.groupsCount })
  } catch (e) {
    return actionError(e, "재고를 내려받지 못했습니다. 잠시 후 다시 시도해 주세요.", "exportStockResult")
  }
}
