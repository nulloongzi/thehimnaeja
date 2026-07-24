# 위하랑(Smart²CP) MCP 서버 — 인수인계 / 진행 현황

## 0. 한 줄 요약
위하랑 그룹웨어(일정·메일) 조회용 **MCP 서버를 Railway에 배포**했고, 위하랑의 IP 화이트리스트 정책 때문에 **GCP 고정 IP VM의 프록시를 경유**시켜 호출한다. **인프라·코드·연결은 전부 완료**, 마지막으로 **위하랑 측에서 IP(`34.64.63.69`)를 승인**해주면 끝.

## 1. 아키텍처 / 데이터 흐름
```
MCP 클라이언트(Claude 등)
   → Railway 서비스 wehago-mcp  (https://wehago-mcp-production.up.railway.app/mcp)
      → tinyproxy (GCP VM, 고정 IP 34.64.63.69:8888, BasicAuth)
         → 위하랑 API (https://gwapi.weharang.com)
```
- **왜 프록시?** 위하랑은 등록된 고정 IP만 허용. Railway 송신 IP는 유동이라 직접 호출 불가 → 고정 IP VM의 포워드 프록시를 경유해 그 IP를 위하랑에 화이트리스트 등록하는 구조.

## 2. 구성요소

### 2-1. Railway (계정 `thehimenc@gmail.com`)
| 항목 | 값 |
|---|---|
| 프로젝트 / 환경 | `empathetic-wholeness` / `production` |
| 서비스 | `wehago-mcp` |
| 공개 URL | `https://wehago-mcp-production.up.railway.app` (MCP: `/mcp`, 헬스: `/`) |
| 배포 방식 | **로컬 코드 직접 업로드 (`railway up`)** — GitHub 미연결 |
| 런타임 | Node / Express + MCP StreamableHTTP, `npm start` → `node src/index.js` |

### 2-2. GCP VM (프록시) — 프로젝트 `g2b-urban`
| 항목 | 값 |
|---|---|
| VM | `himnaeja` (asia-northeast3) |
| 고정 IP | `himnaeja-ip = 34.64.63.69` (예약·attach 완료) |
| 프록시 | `tinyproxy 1.11.1`, `:8888`, BasicAuth 사용자 `himuser` |
| 설정파일 | `/etc/tinyproxy/tinyproxy.conf` (`Port 8888`, `BasicAuth himuser <비번>`, Allow 전체 허용) |
| 방화벽 | `allow-wehago-proxy`: 태그 `wehago-proxy` → `tcp:8888`, 소스 `0.0.0.0/0` |

### 2-3. 코드
| 항목 | 값 |
|---|---|
| 레포 / 브랜치 | `nulloongzi/thehimnaeja` / `claude/elegant-turing-LWXtY` |
| 앱 경로 | `Desktop/wehago-mcp` (`src/index.js`, `railway.json`, `package.json`) |

## 3. 환경변수 (Railway 서비스에 설정)
| 변수 | 용도 | 현재 |
|---|---|---|
| `WEHAGO_API_KEY` | 위하랑 API 키 | 설정됨 |
| `WEHAGO_HTTP_PROXY` | `http://himuser:<비번>@34.64.63.69:8888` | 설정됨 |
| `WEHAGO_DEFAULT_EMP_NO` | 기본 사번(선택, 미지정 시 도구 인자로 전달) | 미설정 |
| `WEHAGO_SCHEDULE_FOLDER_IDS` | 일정 폴더 ID 고정용(아래 5장) | 미설정(승인 후 설정) |
| `WEHAGO_BASE_URL` | API 베이스(기본 `https://gwapi.weharang.com:443`) | 기본값 사용 |

> ⚠️ 비밀값(API 키, 프록시 비번)은 **Railway env에만** 둔다. 코드·깃에 절대 커밋 금지.

## 4. MCP 도구 (5개)
- `wehago_schedule_folders` — 권한 있는 일정 폴더 ID 목록 (`/schedule/aclfolder`) **※ 1일 1회 제한**
- `wehago_list_schedule` — 일정 목록 (`/schedule/list`, folderIDs 필요)
- `wehago_view_schedule` — 일정 상세 (`/schedule/view`)
- `wehago_list_mail` — 메일 목록 (`/mail/list`)
- `wehago_view_mail` — 메일 상세 (`/mail/view`)

## 5. 알려진 제약 (중요)
1. **위하랑 IP 화이트리스트 필수** — 미등록 IP는 `{"status":"FAIL","code":"NOTALLOWED_IP"}`로 인증 전에 거부됨. 우회 불가.
2. **`/schedule/aclfolder`는 1일 1회 + 실패해도 차감.** 이 때문에 다음을 구현함(commit `8d4a82d`):
   - `list_schedule`의 aclfolder **자동 호출 제거** → folderIDs 우선순위 `인자 → env WEHAGO_SCHEDULE_FOLDER_IDS → 캐시`
   - aclfolder는 `getAclFolder()` 한 곳에서만 호출, **24h 성공 캐시 / 실패 미캐시 / 재시도 차단**, `force=Y`로만 강제 갱신
   - → **folderID를 한 번 받아 env에 박아두면 쿼터 0 소모로 매일 자동화 가능**
3. 메일 도구는 위 제약과 무관.

## 6. 진행 상황 체크리스트
| # | 항목 | 상태 |
|---|---|---|
| ① | Railway 배포 + 환경변수 | 완료 |
| ② | tinyproxy + BasicAuth + 고정 IP + 방화벽 | 완료 |
| ③ | Railway→프록시→위하랑 경로 검증 (NOTALLOWED_IP 도달 확인) | 완료 |
| ④ | **위하랑 IP(`34.64.63.69`) 화이트리스트 등록** | **신청·회신 대기 (유일한 블로커)** |

## 7. 트러블슈팅 히스토리 (재발 방지용)
- **GitHub 연결 실패**: Railway GitHub 앱이 wehago 레포 권한 없어 `railway add --repo`가 Unauthorized → **`railway up` 로컬 직접 배포로 우회**. (추후 대시보드에서 GitHub 연결 전환 가능)
- **`fetch failed` → `UND_ERR_ABORTED`**: 원인은 `WEHAGO_HTTP_PROXY` 값을 `<...>`로 감쌌던 것. `<` `>`는 URL 금지문자(RFC 3986) → 자격 파싱 깨짐 → tinyproxy 401. **`<>` 제거로 해결.**
- tinyproxy 1.11은 인증 실패 시 407이 아니라 **401** 반환(헷갈리지 말 것).

## 8. 화이트리스트 승인 후 할 일 (다음 단계)
1. `wehago_schedule_folders` **1회** 실행 → folderID 목록 확보
2. 그 값을 Railway `WEHAGO_SCHEDULE_FOLDER_IDS`에 저장 → **Deploy**
3. `wehago_list_schedule`/`view`로 실제 동작 검증
4. 메일 도구도 동작 확인

## 9. 운영/개발 주의
- 코드 수정 후 배포: `Desktop/wehago-mcp`에서 `railway up` (GitHub 미연결이라 `git push`로는 자동배포 안 됨).
- tinyproxy는 방화벽이 `0.0.0.0/0`이라 **BasicAuth가 유일한 방어선** → 비번 강하게 유지.
- aclfolder는 절대 남발/재시도 금지(쿼터 차감).
- 참고: Smart²CP API 문서, Swagger `https://gwapi.weharang.com/api/swagger-ui/index.html`.

## 10. 주요 커밋 이력
- `2e86e6a` 위하랑(Smart2CP) 일정·메일 조회 MCP 서버 추가
- `a9e9ef1` Railway 배포용 헬스 엔드포인트 + railway.json 추가
- `8522135` 고정 IP 확보용 아웃바운드 프록시 경유 옵션 추가
- `5695593` callWehago 에러 로그에 err.cause 추가(진단)
- `8d4a82d` 일정 폴더(aclfolder) 1일 1회 제한 대응 — 자동호출 제거·캐시·env 고정

---

## 11. 🚨 대체(Deprecation) 진행 상황 — 2026-07-24 갱신

변지민 사원이 그룹웨어팀 컨택으로 만든 통합본 `wehago-schedule.js`(**일정 6종 + 메일 3종** 도구, 2026-07-24 위하랑 API 라이브 검증 완료)의 완성도가 이 독립 서버보다 높아, **himreport-mcp에 드롭인 통합하여 이 wehago-mcp 서비스를 대체하기로 결정**. 우리가 세운 프록시 인프라(`34.64.63.69` GCP VM tinyproxy)는 **공유 자산으로 계속 유지** — 통합본도 동일 프록시를 재사용.

### 완료된 것 (2026-07-24)
- `the-him` 프로젝트 → `himreport-mcp-prod` 서비스에 WEHAGO_* env 5개 이관 (`--skip-deploys`, 재시작 없음):
  - `WEHAGO_API_KEY`, `WEHAGO_HTTP_PROXY` (이 서비스에서 복사)
  - `WEHAGO_PUBLIC_EMP_NO=0021`, `WEHAGO_REGISTER_EMP_NO=0021` (기본 계정 = 더힘)
  - `WEHAGO_SCHEDULE_FOLDER_IDS=20147,50079,20145,20162,20156,20159,52179,2` (2026-07-24 실측 folder IDs: 도시계획실·기반시설실·회사일정·경영지원실·공간기획실·PCM·휴가일정·내 일정)

### 남은 작업 — himreport-mcp 소스 레포에서 필요 (이 세션의 GitHub 스코프 밖)
1. `wehago-schedule.js` 드롭인 파일을 himreport-mcp `src/`에 복사
2. 진입점에 두 줄 추가:
   ```js
   import { registerWehagoTools } from "./wehago-schedule.js";
   registerWehagoTools(server);
   ```
3. `undici` 의존성 확인 — 없으면 `npm i undici`
4. push → himreport-mcp-prod 자동 재배포 → 위하랑 도구 9종(`wehago_list_schedule`·`view_schedule`·`add_schedule`·`modify_schedule`·`delete_schedule`·`schedule_folders`·`list_mail`·`view_mail`·`send_mail`) 노출 확인

### 최종 정리 (통합 검증 완료 후)
- 이 `wehago-mcp` 서비스는 사용 중단 (Railway에서 Stop 또는 Delete)
- `thehimenc-git/wehago-mcp` 레포는 아카이브 (README에 "himreport-mcp로 통합됨" 명시)
- **프록시 인프라(GCP VM `34.64.63.69` + tinyproxy)는 절대 폐기 금지** — himreport가 계속 씀
