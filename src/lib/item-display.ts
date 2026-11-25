/**
 * H-14: 품목 표시 공통 함수. 품목명에 규격이 있으면 "품목명 (규격)" 으로 함께 보여 준다.
 * 규격이 비어 있으면 품목명만 표시한다(괄호·구분자를 남기지 않는다).
 */
export function formatItemName(name: string, spec?: string | null): string {
  const s = (spec ?? "").trim()
  return s ? `${name} (${s})` : name
}

/** 선택창·상세 표시용: "[코드] 품목명 (규격)". */
export function formatItemLabel(item: { code: string; name: string; spec?: string | null }): string {
  return `[${item.code}] ${formatItemName(item.name, item.spec)}`
}
