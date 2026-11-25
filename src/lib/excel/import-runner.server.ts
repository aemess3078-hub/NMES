/**
 * 엑셀 일괄 등록 문서 단위 실행기 (서버 전용 — 'use server' 파일이 아니므로 클라이언트가 직접 호출할 수 없다).
 *
 * 문서 한 건의 처리 흐름과 장애 복구 규칙:
 *  1) 문서키를 ExcelImportRecord(CLAIMED)로 선점한다. 같은 문서키는 한 번에 한 요청만 선점한다.
 *  2) 업무 문서를 만든다. 두 가지 안전 전략 중 하나를 쓴다.
 *     - ATOMIC_AUDIT: 업무 문서 생성과 "완료(DONE) 기록"을 **같은 트랜잭션**에서 한다(생성 함수가 importRecordId 를 받아 처리).
 *       감사로그 afterData 에도 importRecordId 를 남겨 영속적인 연결 근거로 쓴다.
 *       → 서버가 어느 시점에 죽어도 "문서 + DONE" 이거나 "문서 없음 + CLAIMED" 둘 중 하나다.
 *     - IDEMPOTENT_RERUN: 기존 서버 액션이 자체 요청 ID 멱등성을 가진 경우(자재입고·출고 등). 요청 ID 를 선점 기록 ID 로 고정해,
 *       다시 실행해도 이미 처리된 것은 같은 결과를 돌려주고 새로 만들지 않는다.
 *  3) 오래된 CLAIMED(서버 중단 등)는 **업무 문서가 실제로 생겼는지 확인한 뒤에만** 복구한다.
 *     - ATOMIC_AUDIT: 감사로그에 importRecordId 로 만들어진 문서가 있으면 그 문서와 기록을 연결(DONE)하고, 없을 때만 다시 실행한다.
 *     - IDEMPOTENT_RERUN: 같은 요청 ID 로 다시 실행한다(멱등).
 *     확인 없이 선점 기록을 지우거나 새 문서키를 만들지 않는다.
 *  4) 실행 중 오류: 업무 규칙 오류처럼 "생성되지 않았음이 확실한" 경우만 선점을 풀어 그 문서를 다시 올릴 수 있게 한다.
 *     연결 끊김·시간 초과처럼 결과가 불확실한 오류는 CLAIMED 로 남겨 두고, 이후 재업로드 때 위 3)으로 확인·복구한다.
 */
import { prisma } from "@/lib/db/prisma"
import { toUserMessage } from "@/lib/errors/user-error"

/** 이 시간이 지나도록 끝나지 않은 CLAIMED 는 중단된 것으로 보고 복구 대상이 된다. */
export const IMPORT_CLAIM_STALE_MS = 2 * 60 * 1000

export type ImportStrategy = "ATOMIC_AUDIT" | "IDEMPOTENT_RERUN"
export type ImportRunStatus = "CREATED" | "RECOVERED" | "SKIPPED_DUPLICATE" | "FAILED"
export type ImportRunResult = { status: ImportRunStatus; entityId?: string | null; entityNo?: string | null; message?: string }

export function isStaleClaim(updatedAt: Date, now: Date = new Date()): boolean {
  return now.getTime() - updatedAt.getTime() >= IMPORT_CLAIM_STALE_MS
}

/** 결과가 불확실한 오류(연결 끊김·시간 초과 등). 이런 오류에서는 선점을 풀지 않는다. */
export function isOutcomeUncertain(error: unknown): boolean {
  const code = (error as { code?: unknown })?.code
  if (typeof code === "string" && /^(P1001|P1002|P1008|P1017|P2024|ECONNRESET|ETIMEDOUT|EPIPE)$/.test(code)) return true
  const message = error instanceof Error ? error.message : String(error)
  return /connection|timeout|timed out|terminated|ECONN|socket|closed the connection/i.test(message) && !/[가-힣]/.test(message)
}

/** 같은 트랜잭션 안에서 선점 기록을 DONE 으로 바꾼다. 기록이 없거나 다른 사용자·다른 상태면 오류(→ 트랜잭션 전체 롤백). */
export async function markImportRecordDone(
  tx: Pick<typeof prisma, "excelImportRecord">,
  input: { importRecordId: string; tenantId: string; actorProfileId: string | null; kind: string; entityId: string; entityNo: string | null },
) {
  const updated = await tx.excelImportRecord.updateMany({
    where: { id: input.importRecordId, tenantId: input.tenantId, kind: input.kind, status: "CLAIMED", createdById: input.actorProfileId },
    data: { status: "DONE", entityId: input.entityId, entityNo: input.entityNo },
  })
  if (updated.count !== 1) throw new Error("엑셀 등록 처리 기록을 확인할 수 없어 등록하지 않았습니다. 다시 시도해 주세요.")
}

type RunParams = {
  tenantId: string
  kind: string
  documentKey: string
  contentHash: string
  actor: { profileId: string | null; name: string }
  strategy: ImportStrategy
  /** ATOMIC_AUDIT 일 때 확인할 감사로그 대상(예: "SalesOrder") */
  auditEntityType?: string
  /** 연결 근거 감사로그의 동작(기본 CREATE, 기존 문서를 바꾸는 작업은 UPDATE) */
  auditAction?: "CREATE" | "UPDATE"
  /** 업무 문서를 만든다. ATOMIC_AUDIT 는 recordId 를 생성 함수에 넘겨 같은 트랜잭션에서 DONE 처리하게 한다. */
  execute: (recordId: string) => Promise<{ entityId?: string | null; entityNo?: string | null }>
}

async function findLinkedDocument(params: RunParams, recordId: string) {
  if (params.strategy !== "ATOMIC_AUDIT" || !params.auditEntityType) return null
  const log = await prisma.auditLog.findFirst({
    where: { tenantId: params.tenantId, entityType: params.auditEntityType, action: params.auditAction ?? "CREATE", afterData: { path: ["importRecordId"], equals: recordId } },
    select: { entityId: true, afterData: true },
  })
  if (!log) return null
  const afterData = log.afterData as { orderNo?: string } | null
  return { entityId: log.entityId, entityNo: afterData?.orderNo ?? null }
}

export async function runImportDocument(params: RunParams): Promise<ImportRunResult> {
  const { tenantId, kind, documentKey } = params
  let recordId: string
  let recovering = false
  try {
    const created = await prisma.excelImportRecord.create({
      data: { tenantId, kind, documentKey, contentHash: params.contentHash, status: "CLAIMED", createdById: params.actor.profileId, createdByName: params.actor.name },
    })
    recordId = created.id
  } catch {
    const existing = await prisma.excelImportRecord.findUnique({ where: { tenantId_kind_documentKey: { tenantId, kind, documentKey } } })
    if (!existing) return { status: "FAILED", message: "처리 기록을 만들지 못했습니다. 잠시 후 다시 시도해 주세요." }
    if (existing.contentHash !== params.contentHash) return { status: "FAILED", message: "이 문서키는 이미 다른 내용으로 처리되었습니다. 새 문서키를 사용해 주세요." }
    if (existing.status === "DONE") return { status: "SKIPPED_DUPLICATE", entityId: existing.entityId, entityNo: existing.entityNo, message: "이미 등록된 문서입니다." }
    if (!isStaleClaim(existing.updatedAt)) return { status: "SKIPPED_DUPLICATE", message: "같은 문서가 처리 중입니다." }
    // 오래된 CLAIMED: 한 요청만 복구를 맡는다(updatedAt 갱신으로 선점)
    const threshold = new Date(Date.now() - IMPORT_CLAIM_STALE_MS)
    const took = await prisma.excelImportRecord.updateMany({ where: { id: existing.id, status: "CLAIMED", updatedAt: { lt: threshold } }, data: { createdById: params.actor.profileId, createdByName: params.actor.name } })
    if (took.count !== 1) return { status: "SKIPPED_DUPLICATE", message: "같은 문서가 처리 중입니다." }
    recordId = existing.id
    recovering = true
  }

  try {
    if (recovering) {
      // 문서가 이미 만들어졌는지 먼저 확인한다(확인 없이 지우거나 다시 만들지 않는다)
      const linked = await findLinkedDocument(params, recordId)
      if (linked) {
        await prisma.excelImportRecord.updateMany({ where: { id: recordId, status: "CLAIMED" }, data: { status: "DONE", entityId: linked.entityId, entityNo: linked.entityNo } })
        return { status: "RECOVERED", entityId: linked.entityId, entityNo: linked.entityNo, message: "이전 처리에서 이미 등록된 문서를 확인해 연결했습니다." }
      }
    }
    const result = await params.execute(recordId)
    // 이미 같은 트랜잭션에서 DONE 이 된 경우 변화 없음. IDEMPOTENT_RERUN 은 여기서 완료 처리한다.
    await prisma.excelImportRecord.updateMany({ where: { id: recordId, status: "CLAIMED" }, data: { status: "DONE", entityId: result.entityId ?? null, entityNo: result.entityNo ?? null } })
    return { status: recovering ? "RECOVERED" : "CREATED", entityId: result.entityId ?? null, entityNo: result.entityNo ?? null }
  } catch (error) {
    if (isOutcomeUncertain(error)) {
      return { status: "FAILED", message: "처리 결과를 확인하지 못했습니다. 잠시 후 같은 파일을 다시 올리면 등록 여부를 확인해 이어서 처리합니다." }
    }
    // 생성되지 않았음이 확실하다 → 선점을 풀어 그 문서만 다시 올릴 수 있게 한다(DONE 이 된 기록은 지우지 않는다)
    await prisma.excelImportRecord.deleteMany({ where: { id: recordId, status: "CLAIMED" } }).catch(() => undefined)
    return { status: "FAILED", message: toUserMessage(error, "등록하지 못했습니다. 잠시 후 다시 시도해 주세요.") }
  }
}
