import { toUserMessage } from "@/lib/errors/user-error"

/**
 * 마스터 엑셀 등록 실패 메시지. Prisma·SQL 내부 문구를 화면에 내보내지 않고, 동시 등록으로 인한 중복(P2002)은 다시 검증하도록 안내한다.
 * 등록은 전체 성공/전체 실패(트랜잭션)이므로 어떤 경우에도 일부만 저장되지 않는다.
 */
export function friendlyImportError(error: unknown, fallback: string): string {
  if ((error as { code?: unknown })?.code === "P2002") {
    return "같은 코드가 방금 다른 곳에서 먼저 등록되어 등록하지 않았습니다(저장된 항목 없음). 파일을 다시 올려 검증한 뒤 등록해 주세요."
  }
  return toUserMessage(error, fallback)
}
