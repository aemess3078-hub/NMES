# NMES 2.0 Phase 0 — 마이그레이션 정합성 운영 절차

이 문서는 Phase 0(`fix/nmes-v2-phase0-migration`)에서 바뀐 DB 마이그레이션 동작과 운영 절차를 설명한다.
**운영 DB의 실제 상태는 확인하지 않았으므로, 아래 절차는 로컬 테스트 DB 검증을 근거로 한 계획이며 운영 마이그레이션의 안전성을 보장하지 않는다.**

## 1. 무엇이 바뀌었나
| 구분 | 내용 |
|---|---|
| 신규 마이그레이션 5개(`*_nmes2_*`) | 빈 DB에서 NMES 마이그레이션이 중단되던 3곳(H1~H3)과 누락된 객체를 멱등 SQL로 보정. 기존 53개 `migration.sql`은 수정·삭제하지 않음 |
| `prisma/schema.prisma` | 선택 관계 FK 8개에 `onDelete: Restrict` 명시(DB는 이미 RESTRICT). `prisma migrate dev`가 FK를 SET NULL로 바꾸는 마이그레이션을 만들지 않게 함 |
| `npm run db:deploy` | 실패 시 중단. baseline / `resolve --applied` 를 자동 실행하지 않음. Prisma 출력은 접속 문자열을 가린 채 표시 |
| `npm run db:baseline` | P3005(스키마는 있고 이력이 없음) 상황 전용의 **명시적** 절차. 기본은 dry-run |
| `npm run db:push` / `db:migrate` | 로컬 `*_test` DB에서만 실행(`scripts/prisma-guarded.js`). 그 외 DB는 거부 |
| 검증 도구 | `scripts/db/verify-migrations.js`, `scripts/helpers/local-test-db-guard.js`, `scripts/sql/phase0-preflight-readonly.sql` |

## 2. 신규 repair 마이그레이션
| 디렉터리 | 해결 | 기존 DB에서 |
|---|---|---|
| `20260328145900_nmes2_repair_inventory_balance_location_unique` | `20260328150000`의 `DROP INDEX`(제약 소유 인덱스) 실패 | `20260328150000`이 이미 적용되었으면 no-op |
| `20260909130000_nmes2_repair_lms_equipment_schema` | `20260910000000`이 참조하는 enum·테이블(`CheckResult`, `EquipmentRepairRequest` 등) 누락 | 객체가 있으면 no-op |
| `20260914100000_nmes2_repair_work_order_manufacturing_no_index` | `20260914190000`의 제약명이 부분 유니크 인덱스와 충돌 | 제약이 이미 있으면 no-op. 이미 적용 표시된 DB에 부분 인덱스만 있으면 인덱스를 지우고 **동등한 UNIQUE 제약을 만들어 유일성 유지** |
| `20260929130000_nmes2_repair_numbering_support_schema` | `NumberingRule`/`NumberingSequence`/`SupportRequest` + enum 4 누락 | 객체가 있으면 no-op |
| `20260930130000_nmes2_reconcile_index_names` | `WorkStandardMapping` 인덱스 이름 2개(63자 절단) | 이름이 맞으면 no-op |

- 타임스탬프는 청운커팅의 repair(`20260909120000`, `20260914090000`, `20260929120000`, `20260930120000`)보다 **뒤**, 대상 마이그레이션보다 **앞**으로 정했다. R1(`20260328145900`)은 청운이 수정한 `20260328150000`보다 앞이다.
- `LotRule` 테이블은 **삭제하지 않는다**(데이터 보존). `prisma migrate diff`에는 `LotRule` 삭제만 남으며 이는 의도된 허용 차이다.
- 이미 적용된 마이그레이션보다 앞선 타임스탬프의 신규 마이그레이션도 `prisma migrate deploy`가 같은 실행에서 순서대로 적용한다(Prisma 5.22.0, 로컬 테스트 DB에서 확인).

## 3. 운영 반영 전 점검 (읽기 전용)
```bash
psql "<연결 문자열>" -v ON_ERROR_STOP=1 -f scripts/sql/phase0-preflight-readonly.sql
```
READ ONLY 트랜잭션으로 실행되며 SELECT만 포함한다. 다음이면 **중단**하고 원인을 먼저 해결한다.
- `failed_or_running > 0` 또는 `rolled_back > 0`
- `_prisma_migrations` 테이블 없음(→ `npm run db:baseline` dry-run 검토)
- 섹션 5(제조번호 중복)가 행을 반환
- 운영 중인 시스템에서 섹션 3의 객체가 비어 있는 경우(원인 확인 전 배포 금지)

## 4. 적용 순서
1. DB 백업(복원 가능성까지 확인) — 반드시 먼저.
2. preflight SQL 실행·결과 보관.
3. 애플리케이션 배포와 별개로 `npm run db:deploy` 실행(대상 DB의 환경변수 사용). 신규 repair 5개가 적용되어야 한다.
4. 성공하면 `npx prisma migrate status`로 pending 0 확인.
5. 앱 배포. (이 변경은 앱 코드를 바꾸지 않는다.)

## 5. 실패했을 때
1. `db:deploy`는 실패한 마이그레이션 이름과 Prisma 오류 코드를 출력하고 종료 코드 1로 끝난다. **아무것도 적용 완료로 표시하지 않는다.**
2. 원인을 분석한다. **기존 마이그레이션 파일은 수정하지 않는다.** 필요하면 새 마이그레이션으로 보정한다.
3. 실패가 SQL 오류로 중간에 멈춘 경우에만, 원인을 제거한 뒤 해당 마이그레이션 하나를 `npx prisma migrate resolve --rolled-back <이름>`으로 "롤백됨" 표시하고 `db:deploy`를 다시 실행한다. `--applied`는 오류 우회 수단으로 쓰지 않는다.
4. 운영 DB reset / seed / `db push` 금지.

## 6. 로컬 검증 방법
```bash
# .env.test.example 참고(값은 로컬 테스트용만). 가드: localhost + *_test DB + NMES_TEST_DB_CONFIRM=YES_LOCAL_TEST_DB
npm run test:local-test-db-guard
npm run db:verify:fresh        # 빈 DB에서 전체 적용
npm run db:verify:diff         # schema.prisma ↔ DB (LotRule만 허용)
npm run db:verify:checksums    # 디스크의 migration.sql ↔ 적용 기록 checksum
```

## 7. 알려진 한계
- 운영 DB 상태 미확인. 기존 DB가 어떤 경로(baseline, 외부 스키마 생성 등)로 만들어졌는지 모른다.
- `prisma migrate deploy`는 이미 적용된 마이그레이션 파일이 수정되어도 오류를 내지 않는다(로컬에서 확인). checksum 변경은 `npm run db:verify:checksums`로만 탐지한다.
- Windows(CRLF 체크아웃)와 Linux(LF)에서 같은 파일의 checksum이 달라질 수 있다. `.gitattributes`로 줄바꿈을 고정하는 것은 이번 범위에 넣지 않았다.
