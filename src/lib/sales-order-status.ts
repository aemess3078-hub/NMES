/**
 * 수주 상태 전이 규칙 (A-13). 'use server' 없음, DB 접근 없음.
 *
 * 화면/서버 액션이 수동으로 바꾸는 상태만 다룬다. 생산의뢰·생산계획 취소·출하 처리가 바꾸는 상태
 * (IN_PRODUCTION, PARTIAL_SHIPPED, SHIPPED)는 해당 업무 코드가 직접 갱신하므로 이 표의 영향을 받지 않는다.
 */
import { UserError } from "@/lib/errors/user-error"

export type SalesOrderStatusValue =
  | "DRAFT" | "CONFIRMED" | "IN_PRODUCTION" | "PARTIAL_SHIPPED" | "SHIPPED" | "CLOSED" | "CANCELLED"

export const SALES_ORDER_STATUS_LABEL: Record<SalesOrderStatusValue, string> = {
  DRAFT: "작성중",
  CONFIRMED: "확정",
  IN_PRODUCTION: "생산중",
  PARTIAL_SHIPPED: "부분출하",
  SHIPPED: "출하완료",
  CLOSED: "종결",
  CANCELLED: "취소",
}

/** 수동 전이 허용표. 같은 상태로의 저장(헤더만 수정)은 항상 허용된다. */
const MANUAL_TRANSITIONS: Record<SalesOrderStatusValue, SalesOrderStatusValue[]> = {
  DRAFT: ["CONFIRMED", "CANCELLED"],
  CONFIRMED: ["DRAFT", "CANCELLED"],
  IN_PRODUCTION: ["CANCELLED"],
  PARTIAL_SHIPPED: [],
  SHIPPED: ["CLOSED"],
  CLOSED: [],
  CANCELLED: [],
}

export type SalesOrderFollowUps = {
  /** 취소되지 않은 생산계획 품목 수 */
  activePlanItems: number
  /** 취소·삭제 이력까지 포함한 생산계획 품목 수(삭제 시 FK 참조) */
  anyPlanItems: number
  /** 취소되지 않은 작업지시 수 */
  activeWorkOrders: number
  /** 취소되지 않은 출하 수 */
  activeShipments: number
  /** 취소 포함 출하 수 */
  anyShipments: number
  projectOrders: number
  projectPrices: number
  /** 생산·출하 실적이 있는 수주 품목 수 */
  itemsWithProgress: number
}

export function hasActiveFollowUps(f: SalesOrderFollowUps): boolean {
  return f.activePlanItems + f.activeWorkOrders + f.activeShipments + f.projectOrders + f.projectPrices + f.itemsWithProgress > 0
}

export function hasAnyReferences(f: SalesOrderFollowUps): boolean {
  return f.anyPlanItems + f.anyShipments + f.projectOrders + f.projectPrices > 0
}

export function describeFollowUps(f: SalesOrderFollowUps, includeCancelled = false): string {
  const parts: string[] = []
  const plans = includeCancelled ? f.anyPlanItems : f.activePlanItems
  const shipments = includeCancelled ? f.anyShipments : f.activeShipments
  if (plans > 0) parts.push(`생산계획 ${plans}건`)
  if (f.activeWorkOrders > 0) parts.push(`작업지시 ${f.activeWorkOrders}건`)
  if (shipments > 0) parts.push(`출하 ${shipments}건`)
  if (f.projectOrders > 0) parts.push(`프로젝트 수주 ${f.projectOrders}건`)
  if (f.projectPrices > 0) parts.push(`프로젝트 단가정보 ${f.projectPrices}건`)
  if (!includeCancelled && f.itemsWithProgress > 0) parts.push(`생산·출하 실적이 있는 품목 ${f.itemsWithProgress}개`)
  return parts.join(", ")
}

/** 화면의 상태 선택지에 쓰는, 현재 상태에서 수동으로 바꿀 수 있는 대상 목록(현재 상태 포함). */
export function manualStatusOptions(current: SalesOrderStatusValue): SalesOrderStatusValue[] {
  return [current, ...MANUAL_TRANSITIONS[current]]
}

/** 수동 상태 변경 검증. 위반하면 업무 메시지(UserError)를 던진다. */
export function assertManualStatusChange(
  from: SalesOrderStatusValue,
  to: SalesOrderStatusValue,
  followUps: SalesOrderFollowUps,
): void {
  if (from === to) return
  if (!MANUAL_TRANSITIONS[from].includes(to)) {
    throw new UserError(
      `'${SALES_ORDER_STATUS_LABEL[from]}' 상태의 수주는 '${SALES_ORDER_STATUS_LABEL[to]}' 상태로 직접 변경할 수 없습니다.`,
      "SO_STATUS_TRANSITION",
    )
  }
  if ((to === "CANCELLED" || to === "DRAFT") && hasActiveFollowUps(followUps)) {
    throw new UserError(
      `후속 업무가 진행된 수주는 '${SALES_ORDER_STATUS_LABEL[to]}' 상태로 바꿀 수 없습니다. (${describeFollowUps(followUps)}) 먼저 후속 문서를 취소해 주세요.`,
      "SO_HAS_FOLLOW_UPS",
    )
  }
}

/** 삭제 가능 여부. 수주 자체와 아무 문서도 연결되지 않은 경우에만 삭제할 수 있다. */
export function assertDeletable(status: SalesOrderStatusValue, followUps: SalesOrderFollowUps): void {
  if (status !== "DRAFT" && status !== "CONFIRMED" && status !== "CANCELLED") {
    throw new UserError(`'${SALES_ORDER_STATUS_LABEL[status]}' 상태의 수주는 삭제할 수 없습니다. 취소 처리를 이용해 주세요.`, "SO_DELETE_STATUS")
  }
  if (hasActiveFollowUps(followUps) || hasAnyReferences(followUps)) {
    throw new UserError(
      `다른 업무 문서가 연결된 수주는 삭제할 수 없습니다. (${describeFollowUps(followUps, true)}) 취소 처리를 이용해 주세요.`,
      "SO_DELETE_REFERENCED",
    )
  }
}

/**
 * 품목(품목·수량·납기) 직접 수정 가능 여부 (R-3).
 *  - 작성중: 항상 가능.
 *  - 확정: 후속 문서(생산계획·작업지시·출하·프로젝트 수주/단가)가 없고 생산·출하 실적도 없을 때만 가능(작성중으로 되돌릴 필요 없음).
 *    취소된 생산계획·출하 이력도 품목 ID 를 참조하므로 "연결 이력이 있으면" 수정하지 않는다.
 *  - 그 밖의 상태(생산중 이후 등)는 수정할 수 없다.
 */
export function canEditSalesOrderItems(status: SalesOrderStatusValue, followUps: SalesOrderFollowUps): boolean {
  if (status === "DRAFT") return true
  if (status === "CONFIRMED") return !hasActiveFollowUps(followUps) && !hasAnyReferences(followUps)
  return false
}

export function isTerminalStatus(status: SalesOrderStatusValue): boolean {
  return status === "CLOSED" || status === "CANCELLED"
}
