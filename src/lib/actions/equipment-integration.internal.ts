// "use server" 파일 밖에 둔 서버 전용 코드(외부에서 서버 액션으로 호출할 수 없다). 원본: equipment-integration.actions.ts


import { prisma } from "@/lib/db/prisma"
import { generateAgentKey, hashAgentKey, keepLegacyKeyEnabled, legacyKeyPlaceholder } from "@/lib/ncwatch/auth"
import {
  ConnectionProtocol,
  TagDataType,
  TagCategory,
  GatewayStatus,
  Prisma,
} from "@prisma/client"
import { revalidatePath } from "next/cache"
import { requireDeveloper } from "@/lib/auth"
import { requireResourcePermission } from "@/lib/auth/role-permissions"


// ─── Types ────────────────────────────────────────────────────────────────────

export type EdgeGatewayRow = {
  id: string
  tenantId: string
  siteId: string
  name: string
  description: string | null
  status: GatewayStatus
  lastHeartbeat: Date | null
  createdAt: Date
  updatedAt: Date
  site: { id: string; code: string; name: string }
  _count: { connections: number }
}

export type EquipmentConnectionRow = {
  id: string
  equipmentId: string
  gatewayId: string
  protocol: ConnectionProtocol
  host: string | null
  port: number | null
  config: any
  isActive: boolean
  createdAt: Date
  updatedAt: Date
  equipment: { id: string; code: string; name: string }
  gateway: { id: string; name: string }
  _count: { tags: number }
}

export type DataTagRow = {
  id: string
  connectionId: string
  tagCode: string
  displayName: string
  dataType: TagDataType
  unit: string | null
  category: TagCategory
  plcAddress: string
  scaleFactor: number | null
  offset: number | null
  samplingMs: number
  deadband: number | null
  isActive: boolean
  createdAt: Date
  updatedAt: Date
  connection: {
    id: string
    protocol: ConnectionProtocol
    equipment: { id: string; code: string; name: string }
    gateway: { id: string; name: string }
  }
}

export type NcwatchMappingStatus = "MAPPED" | "UNMAPPED" | "INACTIVE"

export type NcwatchMappingRow = {
  id: string | null
  tenantId: string
  siteId: string | null
  machineName: string
  equipmentId: string | null
  equipment: { id: string; code: string; name: string } | null
  isActive: boolean
  memo: string | null
  status: NcwatchMappingStatus
  statusCode: number | null
  statusLabel: string | null
  lastReceivedAt: Date | null
  lastSyncResult: string | null
  lastSyncMessage: string | null
  lastSyncAt: Date | null
  createdAt: Date | null
  updatedAt: Date | null
}

// ─── Input Types ──────────────────────────────────────────────────────────────

export type CreateGatewayInput = {
  siteId: string
  name: string
  description?: string | null
}

export type UpdateGatewayInput = {
  name?: string
  description?: string | null
  status?: GatewayStatus
}

export type CreateConnectionInput = {
  equipmentId: string
  gatewayId: string
  protocol: ConnectionProtocol
  host?: string | null
  port?: number | null
  config?: Prisma.InputJsonValue | null
}

export type UpdateConnectionInput = {
  protocol?: ConnectionProtocol
  host?: string | null
  port?: number | null
  config?: Prisma.InputJsonValue | null
}

export type CreateTagInput = {
  connectionId: string
  tagCode: string
  displayName: string
  dataType: TagDataType
  unit?: string | null
  category: TagCategory
  plcAddress: string
  scaleFactor?: number | null
  offset?: number | null
  samplingMs?: number
  deadband?: number | null
}

export type UpdateTagInput = {
  displayName?: string
  dataType?: TagDataType
  unit?: string | null
  category?: TagCategory
  plcAddress?: string
  scaleFactor?: number | null
  offset?: number | null
  samplingMs?: number
  deadband?: number | null
}

export type UpsertNcwatchMappingInput = {
  id?: string | null
  machineName: string
  equipmentId?: string | null
  isActive?: boolean
  memo?: string | null
}

export type NcwatchDefaultTagDefinition = {
  tagCode: string
  displayName: string
  dataType: TagDataType
  unit: string | null
  category: TagCategory
  plcAddress: string
  isVisible: boolean
  isPrimary: boolean
  displayOrder: number
}

export type CopyTagConflictMode = "SKIP" | "UPDATE" | "REPLACE"

export type CopyEquipmentTagsInput = {
  sourceEquipmentId: string
  targetEquipmentIds: string[]
  conflictMode: CopyTagConflictMode
}

export type CopyEquipmentTagResult = {
  equipmentId: string
  equipmentCode: string
  equipmentName: string
  added: number
  updated: number
  skipped: number
  deleted: number
}

// ─── NCWatch Agent Mapping CRUD ────────────────────────────────────────────────

export function normalizeMachineName(machineName: string) {
  return machineName.trim()
}

export async function resolveNcwatchSiteId(
  tenantId: string,
  machineName: string,
  equipmentId?: string | null
) {
  if (equipmentId) {
    const equipment = await prisma.equipment.findFirst({
      where: { id: equipmentId, tenantId },
      select: { siteId: true },
    })
    if (!equipment) throw new Error("선택한 MES 설비를 찾을 수 없습니다.")
    return equipment.siteId
  }

  const status = await prisma.ncwatchStatus.findUnique({
    where: { tenantId_machineName: { tenantId, machineName } },
    select: { siteId: true },
  })
  return status?.siteId ?? null
}

export const NCWATCH_GATEWAY_NAME = "NCWatch Agent"

export const NCWATCH_DEFAULT_TAGS: NcwatchDefaultTagDefinition[] = [
  // ── 카드 요약(상위 6개) ──────────────────────────────────────────
  {
    tagCode: "STATUS",
    displayName: "운전 상태",
    dataType: "STRING",
    unit: null,
    category: "STATUS",
    plcAddress: "statusLabel",
    isVisible: true,
    isPrimary: true,
    displayOrder: 10,
  },
  {
    tagCode: "PROGRAM_NAME",
    displayName: "가공 프로그램",
    dataType: "STRING",
    unit: null,
    category: "PROCESS",
    plcAddress: "programName",
    isVisible: true,
    isPrimary: false,
    displayOrder: 20,
  },
  {
    tagCode: "MODE",
    displayName: "운전 모드",
    dataType: "STRING",
    unit: null,
    category: "STATUS",
    plcAddress: "modeCode",
    isVisible: true,
    isPrimary: false,
    displayOrder: 30,
  },
  {
    tagCode: "SPINDLE_SPEED",
    displayName: "주축 회전수",
    dataType: "INT",
    unit: "rpm",
    category: "PROCESS",
    plcAddress: "spindleSpeed",
    isVisible: true,
    isPrimary: false,
    displayOrder: 40,
  },
  {
    tagCode: "FEED_RATE",
    displayName: "이송 속도",
    dataType: "INT",
    unit: "mm/min",
    category: "PROCESS",
    plcAddress: "feedRate",
    isVisible: true,
    isPrimary: false,
    displayOrder: 50,
  },
  {
    tagCode: "PART_COUNT",
    displayName: "생산 수량",
    dataType: "INT",
    unit: "ea",
    category: "COUNTER",
    plcAddress: "partCount",
    isVisible: true,
    isPrimary: false,
    displayOrder: 60,
  },
  // ── 파라미터 상세(카드 외, 파라미터보기에서 노출) ────────────────
  {
    tagCode: "TOOL_NO",
    displayName: "공구 번호",
    dataType: "STRING",
    unit: null,
    category: "STATUS",
    plcAddress: "toolNo",
    isVisible: true,
    isPrimary: false,
    displayOrder: 70,
  },
  {
    tagCode: "RATIO",
    displayName: "진행률",
    dataType: "FLOAT",
    unit: "%",
    category: "PROCESS",
    plcAddress: "ratio",
    isVisible: true,
    isPrimary: false,
    displayOrder: 80,
  },
  {
    tagCode: "BLOCK_NUMBER",
    displayName: "블록 번호",
    dataType: "INT",
    unit: null,
    category: "PROCESS",
    plcAddress: "blockNumber",
    isVisible: true,
    isPrimary: false,
    displayOrder: 90,
  },
  {
    tagCode: "O_NUMBER",
    displayName: "프로젝트 번호",
    dataType: "STRING",
    unit: null,
    category: "PROCESS",
    plcAddress: "oNumber",
    isVisible: true,
    isPrimary: false,
    displayOrder: 100,
  },
  {
    tagCode: "ALARM_MESSAGE",
    displayName: "알람 메시지",
    dataType: "STRING",
    unit: null,
    category: "ALARM",
    plcAddress: "alarmMessage",
    isVisible: true,
    isPrimary: false,
    displayOrder: 110,
  },
  {
    tagCode: "POS_X",
    displayName: "X축 위치",
    dataType: "FLOAT",
    unit: "mm",
    category: "PROCESS",
    plcAddress: "positionX",
    isVisible: true,
    isPrimary: false,
    displayOrder: 120,
  },
  {
    tagCode: "POS_Y",
    displayName: "Y축 위치",
    dataType: "FLOAT",
    unit: "mm",
    category: "PROCESS",
    plcAddress: "positionY",
    isVisible: true,
    isPrimary: false,
    displayOrder: 130,
  },
  {
    tagCode: "POS_Z",
    displayName: "Z축 위치",
    dataType: "FLOAT",
    unit: "mm",
    category: "PROCESS",
    plcAddress: "positionZ",
    isVisible: true,
    isPrimary: false,
    displayOrder: 140,
  },
  {
    tagCode: "ALARM_CODE",
    displayName: "알람 코드",
    dataType: "STRING",
    unit: null,
    category: "ALARM",
    plcAddress: "alarmCode",
    isVisible: false,
    isPrimary: false,
    displayOrder: 150,
  },
]

export async function ensureNcwatchConnectionAndDefaultTags(
  tenantId: string,
  equipmentId: string,
  machineName: string
) {
  const equipment = await prisma.equipment.findFirst({
    where: { id: equipmentId, tenantId },
    select: { id: true, siteId: true },
  })
  if (!equipment) throw new Error("선택한 MES 설비를 찾을 수 없습니다.")

  const gateway =
    (await prisma.edgeGateway.findFirst({
      where: { tenantId, siteId: equipment.siteId, name: NCWATCH_GATEWAY_NAME },
      select: { id: true },
    })) ??
    (await prisma.edgeGateway.create({
      data: {
        tenantId,
        siteId: equipment.siteId,
        name: NCWATCH_GATEWAY_NAME,
        description: "Virtual gateway for NCWatch Agent push integration",
        status: "OFFLINE",
      },
      select: { id: true },
    }))

  const connection = await prisma.equipmentConnection.upsert({
    where: {
      equipmentId_gatewayId: {
        equipmentId,
        gatewayId: gateway.id,
      },
    },
    update: {
      protocol: "NCWATCH_AGENT",
      isActive: true,
      host: null,
      port: null,
      config: { machineName },
    },
    create: {
      equipmentId,
      gatewayId: gateway.id,
      protocol: "NCWATCH_AGENT",
      host: null,
      port: null,
      config: { machineName },
      isActive: true,
    },
    select: { id: true },
  })

  await Promise.all(
    NCWATCH_DEFAULT_TAGS.map((tag) =>
      prisma.dataTag.upsert({
        where: {
          connectionId_tagCode: {
            connectionId: connection.id,
            tagCode: tag.tagCode,
          },
        },
        update: {},
        create: {
          connectionId: connection.id,
          tagCode: tag.tagCode,
          displayName: tag.displayName,
          dataType: tag.dataType,
          unit: tag.unit,
          category: tag.category,
          plcAddress: tag.plcAddress,
          samplingMs: 10000,
          isActive: true,
          isEnabled: true,
          isVisible: tag.isVisible,
          isPrimary: tag.isPrimary,
          displayOrder: tag.displayOrder,
          source: "NCWATCH",
        },
      })
    )
  )
}


// ─── Lookup Helpers ───────────────────────────────────────────────────────────

export async function getSitesForGateway(tenantId: string) {
  return prisma.site.findMany({
    where: { tenantId },
    select: { id: true, code: true, name: true },
    orderBy: { name: "asc" },
  })
}


export async function getEquipmentsForConnection(tenantId: string) {
  return prisma.equipment.findMany({
    where: { tenantId, status: "ACTIVE" },
    select: {
      id: true,
      code: true,
      name: true,
      workCenter: { select: { name: true } },
    },
    orderBy: { code: "asc" },
  })
}


export async function getGatewaysForConnection(tenantId: string) {
  return prisma.edgeGateway.findMany({
    where: { tenantId },
    select: { id: true, name: true, status: true },
    orderBy: { name: "asc" },
  })
}


export async function getConnectionsForTag(tenantId: string) {
  return prisma.equipmentConnection.findMany({
    where: {
      equipment: { tenantId },
      isActive: true,
    },
    select: {
      id: true,
      protocol: true,
      equipment: { select: { id: true, code: true, name: true } },
      gateway: { select: { name: true } },
      _count: { select: { tags: true } },
    },
    orderBy: { equipment: { code: "asc" } },
  })
}
