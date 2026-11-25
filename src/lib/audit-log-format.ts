// 감사로그(AuditLog) 표시 계층 — "JSON 데이터 → 사람이 이해할 수 있는 변경 내역" 변환을 한 곳에서 관리한다.
//
// DB에는 기존처럼 beforeData / afterData(JSON)를 그대로 저장하고, 이 파일의 순수 함수들이
// 화면/엑셀 표시용으로만 변환한다. 서버/클라이언트 어디서든 import 가능하도록 'use server'/Prisma 런타임
// 의존이 없다(타입만 사용).
//
//   formatAuditFieldLabel()  필드 key → 한글 항목명
//   formatAuditValue()       값 → 사람이 읽을 수 있는 표시값(boolean/권한/상태/ID→이름/배열/객체)
//   getAuditChanges()        before/after 비교 → 실제로 표시할 변경 항목 목록
//   getAuditSummary()        "누가 무엇을 어떻게 했는가" 한 줄 요약
//
// 라벨 출처(중복 정의가 아니라 기존 화면의 문구를 그대로 따른다):
//   역할/권한 동작/권한 리소스 → users/permission-matrix.tsx, 업무영역 → users/audit-log-table.tsx(이전 위치),
//   상태값 → 각 화면(작업지시/발주/설비 등)의 상태 label.

import type { AuditAction } from "@prisma/client"

// ─── 공통 타입 ─────────────────────────────────────────────────────────────────

export type AuditRefNames = Record<string, string>

export type AuditFormatInput = {
  entityType: string
  entityId?: string
  action: AuditAction | string
  actorName?: string | null
  actorLabel?: string | null
  targetLabel?: string
  beforeData: unknown
  afterData: unknown
  /** 서버에서 미리 조회한 내부 ID → 사람이 읽을 수 있는 이름/코드 */
  refNames?: AuditRefNames
}

export type AuditValueView = {
  /** 한 줄로 보여줄 표시값 */
  text: string
  /** 배열/객체 등 복잡한 값의 상세 줄(펼쳐서 보여준다) */
  lines?: string[]
}

export type AuditChangeRow = {
  key: string
  label: string
  before: AuditValueView | null
  after: AuditValueView | null
}

export type AuditChangeMode = "create" | "update" | "delete" | "none"

// ─── 업무영역(대상 유형) / 동작 라벨 ───────────────────────────────────────────

export const AUDIT_ENTITY_TYPE_LABELS: Record<string, string> = {
  OpeningStock: "기초재고",
  StockCount: "재고실사",
  StockTransfer: "재고이동",
  TenantUser: "사용자",
  Profile: "프로필",
  UserCredential: "비밀번호/PIN",
  EngineeringChange: "변경관리(ECN)",
  SignupRequest: "가입신청",
  SalesOrder: "수주",
  ProductionPlan: "생산계획",
  WorkOrder: "작업지시",
  MaterialIssue: "자재출고",
  FinishedGoodsReceipt: "완제품입고",
  ShipmentOrder: "출하",
  PurchaseOrder: "발주",
  ReceivingInspection: "자재입고",
  OutsourcingOrder: "외주발주",
  WipMovement: "재공 이동",
  QualityInspection: "검사",
  DefectRecord: "불량",
  InventoryBalance: "재고",
  RolePermission: "역할권한",
  EquipmentProblemType: "설비 문제유형",
  EquipmentRepairRequest: "설비 수리요청",
  BOM: "BOM",
  Item: "품목",
  BusinessPartner: "거래처",
  Routing: "라우팅",
  WorkCenter: "작업센터",
  Site: "사업장",
  Warehouse: "창고/로케이션",
  ItemCategory: "품목 카테고리",
  ItemGroup: "품목 그룹",
  ItemPrice: "품목 가격",
  CodeGroup: "공통코드 그룹",
  CommonCode: "공통코드",
  Equipment: "설비",
  EquipmentMaintenancePlan: "예방점검 계획",
  EquipmentMaintenanceHistory: "설비 보전 이력",
  EquipmentDowntime: "설비 비가동",
  EquipmentUsageHistory: "공구 사용이력",
  NcwatchEquipmentMapping: "설비 연동 매핑",
  MaterialReturn: "자재 반품",
  WipHold: "재공 보류",
  DefectCode: "불량코드",
  DefectCauseAnalysis: "불량 원인분석",
  DefectCorrectiveAction: "시정조치",
  DefectRecurrencePrevention: "재발방지",
  SpcProfile: "SPC 프로파일",
  WorkStandardMapping: "작업표준서 연결",
  Attachment: "첨부파일",
  AttachmentStorageCleanup: "첨부파일 정리",
  BackupGroup: "백업 그룹",
  HiddenBackup: "백업 숨김",
  ProjectOrder: "프로젝트 오더",
  ProjectOrderPrice: "프로젝트 단가",
  ProjectStage: "프로젝트 진행",
  ProjectIssue: "프로젝트 이슈",
}

export const AUDIT_ACTION_LABELS: Record<string, string> = {
  CREATE: "생성",
  UPDATE: "수정",
  DELETE: "삭제",
  APPROVE: "승인",
  REJECT: "반려",
}

export function formatAuditEntityType(entityType: string): string {
  return AUDIT_ENTITY_TYPE_LABELS[entityType] ?? humanizeKey(entityType)
}

// ─── 필드 라벨 ─────────────────────────────────────────────────────────────────

// 실제 감사로그 생성 코드(src/lib/actions/*)에서 사용 중인 주요 필드를 조사해 매핑했다.
const FIELD_LABELS: Record<string, string> = {
  // 공통
  name: "이름",
  code: "코드",
  status: "상태",
  note: "비고",
  description: "설명",
  title: "제목",
  type: "유형",
  version: "버전",
  source: "출처",
  mrpRunId: "MRP 실행",
  importRecordId: "엑셀 등록 기록",
  closedQty: "종결수량",
  reason: "사유",
  result: "결과",
  severity: "심각도",
  priority: "우선순위",
  isActive: "사용 여부",
  isDefault: "기본 여부",
  isAllowed: "허용 여부",
  count: "건수",
  items: "품목 목록",
  seq: "순서",
  stage: "단계",
  scope: "범위",
  path: "경로",
  kind: "종류",
  // 사용자/계정
  loginId: "로그인 ID",
  email: "이메일",
  phone: "연락처",
  jobTitle: "직급",
  department: "부서",
  role: "권한",
  grantedRole: "사용자 권한",
  previousRole: "이전 권한",
  mustChangePw: "비밀번호 변경 필요",
  popPinConfigured: "POP PIN",
  popPinChanged: "POP PIN 변경",
  popPinReset: "POP PIN 재설정",
  passwordChanged: "비밀번호 변경",
  passwordReset: "비밀번호 초기화",
  targetUserName: "대상 사용자명",
  targetUserEmail: "대상 사용자 이메일",
  resource: "메뉴(권한 대상)",
  action: "권한 동작",
  permissions: "권한 목록",
  // 품목/자재
  itemId: "품목",
  itemIds: "품목",
  itemCode: "품목코드",
  itemCodes: "품목코드",
  itemName: "품목명",
  itemType: "품목 유형",
  itemCount: "품목 수",
  unit: "단위",
  quantity: "수량",
  qty: "수량",
  qtyHold: "보류 수량",
  qtyOnHand: "현재고",
  qtyAvailable: "가용 수량",
  qtyAvailableBefore: "조정 전 가용 수량",
  qtyAvailableAfter: "조정 후 가용 수량",
  currentQty: "현재 수량",
  physicalQty: "실사 수량",
  diffQty: "차이 수량",
  receiptQty: "입고 수량",
  receivedQty: "입고 수량",
  acceptedQty: "합격 수량",
  rejectedQty: "불합격 수량",
  plannedQty: "계획 수량",
  inspectedQty: "검사 수량",
  defectQty: "불량 수량",
  reworkQty: "재작업 수량",
  lotId: "LOT",
  lotNo: "LOT 번호",
  warehouseId: "창고",
  warehouseName: "창고",
  locationId: "로케이션",
  zone: "구역",
  unitPrice: "단가",
  orderUnitPrice: "발주 단가",
  quotationUnitPrice: "견적 단가",
  finalUnitPrice: "최종 단가",
  currency: "통화",
  priceType: "단가 유형",
  totalAmount: "합계 금액",
  // 거래처/사업장
  siteId: "사업장",
  customerId: "고객사",
  supplierId: "공급사",
  partnerId: "거래처",
  partnerType: "거래처 유형",
  partnerCodes: "거래처 코드",
  groupCode: "그룹 코드",
  groupName: "그룹명",
  groupId: "그룹",
  // 생산/작업
  orderNo: "주문번호",
  planNo: "계획번호",
  requestNo: "요청번호",
  shipmentNo: "출하번호",
  returnNo: "반품번호",
  txNo: "거래번호",
  ecnNo: "ECN 번호",
  manufacturingNo: "제조번호",
  dueDate: "납기일",
  plannedStartDate: "계획 시작일",
  startDate: "시작일",
  startedAt: "시작 일시",
  endedAt: "종료 일시",
  completedAt: "완료 일시",
  occurredAt: "발생 일시",
  resolvedAt: "해결 일시",
  decidedAt: "결정 일시",
  verifiedAt: "검증 일시",
  scheduledAt: "예정 일시",
  usedAt: "사용 일시",
  inspectedAt: "검사 일시",
  nextDueAt: "다음 예정일",
  lastCompletedAt: "마지막 완료일",
  durationSeconds: "소요 시간(초)",
  operationCount: "공정 수",
  operations: "공정 목록",
  operationsChanged: "공정 변경",
  scopeChanged: "범위 변경",
  workOrderId: "작업지시",
  workOrderOperationId: "작업지시 공정",
  salesOrderId: "수주",
  sourceSalesOrderId: "원 수주",
  sourceSalesOrderNo: "원 수주번호",
  salesOrderStatus: "수주 상태",
  productionPlanId: "생산계획",
  productionPlanItemId: "생산계획 품목",
  planId: "생산계획",
  planType: "계획 유형",
  purchaseOrderId: "발주",
  purchaseOrderItemId: "발주 품목",
  quotationId: "견적",
  projectOrderId: "프로젝트 오더",
  routingId: "라우팅",
  workCenterId: "작업센터",
  workCenterCodes: "작업센터 코드",
  movementType: "이동 유형",
  previousStatus: "이전 상태",
  outsourcingProcessName: "외주 공정",
  // 설비/품질
  equipmentId: "설비",
  equipment: "설비",
  equipmentType: "설비 유형",
  equipmentCode: "설비코드",
  equipmentName: "설비명",
  lifeLimit: "수명 한도",
  usageCount: "사용 횟수",
  assigneeId: "담당자",
  assignedTo: "담당자",
  ownerId: "책임자",
  inspectorId: "검사자",
  verifierId: "검증자",
  decidedById: "결정자",
  completedById: "완료 처리자",
  inspectionSpecId: "검사 규격",
  inspectionItemId: "검사 항목",
  measurementCount: "측정 건수",
  defectCount: "불량 건수",
  defectCategory: "불량 분류",
  rootCause: "근본 원인",
  analysisDetail: "분석 내용",
  actionContent: "시정조치 내용",
  preventionContent: "재발방지 내용",
  verificationContent: "검증 내용",
  verificationResult: "검증 결과",
  resolution: "해결 내용",
  decisionReason: "결정 사유",
  releaseNote: "출고 메모",
  cancelNote: "취소 메모",
  cancelReason: "취소 사유",
  changeType: "변경 유형",
  repairRequest: "수리요청",
  // 파일/백업/기타
  fileName: "파일명",
  fileSize: "파일 크기",
  storagePath: "저장 경로",
  importedCount: "등록 건수",
  importedItemCount: "등록 품목 수",
  importedBomCount: "등록 BOM 수",
  importedRoutingCount: "등록 라우팅 수",
  importedOperationCount: "등록 공정 수",
  bomItemCount: "BOM 구성품 수",
  bomKeys: "BOM",
  routingKeys: "라우팅",
  backupCount: "백업 건수",
  externalBackupId: "외부 백업",
  cleanupStatus: "정리 상태",
  error: "오류",
  transactionId: "재고 거래",
  balanceId: "재고",
  reconciliation: "정합성 확인",
  changes: "변경 내용",
}

// 화면에서 숨기는 내부 식별자(관리자에게 의미가 없는 PK). 이름이 해석되는 ID는 사람이 읽을 이름으로 대체한다.
const HIDDEN_KEYS = new Set([
  "id",
  "profileId",
  "userId",
  "tenantId",
  "tenantUserId",
  "companyId",
  "createdById",
  "updatedById",
  "balanceId",
  "transactionId",
  "storagePath",
  "wipUnitId",
  "createdDefectWipUnitId",
  "createdReworkWipUnitId",
  "externalBackupId",
  "workOrderOperationId",
  "purchaseOrderItemId",
  "productionPlanItemId",
  "inspectionSpecId",
  "inspectionItemId",
  "groupId",
  "decidedById",
  "completedById",
  "targetUserName",
  "targetUserEmail",
  "entityId",
  "entityType",
])

// 이름으로 변환 가능한 참조 ID key (서버가 refNames 로 채워준다). 변환 실패 시 숨긴다.
export const AUDIT_REF_KEYS = new Set([
  "siteId",
  "itemId",
  "itemIds",
  "warehouseId",
  "supplierId",
  "customerId",
  "partnerId",
  "assigneeId",
  "inspectorId",
  "ownerId",
  "verifierId",
  "decidedById",
  "completedById",
  "equipmentId",
  "workCenterId",
  "salesOrderId",
  "sourceSalesOrderId",
  "purchaseOrderId",
  "productionPlanId",
  "planId",
  "workOrderId",
  "lotId",
  "routingId",
])

const UNREADABLE_ID_RE = /^[a-z0-9]{20,}$/i

// ─── 민감정보 마스킹 ───────────────────────────────────────────────────────────

// 저장 시 sanitizeAuditValue() 가 제거하지만, 직접 prisma.auditLog.create 한 로그나 과거 데이터에
// 남아 있을 가능성에 대비해 표시 계층에서도 한 번 더 숨긴다(src/lib/audit-log.ts 와 동일한 기준).
const EXACT_SENSITIVE_KEYS = new Set([
  "password",
  "currentpassword",
  "newpassword",
  "confirmpassword",
  "pin",
  "poppin",
  "secret",
  "token",
  "jwt",
  "cookie",
  "authorization",
])

export function isSensitiveAuditKey(key: string): boolean {
  const normalized = key.replace(/[-_\s]/g, "").toLowerCase()
  if (EXACT_SENSITIVE_KEYS.has(normalized)) return true
  return (
    normalized.includes("passwordhash") ||
    normalized.includes("pinhash") ||
    normalized.includes("fingerprint") ||
    normalized.includes("accesstoken") ||
    normalized.includes("refreshtoken") ||
    normalized.includes("apikey") ||
    normalized.endsWith("secret")
  )
}

const SECRET_VALUE_RE = /^\$2[aby]\$\d{2}\$.{50,}$|^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}$/

/** 원본 JSON 보기에서도 민감 key/값은 마스킹해서 보여준다. */
export function maskAuditData(value: unknown, depth = 0): unknown {
  if (value === null || value === undefined) return value
  if (typeof value === "string") return SECRET_VALUE_RE.test(value) ? "••••••" : value
  if (typeof value !== "object" || depth > 6) return value
  if (Array.isArray(value)) return value.map((v) => maskAuditData(v, depth + 1))
  const out: Record<string, unknown> = {}
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    out[k] = isSensitiveAuditKey(k) ? "••••••" : maskAuditData(v, depth + 1)
  }
  return out
}

// ─── 값 라벨 ───────────────────────────────────────────────────────────────────

// UserRole enum (prisma) — users/permission-matrix.tsx 의 ROLE_LABELS 와 동일
const ROLE_VALUE_LABELS: Record<string, string> = {
  OWNER: "오너",
  ADMIN: "관리자",
  MANAGER: "매니저",
  OPERATOR: "작업자",
  VIEWER: "조회자",
}

// PermissionAction enum — permission-matrix.tsx 의 ACTION_LABELS 와 동일
const PERMISSION_ACTION_LABELS: Record<string, string> = {
  READ: "조회",
  CREATE: "생성",
  UPDATE: "수정",
  DELETE: "삭제",
  APPROVE: "승인",
  EXPORT: "내보내기",
}

// 권한 리소스 — permission-matrix.tsx 의 RESOURCE_LABELS(실제 메뉴명)와 동일
const PERMISSION_RESOURCE_LABELS: Record<string, string> = {
  ITEM: "품목정보",
  BOM: "BOM",
  ROUTING: "공정라우팅관리/공정관리",
  EQUIPMENT: "설비정보",
  PARTNER_MANAGEMENT: "고객사/거래처 관리",
  INSPECTION_SPEC: "검사표준관리",
  WORK_STANDARD: "작업표준서관리",
  PRODUCTION_PLAN: "생산계획",
  WORK_ORDER: "작업지시",
  WORK_RESULT: "생산실적조회",
  SALES_ORDER: "수주관리",
  SHIPMENT: "출하관리",
  QUOTATION: "견적관리",
  COSTING: "원가분석",
  PROJECT_ORDER: "프로젝트 오더",
  PROJECT_PRICE: "프로젝트 단가관리",
  PROJECT_STAGE: "프로젝트 진행현황",
  PROJECT_ISSUE: "이슈 관리",
  INVENTORY: "재고현황",
  INVENTORY_TXN: "전체입출고내역",
  PURCHASE_ORDER: "자재발주/입출고",
  ITEM_PRICE: "프로젝트 단가관리",
  MRP: "MRP 소요량",
  QUALITY_INSPECTION: "검사결과 관리",
  DEFECT_MANAGEMENT: "불량/CAPA 관리",
  ECN: "변경관리",
  EQUIPMENT_REPAIR: "설비수리관리",
  EQUIPMENT_MONITOR: "설비현황 모니터링",
  EQUIPMENT_CONNECTION: "설비연동",
  TAG_MANAGEMENT: "태그관리",
  INSTRUMENT_CALIBRATION: "계측기 검교정",
  LOT: "LOT/Serial관리",
  DASHBOARD: "대시보드/KPI",
  COMMON_CODE: "코드관리",
  AUDIT_LOG: "감사로그",
  USER_MANAGEMENT: "사용자/권한관리",
}

// 상태/열거값 — 각 화면(작업지시/발주/설비/수리요청 등)의 상태 label 과 동일한 표현을 사용한다.
// 화면마다 같은 코드가 다른 말로 쓰이는 경우만 엔티티별로 따로 둔다.
const GENERIC_VALUE_LABELS: Record<string, string> = {
  DRAFT: "초안",
  ACTIVE: "사용",
  INACTIVE: "미사용",
  MAINTENANCE: "유지보수",
  OPEN: "접수",
  IN_PROGRESS: "진행중",
  COMPLETED: "완료",
  CANCELLED: "취소",
  CLOSED: "종료",
  APPROVED: "승인",
  REJECTED: "반려",
  PENDING: "대기중",
  SUBMITTED: "제출됨",
  REVIEWING: "검토중",
  ORDERED: "발주완료",
  PARTIAL_RECEIVED: "부분입고",
  RECEIVED: "입고완료",
  PASS: "합격",
  FAIL: "불합격",
  NA: "해당없음",
  FACTORY: "공장",
  WAREHOUSE: "창고",
  OFFICE: "사무소",
  CUSTOMER: "고객사",
  SUPPLIER: "공급사",
  FINISHED: "완제품",
  SEMI_FINISHED: "반제품",
  RAW_MATERIAL: "원자재",
  CONSUMABLE: "소모품",
}

const ENTITY_VALUE_LABELS: Record<string, Record<string, string>> = {
  WorkOrder: { RELEASED: "작업대기" },
  SignupRequest: { PENDING: "대기중" },
}

// 필드 의미에 맞춰 boolean 을 다르게 표현한다.
const BOOLEAN_LABELS: Record<string, [string, string]> = {
  popPinConfigured: ["설정됨", "미설정"],
  mustChangePw: ["필요", "불필요"],
  isActive: ["사용", "미사용"],
  isAllowed: ["허용", "허용 안 함"],
  isDefault: ["예", "아니오"],
  passwordReset: ["초기화함", "—"],
  popPinReset: ["재설정함", "—"],
  passwordChanged: ["변경함", "—"],
  popPinChanged: ["변경함", "—"],
}

// ─── 문자열 보조 ───────────────────────────────────────────────────────────────

/** camelCase / snake_case / PascalCase → "Camel Case" 형태의 읽기 쉬운 문자열 (매핑 없는 필드의 fallback) */
export function humanizeKey(key: string): string {
  const spaced = key
    .replace(/_/g, " ")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/\s+/g, " ")
    .trim()
  return spaced ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : key
}

function hasBatchim(word: string): boolean {
  const ch = word.trim().slice(-1)
  if (!ch) return false
  const code = ch.charCodeAt(0)
  if (code < 0xac00 || code > 0xd7a3) return false
  return (code - 0xac00) % 28 !== 0
}

function josa(word: string, withBatchim: string, withoutBatchim: string): string {
  return hasBatchim(word) ? withBatchim : withoutBatchim
}

export function formatAuditFieldLabel(key: string, entityType?: string): string {
  void entityType
  return FIELD_LABELS[key] ?? humanizeKey(key)
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v)
}

const ISO_DATE_TIME_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})?$/
const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function formatDateString(value: string): string | null {
  if (ISO_DATE_RE.test(value)) return value.replace(/-/g, ".")
  if (ISO_DATE_TIME_RE.test(value)) {
    const d = new Date(value)
    if (Number.isNaN(d.getTime())) return null
    return d.toLocaleString("ko-KR", { dateStyle: "short", timeStyle: "short", timeZone: "Asia/Seoul" })
  }
  return null
}

// ─── 값 표시 ───────────────────────────────────────────────────────────────────

type FormatCtx = { entityType?: string; refNames?: AuditRefNames }

function formatScalar(key: string, value: unknown, ctx: FormatCtx): string {
  if (value === null || value === undefined || value === "") return "—"

  if (typeof value === "boolean") {
    const pair = BOOLEAN_LABELS[key]
    if (pair) return value ? pair[0] : pair[1]
    return value ? "예" : "아니오"
  }

  if (typeof value === "number") return Number.isFinite(value) ? value.toLocaleString("ko-KR") : String(value)

  const str = String(value)
  if (SECRET_VALUE_RE.test(str)) return "••••••"

  // 참조 ID → 이름/코드
  if (AUDIT_REF_KEYS.has(key)) {
    const name = ctx.refNames?.[str]
    return name ?? "확인 불가(삭제되었거나 조회할 수 없음)"
  }

  const lowerKey = key.toLowerCase()
  if (lowerKey.includes("role") && ROLE_VALUE_LABELS[str]) return ROLE_VALUE_LABELS[str]
  if (key === "resource" && PERMISSION_RESOURCE_LABELS[str]) return PERMISSION_RESOURCE_LABELS[str]
  if (key === "action" && PERMISSION_ACTION_LABELS[str]) return PERMISSION_ACTION_LABELS[str]

  const entityLabel = ctx.entityType ? ENTITY_VALUE_LABELS[ctx.entityType]?.[str] : undefined
  if (entityLabel) return entityLabel
  if (GENERIC_VALUE_LABELS[str]) return GENERIC_VALUE_LABELS[str]
  if (ROLE_VALUE_LABELS[str] && lowerKey.includes("role")) return ROLE_VALUE_LABELS[str]

  const date = formatDateString(str)
  if (date) return date

  // 원시 내부 ID 처럼 보이는 문자열은 노출하지 않는다.
  if (UNREADABLE_ID_RE.test(str) && /\d/.test(str) && /[a-z]/i.test(str) && str.length >= 24) return "—"

  return str
}

function describeObject(value: Record<string, unknown>, ctx: FormatCtx, depth: number): string {
  const parts: string[] = []
  for (const [k, v] of Object.entries(value)) {
    if (isHiddenKey(k, v, ctx)) continue
    const rendered = formatAuditValue(k, v, { ...ctx }, depth + 1)
    parts.push(`${formatAuditFieldLabel(k, ctx.entityType)}: ${rendered.text}`)
  }
  return parts.join(" · ")
}

function isHiddenKey(key: string, value: unknown, ctx: FormatCtx): boolean {
  if (isSensitiveAuditKey(key)) return true
  if (AUDIT_REF_KEYS.has(key)) {
    // 이름으로 변환되는 참조는 보여주고, 변환 불가 ID 만 숨긴다.
    if (Array.isArray(value)) return !value.some((v) => typeof v === "string" && ctx.refNames?.[v])
    return typeof value === "string" ? !ctx.refNames?.[value] : false
  }
  return HIDDEN_KEYS.has(key)
}

/**
 * 값을 사람이 읽을 수 있는 형태로 변환한다.
 * - boolean/권한/상태/날짜/참조 ID 를 필드 의미에 맞춰 변환
 * - 배열/객체는 한 줄 요약(text) + 펼쳐볼 상세 줄(lines)
 */
export function formatAuditValue(key: string, value: unknown, ctx: FormatCtx = {}, depth = 0): AuditValueView {
  if (value === null || value === undefined) return { text: "—" }
  if (isSensitiveAuditKey(key)) return { text: "••••••" }

  if (Array.isArray(value)) {
    if (value.length === 0) return { text: "없음" }
    const allScalar = value.every((v) => !isPlainObject(v) && !Array.isArray(v))
    if (allScalar) {
      const shown = value.map((v) => formatScalar(key, v, ctx)).filter((s) => s !== "—")
      if (shown.length === 0) return { text: `${value.length}건` }
      if (shown.length <= 6) return { text: shown.join(", ") }
      return { text: `${shown.slice(0, 6).join(", ")} 외 ${shown.length - 6}건`, lines: shown }
    }
    if (depth >= 2) return { text: `${value.length}건` }
    const lines = value
      .slice(0, 50)
      .map((entry) => (isPlainObject(entry) ? describeArrayEntry(entry, ctx, depth) : formatScalar(key, entry, ctx)))
      .filter((line) => line.length > 0)
    return { text: `${value.length}건`, lines }
  }

  if (isPlainObject(value)) {
    if (depth >= 2) return { text: "상세 내용" }
    const line = describeObject(value, ctx, depth)
    return { text: line || "—" }
  }

  return { text: formatScalar(key, value, ctx) }
}

function describeArrayEntry(entry: Record<string, unknown>, ctx: FormatCtx, depth: number): string {
  // 권한 항목: "오너 · 품목정보 · 조회: 허용"
  if ("resource" in entry && "action" in entry && "role" in entry) {
    const role = formatScalar("role", entry.role, ctx)
    const resource = formatScalar("resource", entry.resource, ctx)
    const action = formatScalar("action", entry.action, ctx)
    const allowed = typeof entry.isAllowed === "boolean" ? `: ${entry.isAllowed ? "허용" : "허용 안 함"}` : ""
    return `${role} · ${resource} · ${action}${allowed}`
  }
  return describeObject(entry, ctx, depth)
}

// ─── 변경 항목 계산 ────────────────────────────────────────────────────────────

function sameValue(a: unknown, b: unknown): boolean {
  return JSON.stringify(a ?? null) === JSON.stringify(b ?? null)
}

type ChangePair = { before: unknown; after: unknown; hasBefore: boolean; hasAfter: boolean }

/** `{ changes: { field: { before, after } } }` 형태(buildAuditChanges)를 필드 단위 before/after 로 펼친다. */
function expandChangesEnvelope(obj: Record<string, unknown> | null): Record<string, ChangePair> | null {
  const changes = obj?.changes
  if (!isPlainObject(changes)) return null
  const out: Record<string, ChangePair> = {}
  for (const [field, pair] of Object.entries(changes)) {
    if (isPlainObject(pair) && ("before" in pair || "after" in pair)) {
      out[field] = { before: pair.before, after: pair.after, hasBefore: true, hasAfter: true }
    }
  }
  return Object.keys(out).length > 0 ? out : null
}

function toRow(key: string, pair: ChangePair, ctx: FormatCtx): AuditChangeRow | null {
  const hiddenBy = pair.hasAfter ? pair.after : pair.before
  if (isHiddenKey(key, hiddenBy, ctx) && !isSensitiveAuditKey(key)) return null
  if (isSensitiveAuditKey(key)) return null
  return {
    key,
    label: formatAuditFieldLabel(key, ctx.entityType),
    before: pair.hasBefore ? formatAuditValue(key, pair.before, ctx) : null,
    after: pair.hasAfter ? formatAuditValue(key, pair.after, ctx) : null,
  }
}

/** 권한 일괄변경(permissions 배열): 실제로 허용 여부가 바뀐 항목만 비교해 보여준다. */
function diffPermissionArrays(before: unknown, after: unknown, ctx: FormatCtx): AuditValueView[] | null {
  if (!Array.isArray(before) || !Array.isArray(after)) return null
  const keyOf = (p: unknown) =>
    isPlainObject(p) && "role" in p && "resource" in p && "action" in p ? `${p.role}|${p.resource}|${p.action}` : null
  const beforeMap = new Map<string, Record<string, unknown>>()
  for (const p of before) {
    const k = keyOf(p)
    if (!k) return null
    beforeMap.set(k, p as Record<string, unknown>)
  }
  const beforeLines: string[] = []
  const afterLines: string[] = []
  for (const p of after) {
    const k = keyOf(p)
    if (!k) return null
    const prev = beforeMap.get(k)
    if (!prev || prev.isAllowed !== (p as Record<string, unknown>).isAllowed) {
      if (prev) beforeLines.push(describeArrayEntry(prev, ctx, 0))
      afterLines.push(describeArrayEntry(p as Record<string, unknown>, ctx, 0))
    }
  }
  const mk = (lines: string[]): AuditValueView =>
    lines.length === 0 ? { text: "—" } : { text: `${lines.length}건`, lines }
  return [mk(beforeLines), mk(afterLines)]
}

/**
 * before/after 를 비교해 화면에 보여줄 변경 항목을 만든다.
 * - UPDATE: 실제로 값이 바뀐 항목만
 * - CREATE/승인 등 before 없음: after 의 유의미한 항목
 * - DELETE(after 없음): before 의 항목
 */
export function getAuditChanges(input: AuditFormatInput): { mode: AuditChangeMode; rows: AuditChangeRow[] } {
  const ctx: FormatCtx = { entityType: input.entityType, refNames: input.refNames }
  const before = isPlainObject(input.beforeData) ? input.beforeData : null
  const after = isPlainObject(input.afterData) ? input.afterData : null

  const envelope = expandChangesEnvelope(after) ?? expandChangesEnvelope(before)
  if (envelope) {
    const rows = Object.entries(envelope)
      .filter(([, pair]) => !sameValue(pair.before, pair.after))
      .map(([k, pair]) => toRow(k, pair, ctx))
      .filter((r): r is AuditChangeRow => r !== null)
    return { mode: "update", rows }
  }

  if (!before && !after) return { mode: "none", rows: [] }

  const mode: AuditChangeMode = before && after ? "update" : after ? "create" : "delete"
  const keys = Array.from(new Set([...Object.keys(before ?? {}), ...Object.keys(after ?? {})]))
  const rows: AuditChangeRow[] = []

  for (const key of keys) {
    if (key === "changes") continue
    const hasBefore = !!before && key in before
    const hasAfter = !!after && key in after
    const b = before?.[key]
    const a = after?.[key]

    if (mode === "update" && sameValue(b, a)) continue
    if ((b === null || b === undefined || b === "") && (a === null || a === undefined || a === "") && mode !== "update") {
      // 값이 비어 있는 항목은 생성/삭제 로그에서 보여줄 의미가 없다.
      continue
    }

    if (key === "permissions") {
      const diff = diffPermissionArrays(b, a, ctx)
      if (diff) {
        if (diff[0].text === "—" && diff[1].text === "—") continue
        rows.push({ key, label: formatAuditFieldLabel(key), before: diff[0], after: diff[1] })
        continue
      }
    }

    const row = toRow(key, { before: b, after: a, hasBefore: hasBefore || mode !== "create", hasAfter: hasAfter || mode !== "delete" }, ctx)
    if (!row) continue
    if (mode === "create") row.before = null
    if (mode === "delete") row.after = null
    rows.push(row)
  }

  return { mode, rows }
}

// ─── 한 줄 요약 ────────────────────────────────────────────────────────────────

const ACTION_VERBS: Record<string, string> = {
  CREATE: "등록",
  UPDATE: "수정",
  DELETE: "삭제",
  APPROVE: "승인",
  REJECT: "반려",
}

function pickString(obj: unknown, key: string): string | undefined {
  if (!isPlainObject(obj)) return undefined
  const v = obj[key]
  return typeof v === "string" && v ? v : undefined
}

/**
 * "누가 무엇을 어떻게 했는가" 한 줄 요약.
 * 대표 작업(사용자 권한·활성화, 가입신청, 비밀번호/PIN)은 전용 문장을, 그 외는 업무영역/동작 기반 공통 문장을 만든다.
 */
export function getAuditSummary(input: AuditFormatInput): string {
  const actor = input.actorName || input.actorLabel || "시스템"
  const actorText = `${actor}${josa(actor, "이", "가")}`
  const target = (input.targetLabel || "").trim()
  const entityLabel = formatAuditEntityType(input.entityType)
  const before = isPlainObject(input.beforeData) ? input.beforeData : null
  const after = isPlainObject(input.afterData) ? input.afterData : null
  const action = String(input.action)

  const targetName = (() => {
    const name = pickString(after, "targetUserName") ?? pickString(after, "name") ?? pickString(before, "targetUserName") ?? pickString(before, "name")
    const loginId = pickString(after, "loginId") ?? pickString(before, "loginId")
    if (name && loginId) return `${name}(${loginId})`
    return name ?? loginId ?? target
  })()

  // 사용자 / 프로필
  if (input.entityType === "TenantUser" || input.entityType === "Profile") {
    const subject = targetName ? `${targetName} 사용자` : "사용자"
    if (action === "DELETE") return `${actorText} ${subject}${josa(subject, "을", "를")} 삭제했습니다.`
    if (action === "UPDATE") {
      const bRole = pickString(before, "role")
      const aRole = pickString(after, "role")
      if (bRole && aRole && bRole !== aRole) {
        return `${actorText} ${subject}의 권한을 ${ROLE_VALUE_LABELS[bRole] ?? bRole}에서 ${ROLE_VALUE_LABELS[aRole] ?? aRole}${josa(ROLE_VALUE_LABELS[aRole] ?? aRole, "으로", "로")} 변경했습니다.`
      }
      if (isPlainObject(after) && typeof after.isActive === "boolean") {
        return `${actorText} ${subject}${josa(subject, "을", "를")} ${after.isActive ? "재활성화" : "비활성화"}했습니다.`
      }
    }
    if (action === "CREATE" || action === "APPROVE") {
      return `${actorText} ${subject}${josa(subject, "을", "를")} ${action === "APPROVE" ? "승인" : "등록"}했습니다.`
    }
  }

  // 가입 신청
  if (input.entityType === "SignupRequest") {
    const who = targetName ? `${targetName} 사용자의 ` : ""
    if (action === "APPROVE") return `${actorText} ${who}가입 신청을 승인했습니다.`
    if (action === "REJECT") return `${actorText} ${who}가입 신청을 반려했습니다.`
  }

  // 비밀번호 / POP PIN
  if (input.entityType === "UserCredential") {
    const who = targetName ? `${targetName} 사용자의 ` : "사용자의 "
    if (isPlainObject(after)) {
      if (after.passwordReset === true) return `${actorText} ${who}비밀번호를 초기화했습니다.`
      if (after.popPinReset === true || after.popPinChanged === true) return `${actorText} ${who}POP PIN을 재설정했습니다.`
      if (after.passwordChanged === true) return `${actorText} ${who}비밀번호를 변경했습니다.`
    }
  }

  // 역할 권한
  if (input.entityType === "RolePermission") {
    return `${actorText} 역할별 메뉴 권한을 변경했습니다.`
  }

  // 공통
  const verb = ACTION_VERBS[action] ?? "변경"
  if (target) {
    const subject = `${target} ${entityLabel}`
    return `${actorText} ${subject}${josa(entityLabel, "을", "를")} ${verb}했습니다.`
  }
  return `${actorText} ${entityLabel} 정보를 ${verb}했습니다.`
}

/** 엑셀/목록용: 변경 항목을 "항목: 전 → 후" 줄로 평탄화한다. */
export function formatAuditChangesAsText(input: AuditFormatInput): string {
  const { mode, rows } = getAuditChanges(input)
  if (rows.length === 0) return mode === "update" ? "변경된 항목 없음" : ""
  return rows
    .map((r) => {
      if (mode === "create") return `${r.label}: ${r.after?.text ?? "—"}`
      if (mode === "delete") return `${r.label}: ${r.before?.text ?? "—"}`
      return `${r.label}: ${r.before?.text ?? "—"} → ${r.after?.text ?? "—"}`
    })
    .join("\n")
}
