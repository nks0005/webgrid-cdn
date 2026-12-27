# WebGrid

WebGrid는 같은 React 웹사이트에 접속한 사용자들이 공개 정적 파일을 서로 전달하는 브라우저 기반 P2P CDN 연구 프로젝트다. **서버는 AI 예측과 실시간 부하를 바탕으로 어느 피어가 파일을 보낼지 정하고, 브라우저는 WebRTC로 파일을 직접 주고받는다.**

현재 저장소에는 규칙·무작위 할당을 고를 수 있는 Gateway, 브라우저 SDK, React 데모, 결정 기록, 오프라인 학습 비교가 있다. 기본 할당은 빈 업로드 슬롯, 현재 부하, 과거 성공률을 보는 규칙이다. `WEBGRID_POLICY=random`이면 같은 안전 조건의 후보 중 하나를 무작위로 고른다. 학습 모델은 실제 할당에 넣지 않는다.

## 어떤 문제를 푸는가

웹 게임에서 사용자 D가 데이터 팩을 요청했고 A, B, C가 같은 버전을 보유하고 있다고 하자. A의 업로드 속도가 가장 빨라도 이미 여러 명에게 보내는 중이라면, D와 연결이 열려 있는 B가 먼저 전송을 마칠 수 있다. 그 직후 다른 요청이 들어오면 B에 방금 배정한 부하도 고려해야 한다.

**이런 상황에서 AI가 잘 조정한 규칙보다 전송 상대를 더 잘 선택할 수 있을까?** 다운로드 지연과 실패율, 사용자 업로드 한도를 지키면서 추론비를 포함한 운영비가 줄어드는지 검증한다.

연구 제목: *AI-Driven Peer Selection and Load-Aware Scheduling for Browser-Based P2P Static Content Delivery*

## 파일 하나를 받는 과정

1. **배포:** Vite 빌드에서 공유할 파일의 버전·크기·SHA-256을 매니페스트로 만든다. 사이트가 HTTPS로 배포한다.
2. **요청:** 참여에 동의한 사용자의 브라우저는 로컬 캐시를 먼저 확인한다. 파일이 없으면 SDK가 Gateway에 보유자를 문의한다.
3. **예측:** 서버가 동일 버전을 보유한 활성 피어를 찾는다. 모델은 각 송신자와 수신자 조합의 기한 내 성공 확률과 예상 완료 시간을 예측한다.
4. **할당:** Gateway가 현재 전송과 예약을 확인해 피어 한 명의 업로드 슬롯을 확보한다. 적합한 상대가 없으면 CDN을 선택한다.
5. **전송:** 브라우저끼리 파일을 보내고 받는다. 수신 측은 무결성을 확인한 뒤 캐시하고 새 보유자로 등록한다. 연결·검증 실패나 시간 초과 시 CDN에서 받는다.

## 첫 MVP의 범위

- **대상:** 데스크톱 React SPA에서 첫 화면 이후 요청하는 공개 이미지와 게임 데이터 팩. 별도 프로그램 없이 참여 중인 탭만 사용한다.
- **첫 성공 기준:** 다른 기기의 브라우저가 동일 파일을 CDN에 다시 요청하지 않고 직접 받아 검증한다. 송신 탭을 닫으면 수신자는 CDN으로 복귀한다.
- **후속 과제:** 지연 로딩 JS·WASM, 여러 피어에서 동시에 받기, 다중 Gateway. 초기 HTML·SDK·매니페스트와 개인화 파일은 공유하지 않는다.

## 실행

Node.js 24와 Chrome이 필요하다.

```bash
npm install
npm test
npm run build
npm start
```

데모는 `http://127.0.0.1:4173`, Gateway는 `ws://127.0.0.1:8787`이다. 브라우저 두 개에서 각각 **참여**를 누른 뒤, 한쪽이 팩을 받고 다른 쪽이 같은 팩을 받으면 두 번째 결과의 출처가 `peer`여야 한다. 정책을 바꾸려면 `WEBGRID_POLICY=random npm start`로 다시 띄운다. 같은 후보 조건의 선택 분포는 `npm run compare`로 확인한다. 서로 다른 네트워크의 기기끼리 연결하도록 SDK는 기본으로 Google 공개 STUN(`stun:stun.l.google.com:19302`)을 쓴다. 다른 STUN 서버는 `?stun=stun:host:port`로 지정한다.

`http://127.0.0.1:4173/gallery`는 1280×800 사진 24장(약 60MiB)을 보여 주는 갤러리 데모다. 한 브라우저가 **참여하고 갤러리 보기**로 원본에서 받은 뒤 화면에 둔 채로, 다른 브라우저가 같은 버튼을 누르면 사진이 피어로 온다. 사진별 출처·송신자·연결 시간·RTT·원본 복귀 사유와 SDK·원본·Gateway 로그를 화면에 보여 주고 **로그 JSON 저장**으로 내려받는다. 사진은 `npm run build`가 만든다.

전체 확인:

```bash
npm run test:all
```

`npm test`는 슬롯 예약·후보 선택·조각 재조립·선택 시점 계측을 검사한다. Playwright는 두 브라우저 직접 전송, 송신 탭 종료 후 CDN 복귀, 같은 브라우저의 로컬 캐시 재사용을 검사한다. 데모 화면의 **이 탭의 전송 로그**에서 캐시, 할당, 연결, 검증 과정을 보고, **Gateway 동작 로그**에서 세션 등록, heartbeat, 만료, 보유 목록, 후보 선택, 슬롯 예약, 시그널 중계를 확인한다. **Gateway 결정 기록**을 펼치면 선택 전 후보 이력, 이전 수요, 전송 시간, 최종 결과가 보인다. 원본 접근은 **원본 서버 접근**에 남는다.

결정 기록은 `.webgrid/requests.sqlite`에 남는다. 선택 직전에는 파일 크기, 이전 수요, 보유자 수, 송신자 과거 완료 시간·처리량, 수신자 CDN 시간, 예전에 연결된 쌍의 RTT와 경로를 남긴다. 처음 만나는 쌍의 RTT는 비운다. 선택 이후에는 연결·전송·검증 시간, 기한 내 성공, 실패 이유, 실제 경로와 RTT를 결과로만 붙인다. 학습용 행은 `npm run export:training`으로 보낸다. 입력은 선택 직전 값만 쓰고, 고르지 않은 후보의 결과는 넣지 않는다. 무작위 복수 후보 기록은 `npm run collect:random`으로 모은다. 수집은 슬롯 수, 동시 요청, 256KiB·1MiB·4MiB, 연결 재사용을 섞고, 한쪽 보유자에 CPU 또는 네트워크 제한을 걸어 후보 결과가 갈리게 한다. `.venv`에 `requirements-ml.txt`를 설치한 뒤 `npm run train:peer`로 경험 평균·로지스틱 회귀·Random Forest·LightGBM·XGBoost를 비교한다. 학습·시험 분할은 수집 그룹 단위다. 실제 할당은 규칙 또는 무작위가 맡는다.

## npm 패키지

`packages/webgrid`는 SDK·Service Worker·CLI를 묶은 `webgrid` 패키지다. 아직 npm에 배포하지 않았고 `npm pack -w webgrid`로 tarball을 만든다. 다른 프로젝트에서는 다음처럼 쓴다.

```bash
npm i webgrid
npx webgrid build public          # public/webgrid-sw.js 복사, public/share/manifest.json 생성
npx webgrid gateway --port 8787   # --host, --db, --policy 지정 가능
```

```ts
import { startWebGrid } from "webgrid";
const grid = await startWebGrid({ gatewayUrl: "wss://gateway.example.com" });
```

공유 폴더를 바꾸려면 `webgrid build public --dir images`로 만들고 `startWebGrid`에 `shareDir: "/images/"`를 넘긴다. 하위 폴더도 매니페스트에 들어간다. 배포 사이트는 Service Worker 때문에 HTTPS여야 하고, Gateway는 `wss://`로 연다.

## 설계 및 연구 문서

- [AI 피어 스케줄러](docs/scheduler.md) — 후보 평가, 할당 예시, 동시 요청과 슬롯 반환
- [브라우저와 Gateway](docs/architecture.md) — 구성 요소, WebRTC 연결, 캐시·검증·동의
- [12주 MVP 계획](docs/roadmap.md) — 주차별 작업과 단계별 완료 기준
- [실험 및 학습 데이터](docs/experiment.md) — 비교 정책, 데이터 누출 방지, AI 채택 기준
- [오프라인 피어 결과 모델](docs/models.md) — 입력, 모델별 설정과 학습 내용, 최근 비교 결과
- [경제성 분석](docs/economics.md) — CDN·TURN·추론 비용과 손익분기점
- [선행 연구](docs/literature.md) — 관련 논문 원문, 수치 검증, 기존 연구와의 차이
