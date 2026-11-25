import Link from "next/link"
import { notFound } from "next/navigation"
import { getStockCountDetail } from "@/lib/actions/stock-count.actions"
import { StockCountDetailView } from "./stock-count-detail-view"

export const dynamic = "force-dynamic"

export default async function StockCountDetailPage({ params }: { params: { id: string } }) {
  const detail = await getStockCountDetail(params.id)
  if (!detail) notFound()
  return (
    <div className="space-y-6">
      <div className="flex items-center justify-between">
        <div>
          <h1 className="text-[26px] font-semibold tracking-tight text-foreground">재고실사 {detail.countNo}</h1>
          <p className="mt-1 text-[15px] text-muted-foreground">
            {detail.warehouseName} · {detail.scopeNote ?? "창고 전체"}
          </p>
        </div>
        <Link href="/app/mes/inventory/stock-count" className="text-[14px] text-primary underline-offset-4 hover:underline">
          실사 목록
        </Link>
      </div>
      <StockCountDetailView detail={detail} />
    </div>
  )
}
