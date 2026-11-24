-- A-01: 검사기준 없는 불량 등록 허용. 추가 전용 완화 변경 — 기존 행·FK(ON DELETE RESTRICT)·인덱스는 그대로다.
ALTER TABLE "QualityInspection" ALTER COLUMN "inspectionSpecId" DROP NOT NULL;
