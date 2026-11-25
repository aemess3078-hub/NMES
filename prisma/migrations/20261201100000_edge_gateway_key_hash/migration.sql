-- S-10: NCWatch 게이트웨이 인증키 해시 저장.
-- 추가 전용 + 제약 완화: 기존 apiKey(평문) 값은 그대로 두고, 인증에 성공할 때 서버가 해시로 전환한 뒤 평문을 비운다(NULL).
-- 기존 행 데이터는 변경하지 않는다.
ALTER TABLE "EdgeGateway" ADD COLUMN "apiKeyHash" TEXT;
CREATE UNIQUE INDEX "EdgeGateway_apiKeyHash_key" ON "EdgeGateway"("apiKeyHash");
ALTER TABLE "EdgeGateway" ALTER COLUMN "apiKey" DROP NOT NULL;
ALTER TABLE "EdgeGateway" ALTER COLUMN "apiKey" DROP DEFAULT;
