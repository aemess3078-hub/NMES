-- S-06/S-07: IP 단위 로그인 실패 제한 조회용 인덱스 (추가 전용, 데이터 변경 없음)
CREATE INDEX IF NOT EXISTS "LoginHistory_ipAddress_createdAt_idx" ON "LoginHistory"("ipAddress", "createdAt");
