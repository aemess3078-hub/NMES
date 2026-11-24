-- D-01 사전 점검 (읽기 전용 — SELECT 만 사용한다). 운영 DB 에는 승인 후 DBA 가 실행한다.
-- 마이그레이션 20261124130000_production_plan_item_allocation 이 어떤 행을 자동 분류하고
-- 어떤 행을 미분류(NULL)로 남기는지 미리 보여 준다.

-- 1) 요약: 자동 분류 대상 / 미분류 예상
WITH item_sum AS (
  SELECT ppi."salesOrderItemId",
         SUM(ppi."plannedQty") FILTER (WHERE pp."status" <> 'CANCELLED') AS active_planned
    FROM "ProductionPlanItem" ppi
    JOIN "ProductionPlan" pp ON pp."id" = ppi."planId"
   WHERE ppi."salesOrderItemId" IS NOT NULL
   GROUP BY ppi."salesOrderItemId"
)
SELECT
  COUNT(*) FILTER (WHERE ppi."salesOrderItemId" IS NULL)                                   AS stock_rows,
  COUNT(*) FILTER (WHERE ppi."salesOrderItemId" IS NOT NULL
                   AND (pp."status" = 'CANCELLED' OR COALESCE(s.active_planned, 0) <= soi."qty")) AS order_rows,
  COUNT(*) FILTER (WHERE ppi."salesOrderItemId" IS NOT NULL
                   AND pp."status" <> 'CANCELLED' AND COALESCE(s.active_planned, 0) > soi."qty")  AS unclassified_rows
  FROM "ProductionPlanItem" ppi
  JOIN "ProductionPlan" pp ON pp."id" = ppi."planId"
  LEFT JOIN "SalesOrderItem" soi ON soi."id" = ppi."salesOrderItemId"
  LEFT JOIN item_sum s ON s."salesOrderItemId" = ppi."salesOrderItemId";

-- 2) 미분류로 남을 수주품목(수주수량보다 많이 계획된 기존 데이터) — 소유자가 수량을 확인해야 한다.
SELECT so."orderNo", i."code" AS item_code, soi."qty" AS order_qty,
       SUM(ppi."plannedQty") FILTER (WHERE pp."status" <> 'CANCELLED') AS active_planned_qty,
       COUNT(*) FILTER (WHERE pp."status" <> 'CANCELLED')            AS active_plan_item_count
  FROM "SalesOrderItem" soi
  JOIN "SalesOrder" so ON so."id" = soi."salesOrderId"
  JOIN "Item" i ON i."id" = soi."itemId"
  JOIN "ProductionPlanItem" ppi ON ppi."salesOrderItemId" = soi."id"
  JOIN "ProductionPlan" pp ON pp."id" = ppi."planId"
 GROUP BY so."orderNo", i."code", soi."id", soi."qty"
HAVING SUM(ppi."plannedQty") FILTER (WHERE pp."status" <> 'CANCELLED') > soi."qty"
 ORDER BY so."orderNo", i."code";

-- 3) 참고(A-10): 기본 BOM 이 둘 이상인 품목 — ECN 적용 전에 소유자가 하나를 고른다(자동 변경하지 않음).
SELECT i."code", COUNT(*) AS default_active_boms
  FROM "BOM" b JOIN "Item" i ON i."id" = b."itemId"
 WHERE b."isDefault" AND b."status" = 'ACTIVE'
 GROUP BY i."code" HAVING COUNT(*) > 1 ORDER BY i."code";
