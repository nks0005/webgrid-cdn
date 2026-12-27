# 선행 연구: 무엇을 다시 증명할 필요가 없는가

[프로젝트 개요](../README.md) · [AI 피어 스케줄러](scheduler.md) · [실험 프로토콜](experiment.md)

2026-12-27 기준의 표적 문헌 조사다. 주 대상은 2020~2026년이며, 직접 겹치는 초기 웹 연구도 포함했다. `browser peer-assisted static web content`, `WebRTC service worker CDN`, `ML neighbor selection`, `cost-aware P2P-CDN`, `adaptive multi-CDN steering` 및 제목·인용 문헌을 검색했다. DOI는 출판사·Crossref·기관 서지와 대조하고, 수치는 공개 본문에서 확인 가능한 범위만 인용했다.

아래 **재계산**은 논문의 표에 공개된 값으로 산술을 확인했다는 뜻이다. 원시 로그를 입수해 실험을 재현한 것은 아니다. 검색 결과가 적다는 사실은 관련 연구가 없다는 증거가 아니다.

## 피어 선택과 브라우저 전송을 다룬 주요 논문

### 1. Ma 외, IFIP TMA 2021

[When Locality is not enough: Boosting Peer Selection of Hybrid CDN-P2P Live Streaming Systems using Machine Learning](https://dl.ifip.org/db/conf/tma/tma2021/tma2021-paper14.pdf) · [학회 색인](https://dl.ifip.org/db/conf/tma/tma2021/index.html) · [HAL-03441537](https://inria.hal.science/hal-03441537)

- **원문 확인, DOI 미확인.** 학회 색인에는 짧은 제목, PDF에는 `using Machine Learning`이 붙는다. 제목으로 조회한 OpenAlex 레코드의 DOI는 비어 있었고 Crossref에서도 일치하는 DOI를 찾지 못했다. DOI가 없다고 단정하지 않는다.
- 9개월의 운영 로그에서 1,800만 이상 피어와 20억 이상 영상 청크를 관찰했다. 학습·평가에는 필터가 적용됐다. 이미 관찰한 교환 상대 중 예상 처리량 상위 집합을 평가한 **오프라인** 비교다. 신규 연결을 매번 수립한 실서비스 A/B 결과가 아니다.
- Table II의 `con-nn-7` 평균 처리량 3,782.60 kbit/s를 비교군으로 나누고 1을 빼면 무작위 3,081.97 대비 **+22.73%**, 지역 3,540.32 대비 **+6.84%**, ISP 3,305.31 대비 **+14.44%**다. 마지막은 본문 요약 +14.5%와 소폭 다르다. 지연 감소 18.6%는 `con-nn-5`, 청크 손실 감소 29.9%는 `con-nn-7`이다. 한 모델의 일괄 성과로 합치지 않는다.

### 2. Ma 외, Computer Networks 274, 111783 (2026)

[Neighbor selection strategies in the wild for CDN/V2V WebRTC live streaming: Can we learn what a good neighbor is?](https://doi.org/10.1016/j.comnet.2025.111783) · [공개 원문](https://zenodo.org/records/19678133) · [IEEE LCN 2022 관련 학회판](https://doi.org/10.1109/LCN53696.2022.9843647)

- **DOI·원문 확인.** DOI의 `2025`와 2026년 권호는 모순이 아니다. §2.4는 실서비스에서 사용자를 정책별로 무작위 배정하고 같은 그룹 안에서만 매칭한다. 학회판과 저널판을 독립적인 두 번의 재현으로 세지 않는다.
- Table 2의 `Geo` 대 `NN14-fs4` 행은 총 125,892세션이다. 공개 PDF 수치로 계산하면 처리량 2,993.50 → 3,508.40 kbit/s **+17.20%**, 지연 489.94 → 361.93 ms **−26.13%**, 재버퍼링 2.13 → 1.30 **−38.97%**다. 청크 손실률은 표의 비율 0.63 기준 **상대 37% 감소**다. 반올림된 0.25와 0.16만으로는 같은 정밀도를 복원할 수 없다.
- 초록의 화질 전환 약 20% 감소는 `fs3` 행의 비율 0.80이다. `fs4`는 0.83이다. 특히 **`fs4`의 V2V Ratio 비율은 1.01**이다. 처리량 개선 17%를 CDN 전송량이나 청구액 17% 절감으로 읽으면 안 된다.

### 3. Hu·Wang·Sun, IEEE GLOBECOM 2016

[제안서 제목의 arXiv 원문](https://arxiv.org/pdf/1607.01159) · [발표판 DOI 10.1109/GLOCOM.2016.7842347](https://doi.org/10.1109/GLOCOM.2016.7842347)

- **프리프린트 본문과 발표판 서지·초록 확인.** 발표판 제목은 *Towards Network-Failure-Tolerant Web Content Delivery: A Path-Aware Peer-Assisted Approach*다. 두 판의 문장·실험이 모두 같다고 가정하지 않는다.
- Tencent QZone 이용 기록 기반 **시뮬레이션**이다. §IV-B, Fig. 6(b)의 60%는 특정 지역에서 CDN 연결이 전부 실패하도록 설정했을 때의 최종 다운로드 성공률이다. 비용 절감률도, 60%p 개선도 아니다. 짧은 체류 시간과 경로 다양성을 고려한 피어 선정은 이미 선례가 있다.

### 4. Belda 외, Computer Networks 290, 112785 (2026)

[Performance evaluation of peer-assisted MPEG-DASH streaming in multi-user mobile scenarios](https://doi.org/10.1016/j.comnet.2026.112785) · [UPV 연구진 서지](https://www.comm.upv.es/publications/belda-2026-performance/) · [출판사 권호](https://www.sciencedirect.com/journal/computer-networks/vol/290/suppl/C)

- **DOI·본문 확인.** SwarmLayer는 SW 요청 가로채기, WebRTC, 피어 등록·발견, 원 서버 대체를 결합했다. 이동망 대역폭 추적을 재생한 공유 네트워크에서 자동 브라우저 **15개**로 평가했다. 실험 장비 최대치 50과 다르다.
- Table 3 및 본문에서 같은 영상의 MPD를 요청하는 사용자 쌍의 비율(COR)이 0.14일 때 `310.7 / (310.7 + 230.8) = 57.38%`, 0.35일 때 `428.8 / (428.8 + 114.8) = 78.88%`다. COR 1.0일 때 보고값은 91.7%다.
- 이 논문의 offloading은 수신한 P2P 바이트를 전체 수신 바이트로 나눈 값이다. **별도 CDN-only 대조군의 청구 바이트 차이가 아니다.** 이미 구성된 영상 피어망과 로컬 네트워크를 가정한 결과를 서로 다른 가정망의 단발 웹 요청으로 일반화할 수 없다.

## 일반 웹과 가장 가까운 사례

- **Zhang 외, [Maygh: Building a CDN from client web browsers](https://doi.org/10.1145/2465351.2465379), EuroSys 2013.** [본문](https://www.ccs.neu.edu/home/liang/paper/Maygh-EuroSys-13/Maygh-EuroSys.pdf) §5.4.3, Fig. 6–8. Etsy 로그 기반 시뮬레이션에서 운영자 95백분위 대역폭 약 75% 감소를 보고했고 최소 이미지 크기도 바꿔 보았다. Etsy 실제 청구서 결과가 아니다. **정적 이미지와 크기 임계치 자체는 신규성이 없다.**
- **Loveless, [Cache Me If You Can](https://doi.org/10.1145/3134434.3136953), ACM Queue 2017.** 본문에서 Edgemesh의 웹 요청 가로채기, 피어 전달, 로컬 저장을 설명한다. 실무 기술 글로 분류하고 통제 실험과 구분한다.
- **Dmietriev, [브라우저 P2P 기반 정적 콘텐츠 대역폭 절감](https://reposit.haw-hamburg.de/handle/20.500.12738/14529), HAW Hamburg 2022.** 학사논문 서지·초록 확인. 예제 애플리케이션 구현과 측정이 명시돼 있다. 수치는 인용하지 않는다.
- **Roederer, [Peerunterstützte Verteilung von Webseiteninhalten](https://reposit.haw-hamburg.de/handle/20.500.12738/17076), HAW Hamburg 2023.** [석사논문 원문](https://reposit.haw-hamburg.de/bitstream/20.500.12738/17076/1/MA_Peerunterst%C3%BCtzte%20Verteilung%20von%20Webseiteninhalten.pdf) 3–5장. SW·WebRTC·코디네이터·해시 기반 웹 콘텐츠 전달을 구현했다. 로컬 시험에서 서버 트래픽은 줄었으나 응답 시간은 더 길었다. 페이지 이동 시 연결 단절도 지적했다. 구현 면에서 직접 비교할 선례다.
- **Tiago 외, [Adaptive Edge Content Delivery Networks for Web-Scale File Systems](https://doi.org/10.1109/LCN53696.2022.9843830), IEEE LCN 2022.** [arXiv 본문](https://arxiv.org/pdf/2207.06341)의 Startrail은 IPFS 환경에서 불변 객체를 수요에 따라 복제한다. HTTP CDN과 직접 피어를 요청별로 선택하는 문제와는 다르다.

## 학습·비용 기반 경로 선택의 선례

- [Sarkar 외, PAM 2021, Springer](https://doi.org/10.1007/978-3-030-72582-2_8) — 출판사 초록 확인. 과거 업로드 성능이 나쁜 클라이언트의 전송을 제한한다. RTT만 비교군으로 두면 규칙의 성능을 과소평가한다.
- [Viola 외, IEEE Transactions on Broadcasting, 2020 온라인/2021 권호](https://doi.org/10.1109/TBC.2020.3031724) — 본문 확인. 영상 세션에서 LSTM 예측과 사업 제약을 사용해 CDN을 전환한다.
- [Farahani 외, RICHTER, IEEE GLOBECOM 2022](https://doi.org/10.1109/GLOBECOM48099.2022.10001091) 및 [ALIVE, IEEE TNSM 2024](https://doi.org/10.1109/TNSM.2023.3335190) — 서지·초록 범위. 각각 온라인 학습과 지연·비용 최적화로 피어·엣지·CDN 자원을 선택한다. 추가 절감 수치는 원문 실험 조건을 대조하기 전까지 보류한다.
- [Sidhu 외, CADENCE, ACM MMSys 2026](https://doi.org/10.1145/3793853.3795756) — 본문 확인. 다중 에이전트 학습으로 영상 품질과 다중 CDN 비용을 함께 최적화한다. 비용과 성능을 함께 본다는 주장만으로는 부족하다.

## WebGrid에서 검증할 차이

확인한 자료에만 한정해도 비영상 웹 전달의 직접 선례와 구현 사례가 여러 건 있다. 반면 **동일한 브라우저 캐시 조건에서 비영상 객체별 신규/재사용 연결, 실패 대기, 피어 업로드 한도, 실제 청구 단가, 추론 오버헤드를 모두 반영하고, 강한 규칙과 ML을 분리 비교**한 결과는 이번 표본에서 확인하지 못했다. 해당 조합의 실증이 연구 후보이며 기술들을 한데 묶은 것만으로 독창적이지는 않다.

특히 동시에 요청이 몰릴 때 한 피어에게 이미 배정했지만 아직 전송을 시작하지 않은 요청도 부하다. WebGrid는 동일한 슬롯 제한 아래에서 **송신자 순위 예측의 효과**, **실시간 예약 정보를 반영한 효과**, **CDN으로 전환한 효과**를 분리해 측정한다. 슬롯 예약 방식 자체의 신규성을 주장하지 않는다.

투고 전에는 위 연구의 전후방 인용을 추가 추적하고, IEEE Xplore·ACM DL·SpringerLink·ScienceDirect·arXiv별 검색식, 검색일, 제외 사유, 판본 중복을 공개한다. 초록만 확인한 문헌은 원문 확보 후 재분류한다. 동일한 비교가 이미 있으면 최초성 주장 대신 최신 브라우저 재현·외적 타당성 검증으로 전환한다.
