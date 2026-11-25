// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: feature.actions.ts


import { enableFeature, disableFeature, getFeatureCatalog } from "@/lib/services/feature.service"
import { revalidatePath } from "next/cache"



export async function getCatalogWithStatus(tenantId: string) {
  const catalog = await getFeatureCatalog()

  return catalog.map((feature) => ({
    ...feature,
    isEnabled: true,
  }))
}


export async function enableFeatureAction(tenantId: string, featureCode: string) {
  const result = await enableFeature(tenantId, featureCode)
  revalidatePath("/app/mes/features")
  revalidatePath("/app/mes")
  return result
}


export async function disableFeatureAction(tenantId: string, featureCode: string) {
  const result = await disableFeature(tenantId, featureCode)
  revalidatePath("/app/mes/features")
  revalidatePath("/app/mes")
  return result
}
