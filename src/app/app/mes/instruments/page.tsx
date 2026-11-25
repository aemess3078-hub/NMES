import { listInstruments } from "@/lib/actions/instrument.actions"
import { getCurrentUser } from "@/lib/auth"
import { InstrumentClient } from "./instrument-client"

export const dynamic = "force-dynamic"

export default async function InstrumentsPage() {
  const user = await getCurrentUser()
  const rows = await listInstruments()
  // 화면 버튼 노출은 편의일 뿐이고, 모든 서버 액션이 같은 리소스 권한(INSTRUMENT_CALIBRATION)을 다시 검사한다.
  return (
    <div className="space-y-6">
      <div>
        <h1 className="text-[26px] font-semibold tracking-tight text-foreground">계측기 검교정</h1>
        <p className="mt-1 text-[15px] text-muted-foreground">
          계측기 대장과 교정 일정·결과·상태 이력을 관리합니다. 교정기한은 한국 날짜 기준이며, 기한이 지나도 검사 업무를 막지 않고 표시만 합니다. (검사 측정값 관리와는 별개 메뉴입니다.)
        </p>
      </div>
      <InstrumentClient initialRows={rows} role={user?.role ?? "VIEWER"} />
    </div>
  )
}
