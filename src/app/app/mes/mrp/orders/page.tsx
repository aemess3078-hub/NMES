export const dynamic = "force-dynamic"

import Link from "next/link"
import { getCurrentUser } from "@/lib/auth"
import { prisma } from "@/lib/db/prisma"
import { getSitesSimple } from "@/lib/actions/site.internal"
import { listMrpRuns } from "@/lib/actions/mrp-order.actions"
import { OrderMrpClient } from "./order-mrp-client"

export default async function OrderMrpPage() {
  const user = await getCurrentUser()
  const [runs, sites, items, suppliers] = await Promise.all([
    listMrpRuns(),
    getSitesSimple(),
    prisma.item.findMany({ where: { tenantId: user?.tenantId ?? "", itemType: "FINISHED" }, select: { id: true, code: true, name: true, spec: true, itemType: true }, orderBy: { code: "asc" }, take: 2000 }),
    prisma.businessPartner.findMany({ where: { tenantId: user?.tenantId ?? "", partnerType: { in: ["SUPPLIER", "BOTH"] } }, select: { id: true, code: true, name: true }, orderBy: { code: "asc" } }),
  ])
  return (
    <div className="space-y-6">
      <div className="flex items-start justify-between gap-4">
        <div>
          <h1 className="text-[26px] font-semibold tracking-tight text-foreground">수주 기반 MRP</h1>
          <p className="mt-1 text-[15px] text-muted-foreground">
            확정 수주의 미출하 수량을 납기순으로 BOM 전개해 부족 자재와 발주제안을 계산합니다. 계산·What-if 는 업무 데이터를 바꾸지 않으며, 발주서는 사용자가 선택한 제안만 <b>작성중</b> 상태로 만듭니다.
          </p>
        </div>
        <Link href="/app/mes/mrp" className="text-[14px] text-primary underline-offset-4 hover:underline">생산계획 기반 MRP</Link>
      </div>
      <OrderMrpClient runs={runs} sites={sites.map((s) => ({ id: s.id, name: s.name }))} fgItems={items} suppliers={suppliers} role={user?.role ?? "VIEWER"} />
    </div>
  )
}
