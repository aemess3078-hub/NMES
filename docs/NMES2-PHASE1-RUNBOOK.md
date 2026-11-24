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
- **POP PIN 정책(확정)**: 기존 4자리 PIN 을 유지한다(자릿수 확대·기존 PIN 데이터 변경·추가 인증/MFA 도입 없음). 이 정책은 분산 공격 위험을 이유로 바꾸지 않는다.
  잔여 위험(문서화): 4자리는 1만 가지라서 **여러 IP 에서 나누어 시도하는 공격은 IP 제한만으로 막을 수 없다**. 완화책은 IP 당 실패 10회/10분 제한, 가입 화면 PIN 사용 여부 확인(공개 액션)의 IP 당 20회/10분 제한,
  로그에 PIN·이름·지문을 남기지 않음이다. 비정상적으로 많은 `POP_PIN`/`POP_PIN_CHECK` 기록(`LoginHistory`)을 주기적으로 확인하면 시도를 발견할 수 있다.
- **x-forwarded-for 신뢰 확인(운영 배포 전 필수 점검)**: 로그인·POP·PIN 확인의 IP 제한은 `x-forwarded-for`(없으면 `x-real-ip`)를 그대로 사용한다.
  앞단(호스팅/프록시)이 클라이언트가 보낸 이 헤더를 **덮어쓰는지** 확인되지 않은 상태에서는 IP 제한이 완전히 유효하다고 보장하지 않는다(공격자가 헤더를 바꿔 우회 가능). 계정 잠금은 IP 와 무관하게 동작한다.
  헤더가 없으면 IP 제한은 적용되지 않는다(계정 잠금만 동작). 확인 방법: 스테이징에서 임의의 `x-forwarded-for` 값을 붙여 요청했을 때 서버가 받는 값이 호스팅이 덧붙인 실제 IP 인지 점검.

## 6. 입고 화면 동작 변경 (A-06 / B-14)
- 입고 요청마다 `requestId` 를 보낸다. 같은 요청의 재전송(응답 유실·더블클릭)은 중복 입고 없이 기존 결과를 돌려준다.
- 실패하면 입고 창이 닫히지 않고 입력값과 사유가 유지된다. 일부 품목만 성공한 경우 성공 품목은 "입고 완료"로 잠긴다.
- 입고는 발주 상태가 `ORDERED` 또는 `PARTIAL_RECEIVED` 일 때만 가능하다(DRAFT/CANCELLED/RECEIVED 발주 입고 거부).
- 입고 수량은 소수점 6자리까지, 합격+불합격은 입고수량과 정확히 같아야 한다(예전 0.001 허용오차 제거).

## 7. 설비 연동 조회 보안 (게이트웨이 API 키)
- `getGateways` 는 예전에 EdgeGateway 행 전체(설비 수집 인증 키 `apiKey` 포함)를 돌려주었고 로그인한 모든 역할이 서버 액션을 직접 호출할 수 있었다. 이제 개발자 전용이며 `apiKey` 는 응답에 포함되지 않는다(키는 게이트웨이 생성 직후 1회만 표시).
  `getConnections`(host/config), `getTags`, `getNcwatchMappings` 도 해당 화면과 같이 개발자 전용이다. NCWatch 기계 인증(`X-Agent-Key` → `EdgeGateway.apiKey`)과 키오스크·모니터링 경량 API 는 변경하지 않았다.
- **이미 노출되었을 가능성**: 이전 버전을 운영한 환경에서는 게이트웨이 키가 로그인 사용자에게 노출될 수 있었다. 키 교체는 현장 수집 프로그램 일정과 맞춰야 하므로(H-26) 이번 작업에서 교체하지 않았다 — 운영 반영 시 교체 여부를 결정한다.

## 8. 회귀 테스트 실행 (로컬 전용)
```powershell
npm run test:regression:local -- --out <결과 폴더>
```
- 시작 전에 `DATABASE_URL`/`DIRECT_URL` 이 로컬 `*_test` DB 인지 가드로 확인하고(아니면 아무것도 실행하지 않음), 환경변수에 Supabase 문자열이 있으면 중단한다.
- 소스에 고객사 Supabase project ref 가 하드코딩된 테스트와 브라우저 스모크(f22/f23)는 **호출하지 않고 분리**한다(목록은 실행 결과에 출력).
