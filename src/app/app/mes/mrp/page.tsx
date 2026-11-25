export const dynamic = "force-dynamic"

import { getTenantId } from "@/lib/auth"
import { getSitesSimple } from "@/lib/actions/site.internal"
import { getPlansForMRP } from "@/lib/actions/mrp.actions"
import { MrpDashboard } from "./mrp-dashboard"

export default async function MRPPage() {
  const tenantId = await getTenantId()
  const sites = await getSitesSimple()
  const siteId = sites[0]?.id ?? ""

  const plans = await getPlansForMRP()

  return (
    <div className="p-6">
      <div className="mb-6">
        <h1 className="text-[26px] font-bold leading-tight">MRP 자재소요량</h1>
        <a href="/app/mes/mrp/orders" className="text-[14px] text-primary underline-offset-4 hover:underline">수주 기반 MRP(발주제안·실행이력)로 이동 →</a>
        <p className="text-[14px] text-muted-foreground mt-1">
          생산계획 기반 BOM 전개 → 자재 소요량 계산 → AI 발주 제안
        </p>
      </div>
      <MrpDashboard plans={plans as any} tenantId={tenantId} siteId={siteId} />
    </div>
  )
}
