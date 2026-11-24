# NMES 2.0 Phase 1 — 운영 반영 전 절차

이 문서는 Phase 1(`fix/nmes-v2-phase1-stabilization`)에서 바뀐 동작 중 **운영 반영 전에 사람이 확인·실행해야 하는 것**을 정리한다.
운영 DB·Supabase·Vercel에는 접속하지 않았고, 아래 내용은 로컬 `*_test` DB 검증을 근거로 한다. 운영 반영은 별도 승인 후 진행한다.

## 1. 신규 마이그레이션 2개 (추가 전용, 기존 데이터 변경 없음)
| 디렉터리 | 내용 | 비고 |
|---|---|---|
| `20261124100000_login_history_ip_index` | `LoginHistory(ipAddress, createdAt)` 인덱스 | `CREATE INDEX IF NOT EXISTS`. 대용량 테이블이면 인덱스 생성 중 쓰기가 잠깐 지연될 수 있다 → 한가한 시간에 적용 |
| `20261124110000_receiving_request_idempotency` | `ReceivingRequest` 테이블(입고 멱등성) | 새 테이블 + FK 3개. 기존 테이블 변경 없음 |

- 기존 마이그레이션 53개와 Phase 0 repair 5개는 수정하지 않았다. `npm run db:verify:checksums` 로 확인한다.
- `.gitattributes` 가 `migration.sql` 을 LF 로 고정한다. Windows(`core.autocrlf=true`)에서 체크아웃하면 예전에는 CRLF 가 되어 Prisma 체크섬이 달라질 수 있었다.
  이미 CRLF 로 체크아웃된 작업 폴더는 migration 파일을 지우고 `git checkout-index -f` 로 다시 만든 뒤 `db:verify:checksums` 로 확인한다.
- 신규 DB 구축(`db:deploy`) → `db:verify:diff` 결과가 `LotRule` 3문장(의도적으로 보존)뿐인지 확인한다.

## 2. 배포 전 필수: 인증 환경변수 검증 (H-23)
`JWT_SECRET` 이 서버(Edge 런타임 포함)에서 읽히지 않으면 middleware 가 `/app` 전체를 503 으로 차단한다(fail-closed). 우회 플래그는 없다.

```powershell
node scripts/check-auth-env.js --file <배포 환경변수 파일>
```
- 값은 출력하지 않는다. `JWT_SECRET`(32자 이상), `POP_PIN_SECRET`, `POP_WORKER_SESSION_SECRET`, `DATABASE_URL` 이 `OK` 여야 한다.
- Vercel 은 Edge 런타임(middleware)에도 환경변수가 전달되는지 **스테이징에서 로그인 → 업무 화면 이동**으로 확인한다.
- 이 검증을 통과하지 못하면 배포하지 않는다.

## 3. 운영 전 읽기 전용 점검
| 대상 | 방법 | 목적 |
|---|---|---|
| Phase 0 preflight | `scripts/sql/phase0-preflight-readonly.sql` | 마이그레이션 적용 상태 |
| Supabase Data API 노출 (H-13) | `scripts/sql/supabase-public-access-readonly.sql` + 대시보드에서 Data API 사용 여부 | anon 키로 public 테이블에 접근 가능한지. **앱은 Data API 를 쓰지 않는다**(Prisma 서버 접속만 사용). RLS/GRANT 변경은 하지 않았다 |

## 4. 권한 카탈로그 초기화 (S-14)
```powershell
npm run db:ensure-permissions                      # dry-run: 누락 행만 보고
npm run db:ensure-permissions -- --apply           # 누락 행만 INSERT
```
- INSERT 만 한다(`skipDuplicates`). 고객사가 바꾼 권한 값은 읽지도 덮어쓰지도 않는다. 두 번 실행해도 결과가 같다.
- 운영 DB 적용은 승인 후 사람이 직접 실행한다.

## 5. 로그인 제한의 실제 효력 범위 (S-06 / S-07)
- 계정 잠금(5회 실패)과 IP 제한은 DB(`UserCredential`, `LoginHistory`)에 기록하므로 **서버 인스턴스가 여러 개여도 같은 제한**이 적용된다(프로세스 메모리 카운터를 쓰지 않는다).
- 자동 잠금은 15분 후 풀린다. `lockedAt` 없이 잠긴 계정(관리자·DBA 가 직접 건 잠금)은 자동으로 풀리지 않는다.
- IP 는 프록시 헤더(`x-forwarded-for`/`x-real-ip`)를 따른다. 앞단이 이 헤더를 덮어쓰지 않으면 IP 제한은 우회될 수 있다 → 호스팅 설정 확인 필요. 계정 잠금은 IP 와 무관하다.
- 공장 안 POP 태블릿이 같은 공인 IP 를 쓰면 한 대의 반복 실패가 같은 IP 의 다른 태블릿 로그인에도 영향을 줄 수 있다(10회/10분 한도).
- POP PIN 이 4자리(1만 가지)라서 IP 제한만으로는 분산 공격을 막을 수 없다. 자릿수 확대는 정책 결정 사항이다.

## 6. 입고 화면 동작 변경 (A-06 / B-14)
- 입고 요청마다 `requestId` 를 보낸다. 같은 요청의 재전송(응답 유실·더블클릭)은 중복 입고 없이 기존 결과를 돌려준다.
- 실패하면 입고 창이 닫히지 않고 입력값과 사유가 유지된다. 일부 품목만 성공한 경우 성공 품목은 "입고 완료"로 잠긴다.
- 입고는 발주 상태가 `ORDERED` 또는 `PARTIAL_RECEIVED` 일 때만 가능하다(DRAFT/CANCELLED/RECEIVED 발주 입고 거부).
- 입고 수량은 소수점 6자리까지, 합격+불합격은 입고수량과 정확히 같아야 한다(예전 0.001 허용오차 제거).
