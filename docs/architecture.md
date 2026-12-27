# 브라우저와 Gateway

[프로젝트 개요](../README.md) · [AI 피어 스케줄러](scheduler.md) · [12주 MVP 계획](roadmap.md)

Gateway는 파일 보유자를 찾고 전송 상대를 할당한다. **파일 본문은 Gateway를 거치지 않는다.** WebRTC 직접 연결을 쓸 수 없으면 기본적으로 기존 HTTPS CDN에서 받는다.

## 표준으로 확인한 제약

- [WebRTC 사양](https://www.w3.org/TR/webrtc/#rtcpeerconnection-interface)에서 `RTCPeerConnection`은 `Window`에 노출된다. `RTCDataChannel`의 Dedicated Worker 지원과 Service Worker에서 연결을 생성하는 것은 다른 문제다.
- [Service Workers 사양](https://www.w3.org/TR/service-workers/#service-worker-lifetime)에 따르면 수명은 이벤트 처리에 묶인다. 유휴 시 종료될 수 있다. [첫 등록](https://web.dev/articles/service-worker-lifecycle)만으로 앞서 시작한 요청을 소급 처리하지 못한다. [페이지 동결·폐기](https://developer.chrome.com/docs/web-platform/page-lifecycle-api) 시 타이머와 종료 알림도 신뢰할 수 없다.
- [Cache API](https://developer.mozilla.org/en-US/docs/Web/API/Cache)는 HTTP 캐시와 별개이고 HTTP 만료 정책을 자동 집행하지 않는다. 저장소 축출과 용량 초과도 고려해야 한다. [Web Crypto digest](https://developer.mozilla.org/en-US/docs/Web/API/SubtleCrypto/digest)는 스트리밍 입력을 받지 않는다.
- [ICE](https://www.rfc-editor.org/rfc/rfc8445.html)는 연결 가능한 후보 쌍을 탐색한다. 직접 연결을 보장하지 않는다. [TURN](https://www.rfc-editor.org/rfc/rfc8656.html)은 실제 데이터가 중계 서버를 거친다. [WebRTC IP 처리 지침](https://www.rfc-editor.org/rfc/rfc8828.html)상 직접 통신에는 상대에게 네트워크 주소가 노출될 위험이 있다.

## MVP 구성 요소

**React + Vite:** 데모 앱의 빌드 단계에서 공개 파일 목록과 해시를 만든다. HTML·SDK·매니페스트 등 시작에 필요한 파일은 사이트가 직접 공급한다. 범용 Vite 플러그인 배포는 데모 검증 이후의 과제다.

**Browser SDK:** 프레임워크 독립 TypeScript 모듈이다. 페이지가 WebSocket, `RTCPeerConnection`, DataChannel, 업로드 한도를 관리한다. Service Worker(SW)는 요청 선별·로컬 조회·기한 관리·검증·응답을 담당한다. Cache Storage에 본문을 두고, IndexedDB는 버전·최근 사용·예산 등 필요한 메타데이터만 보관한다. 기존 SW가 있다면 그 라우터에 통합하고 같은 scope에 두 번째 워커를 덮어쓰지 않는다.

**Gateway:** SDK와 이벤트 형식을 공유하기 위해 MVP는 Node.js + TypeScript + WebSocket 단일 프로세스로 설계한다.

- 피어 관리자는 세션의 참여 상태와 heartbeat를 관리한다. 콘텐츠 레지스트리는 메모리에 `site + build + digest → active sessions`와 세션별 역색인을 유지한다.
- 스케줄러는 후보별 성능 예측을 받아 현재 부하와 대조하고 업로드 슬롯을 예약한다. 시그널링 관리자는 배정된 두 세션 사이의 연결 협상만 중개한다.
- 전송 결과와 후보별 결정 시점 정보는 학습·평가용으로 PostgreSQL에 비동기 적재한다. 실시간 슬롯 상태는 이 로그의 적재 완료를 기다리지 않는다.

**예측 서비스:** Python에서 CPU로 학습한 모델에 한 요청의 후보별 특성을 묶어 전달한다. 서비스는 각 후보의 기한 내 성공 확률과 예상 시간을 반환한다. 최종 배정과 예약 해제 권한은 Gateway에만 있다.

## 현재 MVP 구현

지금 동작하는 코드는 위 설계의 첫 구현이다. Gateway는 Node.js 단일 프로세스이고, 결정 기록은 SQLite `.webgrid/requests.sqlite`에 남긴다. 할당 정책은 규칙 또는 무작위이며, 예측 서비스는 아직 Gateway에 연결되어 있지 않다. 오프라인 비교는 `scripts/train-peer.py`가 맡는다. 송신은 `bufferedAmount`가 1,000,000바이트를 넘으면 기다리고, Chrome이 값을 고정한 채 멈추면 50ms 뒤 다음 조각을 보낸다. `bufferedAmount`가 0이어도 SCTP가 아직 상대에게 넘기지 못한 바이트가 남을 수 있어, 송신자는 수신자가 검증 후 채널을 닫을 때까지(최대 12초) 기다린 뒤 연결을 닫는다. 기다리지 않고 닫던 때는 2.6MB 사진이 1.7~1.9MB만 도착하고 `channel-error`로 끊겼다. 오래 살아 있는 SW가 이전 빌드의 매니페스트를 쓰지 않도록, 페이지는 참여할 때 SW에 매니페스트를 다시 읽게 한다.

공유 경로는 `startWebGrid`의 `shareDir`(기본 `/share/`)로 정하고, SW는 등록 주소의 `?share=` 값으로 같은 경로를 받는다. `webgrid` 패키지의 `webgrid build`가 SW 복사와 매니페스트 생성을, `webgrid gateway`가 Gateway 실행을 맡는다.

SDK의 `iceServers` 기본값은 Google 공개 STUN `stun:stun.l.google.com:19302`이고, 데모는 `?stun=` 쿼리로 다른 STUN 서버를 지정할 수 있다. Chrome은 host 후보를 mDNS 이름으로 가리고, 카메라 권한이 없는 페이지에서는 기본 경로 인터페이스만 쓴다. 그래서 STUN 없이는 서로 다른 NAT 뒤의 브라우저끼리 연결 가능한 후보가 생기지 않는다. 2026-12-27 VM(NAT 뒤)과 Windows(공인 IP) Chrome 사이 1MiB 전송은 STUN 없이 양방향 `receive-timeout`이었고, `stun:stun.l.google.com:19302`를 주자 양방향 `srflx` 경로로 성공했다. STUN 서버는 접속한 브라우저의 공인 주소를 본다.

## 요청 한 건의 처리 순서

1. **배포:** 빌드 시 `build, canonical URL, decoded bytes, SHA-256, MIME, expiry` 매니페스트를 만든다. 앱의 신뢰된 동일 출처 HTTPS 경로로 공급한다. 매니페스트·SW·SDK 자체는 P2P 대상에서 제외한다. 피어가 보내는 해시나 응답 헤더를 신뢰하지 않는다.
2. **참여:** 동의 전에는 피어 등록·시그널링·업로드를 하지 않는다. 활성 페이지가 등록 후 SW에 준비 상태를 알린다. 첫 방문의 이미 진행 중인 요청은 일반 CDN 경로다. 최초 방문·미제어·미동의 요청도 전체 성과 분모에 남긴다.
3. **선별:** HTTPS 동일 출처의 별도 공개 경로에 있는 고정 표현 `GET`만 허용한다. 데모에서는 SDK가 `credentials: omit`으로 요청하고 서버도 쿠키·인증과 무관한 동일 본문을 보장한다. 서명 URL, 임의 쿼리, 세션별 변형, `Authorization`, `Range`, 강제 새로고침, 비공개 또는 `no-store` 자원은 그대로 통과시킨다. 기존 페이지의 모든 `<img>` 요청을 투명하게 지원한다고 가정하지 않는다.
4. **로컬 우선:** SW는 `fetch` 이벤트 안에서 즉시 `respondWith()`에 처리 Promise를 넘긴다. 유효한 Cache Storage 항목을 우선 확인한다. 지원 환경에서는 동일 출처 불변 파일에 한해 [HTTP 캐시 전용 조회](https://developer.mozilla.org/en-US/docs/Web/API/Request/cache)를 시험한다. `only-if-cached`는 오래된 항목도 반환할 수 있어 현재 매니페스트로 재검증한다. 504·예외·미지원은 구분하고 미지원 환경에서는 실험군 간 동일 정책을 고정한다.
5. **후보 요청:** 로컬 미스이고 예산이 남았을 때만 `event.clientId`로 요청 페이지를 찾고 `MessageChannel`로 요청 ID·객체 ID·남은 시간을 보낸다. 페이지가 없거나 응답하지 않으면 CDN으로 간다. SW 전역 변수나 다른 탭이 계속 살아 있다는 전제는 두지 않는다.
6. **선택:** Gateway는 [할당 정책](scheduler.md)에 따라 송신자를 정하고 예약 ID와 유효 시간을 양쪽에 알리거나, 수신자에게 CDN을 안내한다. 새 피어 연결은 Offer/Answer/ICE를 WebSocket으로 중개한다. 기본군은 직접 연결만 시도하고 TURN은 별도 비용 실험군에서만 허용한다.
7. **직접 전송:** 요청별로 크기·순번이 있는 조각을 전송한다. 협상된 최대 메시지 크기 이하로 제한하고 `bufferedAmount`로 송신을 조절한다. 선언 길이·총량·동시 수신 수를 제한한다. MVP는 객체 최대 8 MiB, 조각 16 KiB, 탭당 동시 수신 1건을 출발값으로 둔다. 메모리 측정 후 조정한다.
8. **검증:** 페이지가 재조립한 `ArrayBuffer`를 SW에 이전한다. SW는 길이와 SHA-256이 일치한 전체 본문만 반환·저장·광고한다. HTTP 압축은 해제된 바이트를 기준으로 하며 응답은 신뢰된 MIME 등 허용 헤더만 재구성한다. 압축 전송의 `Content-Encoding`·`Content-Length`를 복사하지 않는다. 검증 전 조각을 렌더러에 내보내지 않는다.
9. **실패:** 기한은 조회·추론·연결·전송·검증을 모두 포함한다. 실패 시 상대에게 취소를 알리고 늦은 결과를 무시한다. 원래 요청을 SW 내부 `fetch`로 최대 한 번 처리한다. CDN에서 새로 공유할 파일도 200·동일 출처·공개 정책·본문 검증을 통과해야 한다. 알려진 해시와 CDN 본문까지 다르면 캐시·광고하지 않고 오류를 반환하며 무한 재시도하지 않는다. 매니페스트 자체가 없거나 만료되면 공유 기능을 끄고 사이트의 일반 HTTP 경로로 복귀한다.

## 이탈·확장·신뢰 경계

- 세션은 짧은 임대 기간과 heartbeat로 유지한다. 파일럿 시작값은 5초 간격·15초 만료다. 탭이 숨겨지면 신규 업로드를 중단하고 철회를 시도한다. 복귀 시 캐시를 재확인하고 새로 광고한다. 알림이 유실돼도 TTL로 정리한다. 저장 실패·축출 시 해당 객체 보유를 철회한다.
- 버전별 캐시를 분리한다. 갱신 후 구버전 탭과 새 탭이 서로 다른 바이트를 교환하지 않도록 버전이 맞지 않으면 일반 CDN을 쓴다. 같은 사용자 프로필의 탭은 저장소를 공유할 수 있어 실험에서는 별도 프로필을 사용한다.
- 서버가 허용한 사이트·세션·객체만 광고하고 매칭한다. 업로드는 등록된 객체 ID만 허용하며 상대가 지정한 임의 URL을 대신 가져오지 않는다. 시그널링은 매칭된 세션에만 전달한다. 잘못된 본문은 폐기하고 해당 세션을 실험 중 격리한다.
- 동의 화면에서 주소 노출 가능성, 업로드량, 중단 방법을 알린다. 기본 비참여, 송신 속도·세션 총량·동시 연결 상한, 즉시 철회가 전제다. 모바일·종량제는 명시적 허용 없이는 제외한다. 네트워크 상태를 판별하지 못해도 무제한 허용하지 않는다. IP 노출을 허용할 수 없는 서비스는 직접 연결 자체를 제외한다.
- Gateway는 후보를 전수 브로드캐스트하지 않는다. 세션 수 `N`, heartbeat 간격 `h`일 때 기본 heartbeat 수요는 초당 `N/h`건이고 보유 색인의 크기는 총 보유 관계 수에 비례한다. 인기 객체 쏠림, CPU·RSS·이벤트 루프 지연, 조회 p95, 재접속 폭증을 먼저 측정한다. 한계가 확인된 뒤에만 Redis 임대·역색인 정리, 사이트/객체별 분할과 다중 Gateway 전달을 설계한다.

## 구현 완료 기준

- 새 프로필 두 개에서 첫 프로필의 검증된 파일을 두 번째가 받는다. CDN 접근 로그, 선택된 ICE 후보 쌍, 본문 해시를 함께 대조한다. 로컬 적중이나 TURN을 직접 전송으로 세지 않는다.
- 같은 파일을 보유한 피어가 여러 명일 때 선택된 송신자와 실제 전송자가 일치해야 한다. 동시 요청 수가 송신자의 한도를 넘어도 예약과 진행 중인 전송의 합은 상한을 넘지 않아야 한다.
- 중간 탭 종료, SW 재시작, TTL 만료 직전 요청, 누락 조각, 저장 용량 부족, 잘못된 길이·해시, 추론 중단, 배포 전환을 재현한다. 잘못된 응답·중복 완료·무기한 대기가 한 건이라도 있으면 확장 실험을 중단한다.
- 철회 후 새로운 송수신이 없고 기존 송신도 중단되는지 확인한다. 사설 경로와 실행 파일은 Gateway 조회 로그에도 나타나면 안 된다.
