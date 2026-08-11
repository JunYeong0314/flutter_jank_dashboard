# Flutter JANK 분석 로컬 대시보드 설계

## 1. 목적

이 문서는 현재 Flutter DevTools Performance 화면을 사람이 직접 탐색하는 불편을 줄이고, 실행 중인 Flutter 앱의 JANK를 실시간으로 수집·분류·시각화하는 로컬 웹 대시보드의 구현 설계도다.

구현자는 이 문서만 보고 다음을 구현할 수 있어야 한다.

- profile 앱의 VM Service에 연결한다.
- Timeline 이벤트를 실시간 수집한다.
- JANK 프레임만 우선적으로 보여준다.
- UI/Raster 원인을 분리한다.
- Build/Layout/Paint 이벤트를 단순한 트리로 보여준다.
- 오래 걸린 이벤트와 원인 후보를 자동 정렬한다.
- 원시 세션을 JSON으로 저장하고 다시 연다.
- 코드 자동 수정은 하지 않고, 개발자가 수정할 위치와 근거를 제공한다.

## 2. 현재 환경

- 프로젝트: DigitalPage Flutter mobile
- Flutter: 3.41.4
- 주요 기기: Android 실기기 SM G977N
- flavor: dev, prod
- 성능 측정 모드: profile
- 실행 예시:

~~~bash
flutter run --profile --flavor dev -d R3CM30155ED
~~~

현재 DevTools에서 관찰된 대표 현상:

- Build가 50ms 이상 발생하는 UI JANK
- Intrinsic layout pass 반복
- MainBottomNavScreen 아래 IndexedStack의 여러 화면 동시 Build
- UI/Raster/system 이벤트가 한 Timeline에 섞여 원인 확인이 어려움

## 3. 목표와 제외 범위

### 필수 목표

1. integration test 없이 실행 중인 앱을 실시간 관찰한다.
2. DevTools 전체를 복제하지 않고 JANK 분석 정보만 보여준다.
3. 최근 N개 프레임을 실시간 표시한다.
4. JANK를 UI, Raster, UI+Raster로 분류한다.
5. 선택 프레임의 이벤트 트리를 표시한다.
6. 가장 오래 걸린 이벤트와 원인 후보를 계산한다.
7. profile 앱에 앱 코드 수정 없이 연결한다.
8. 세션을 JSON으로 export/import한다.

### 후순위 목표

- DevTools service extension을 대시보드에서 켜고 끄기
- Timeline snapshot import
- 세션 간 before/after 비교
- 기기·화면별 통계
- release 앱의 저비용 FrameTiming telemetry

### 제외 범위

- 소스 코드 자동 수정
- 모든 DevTools 기능 재구현
- 앱 화면에 성능 UI 노출
- 외부 서버 없이 다른 사용자의 기기 원격 관찰
- 개인정보, 문서 본문, 토큰 저장

## 4. 아키텍처

~~~mermaid
flowchart LR
    A[Flutter profile app] -->|VM Service| B[Local collector]
    B --> C[Timeline normalizer]
    C --> D[Frame correlator]
    D --> E[JANK analyzer]
    E --> F[WebSocket broadcaster]
    F --> G[Local web dashboard]
    D --> H[JSON session store]
    H --> G
~~~

### 구성 요소

| 구성 요소 | 책임 |
|---|---|
| vm_service_client | VM Service 연결, Timeline stream 구독, service extension 호출 |
| timeline_ingestor | 이벤트 수신, 중복 제거, 수신 순서 보정 |
| timeline_normalizer | Flutter/VM 이벤트를 공통 모델로 변환 |
| frame_correlator | Frame과 Build/Layout/Paint/Raster 이벤트 연결 |
| jank_analyzer | 예산 초과 판정, 원인 후보, 분석 힌트 생성 |
| session_store | 최근 이벤트 ring buffer, JSON export/import |
| local_server | 정적 웹 제공, WebSocket, VM Service proxy |
| web_dashboard | 그래프, JANK 목록, 상세 트리, 필터 |

## 5. 디렉터리 구조

메인 앱 runtime dependency를 불필요하게 늘리지 않기 위해 별도 Dart tool package로 둔다.

~~~text
tool/jank_dashboard/
  pubspec.yaml
  bin/server.dart
  lib/
    vm_service_client.dart
    timeline_ingestor.dart
    timeline_normalizer.dart
    frame_correlator.dart
    jank_analyzer.dart
    session_store.dart
    dashboard_server.dart
    models/
      frame_record.dart
      timeline_event.dart
      diagnosis.dart
  test/
    timeline_normalizer_test.dart
    frame_correlator_test.dart
    jank_analyzer_test.dart
    fixtures/
      ui_jank_timeline.json
      raster_jank_timeline.json
  web/
    index.html
    src/
      app.js
      api.js
      state.js
      charts.js
      timeline_view.js
      styles.css
  README.md
~~~

MVP에서는 앱의 lib/를 수정하지 않는다. 앱 코드에 Timeline marker를 추가하는 것은 후속 선택 기능이다.

## 6. 실행 방식

### 앱 실행

~~~bash
flutter run --profile --flavor dev -d R3CM30155ED
~~~

VM Service URL은 flutter run 출력에서 받는다. 서버는 URL 직접 전달을 우선 지원한다.

~~~bash
dart run --directory tool/jank_dashboard bin/server.dart \
  --vm-service-uri 'http://127.0.0.1:<port>/<auth-token>/' \
  --port 8787
~~~

대시보드:

~~~text
http://127.0.0.1:8787
~~~

향후에는 flutter run 출력 자동 감지를 추가할 수 있다.

### 연결 상태

웹 화면에 다음 상태를 표시한다.

- Disconnected
- Connecting
- Connected
- Timeline listening
- Tracing enabled
- Tracing disabled
- App terminated

VM Service가 끊기면 마지막 세션은 보존하고 재연결 버튼을 제공한다.

## 7. VM Service 수집

### 기본 수집

MVP는 Dart의 vm_service 패키지를 사용해 VM Service Timeline stream을 구독한다.

- Timeline stream 연결
- 대상 isolate 확인
- Timeline 이벤트 수신
- timestamp, duration, name, category, args, isolateId 보존
- 분석용 공통 모델로 변환
- 알 수 없는 이벤트도 raw event로 보존

브라우저가 VM Service에 직접 접근하지 않고 Dart local server가 client 역할을 한다.

### Tracing 제어

대시보드의 진단 모드 버튼은 다음을 수행한다.

1. 현재 tracing 상태를 저장한다.
2. 지원되는 Flutter tracing service extension을 조회한다.
3. Trace widget builds, Trace layouts, Trace paints를 선택적으로 활성화한다.
4. 새 이벤트부터 수집한다.
5. 종료 시 원래 상태로 복원한다.

service extension 이름은 Flutter 버전에 따라 달라질 수 있으므로 무조건 고정하지 않는다. 지원되지 않는 extension은 disabled 상태로 표시한다.

현재 Flutter 3.41.4 profile 환경에서 Count widget builds가 비활성화될 수 있다. 따라서 profile에서는 Timeline widget build 이벤트를 우선 사용하고, rebuild count는 지원될 때만 표시한다.

### 오버헤드 규칙

- 일반 모드: frame과 JANK 중심의 최소 수집
- 진단 모드: widget/layout/paint tracing
- 진단 모드 시작 시 tracing 오버헤드 경고
- tracing 중 수치는 최종 배포 성능 판정에 사용하지 않음

## 8. 데이터 모델

### FrameRecord

~~~json
{
  "frameNumber": 1907,
  "startUs": 28890000,
  "endUs": 28928500,
  "buildUs": 38500,
  "layoutUs": 15500,
  "paintUs": 0,
  "rasterUs": 10400,
  "totalUs": 43100,
  "budgetUs": 16670,
  "classification": "ui",
  "isJank": true,
  "route": null,
  "events": []
}
~~~

parser 규칙:

- 없는 필드는 null 또는 0으로 안전 처리한다.
- 알 수 없는 이벤트도 원본으로 보존한다.
- 이름만으로 phase를 확정하지 않고 timestamp 범위로 연결한다.
- 내부 시간 단위는 microseconds로 통일한다.
- Flutter/DevTools 버전별 schema 차이를 허용한다.

### TimelineEvent

~~~json
{
  "id": "event-123",
  "parentId": "event-100",
  "name": "MainBottomNavScreen",
  "category": "Dart",
  "thread": "2.ui",
  "startUs": 28890500,
  "durationUs": 12000,
  "selfDurationUs": 2300,
  "phase": "build",
  "args": {},
  "isWidgetEvent": true
}
~~~

parent event의 duration은 child를 포함할 수 있으므로 inclusive duration과 self duration을 모두 표시한다.

### Diagnosis

~~~json
{
  "type": "ui_build",
  "severity": "high",
  "confidence": "medium",
  "title": "UI Build 시간이 프레임 예산을 초과했습니다.",
  "evidence": [
    "Build 38.5ms",
    "MainBottomNavScreen 하위에 다수의 화면 Build 이벤트 존재",
    "IndexedStack 하위 화면 동시 Build 감지"
  ],
  "candidates": [
    {
      "eventName": "MainBottomNavScreen",
      "durationUs": 38500,
      "fileHint": "lib/ui/main_bottom_nav/main_bottom_nav_screen.dart"
    }
  ],
  "suggestions": [
    "스크롤 중 MainBottomNavScreen 전체가 다시 Build되는지 확인하세요.",
    "IndexedStack 하위 화면의 불필요한 상태 구독을 확인하세요."
  ]
}
~~~

## 9. 프레임 판정

### 프레임 예산

기본값은 60Hz 기준 16.67ms로 두고 웹에서 변경할 수 있게 한다.

- 60Hz: 16.67ms
- 90Hz: 11.11ms
- 120Hz: 8.33ms

### 분류 규칙

~~~text
uiJank     = build/layout/paint 또는 UI frame time > budget
rasterJank = raster time > budget
both       = uiJank && rasterJank
shaderJank = shader compilation 이벤트가 frame에 포함됨
~~~

UI와 Raster 시간을 단순 합산하지 않는다. 각각의 phase와 totalSpan을 함께 표시한다.

### 원인 후보 점수

~~~text
score = selfDurationMs * 0.6
      + childDurationMs * 0.2
      + repeatedCount * 0.2
~~~

부모 이벤트가 자식 시간을 포함하므로 self duration을 우선한다. 부모 아래 자식 이벤트가 많이 반복되면 rebuild cascade 후보로 별도 표시한다.

## 10. 자동 분석 힌트

### UI Build

조건:

- Build phase가 budget 초과
- UI/Dart thread 이벤트가 가장 긴 phase

힌트:

- 상위 위젯 rebuild 범위 확인
- setState 또는 상태 구독 범위 확인
- build 내부 정렬·파싱·DB 조회 확인
- 같은 widget build 이벤트 반복 확인

### IndexedStack rebuild cascade

조건:

- 한 frame 아래 IndexedStack 존재
- 선택되지 않은 화면 이름이 같은 frame에서 함께 Build됨

힌트:

~~~text
현재 프레임에서 여러 탭 화면이 함께 Build되었습니다.
단순 스크롤 중 발생했다면 MainBottomNavScreen의 상태 변경 범위를 확인하세요.
~~~

### Intrinsic layout

조건:

- 이벤트 이름/args에 Intrinsic, computeMinIntrinsic, computeMaxIntrinsic 포함
- 또는 intrinsic pass count가 존재

힌트:

~~~text
Intrinsic 레이아웃 패스가 반복되었습니다.
IntrinsicHeight/IntrinsicWidth를 명시적 제약조건으로 대체할 수 있는지 확인하세요.
~~~

### Raster

조건:

- Raster phase가 budget 초과
- GPURasterizer, saveLayer, Opacity, Clip, PhysicalShape, Shader 이벤트 존재

힌트:

- 큰 이미지와 이미지 디코딩 확인
- opacity, clip, shadow, blur 사용 범위 확인
- shader compilation이 첫 실행에만 발생하는지 확인

### GC 또는 platform channel

조건:

- JANK 직전에 GC 또는 긴 platform channel 이벤트 존재

힌트:

- 대량 객체 생성 확인
- frame 중 동기 데이터 변환 확인
- platform channel 응답과 frame build가 같은 시점인지 확인

## 11. 웹 대시보드 화면

### 상단 상태 바

표시:

- 연결 상태
- 앱/기기명
- Flutter version
- flavor
- profile/debug 모드
- frame budget
- tracing 상태
- 진단 시작/종료
- 일시정지
- Clear
- Export

### 실시간 프레임 그래프

- 최근 300~1000 frame ring buffer
- UI와 Raster bar 분리
- JANK frame 빨간색
- shader frame 별도 표시
- frame 클릭 시 상세 패널
- 평균보다 max, P95, P99 우선 표시

### JANK 목록

기본 정렬은 느린 순서다.

| Frame | 시각 | UI | Raster | 분류 | 주요 후보 |
|---:|---:|---:|---:|---|---|
| 1907 | 28.89s | 38.5ms | 10.4ms | UI | MainBottomNavScreen |

필터:

- UI JANK
- Raster JANK
- UI+Raster
- shader
- route
- 최소 duration

### 선택 frame 상세

~~~text
Frame 1907
UI 38.5ms / budget 16.67ms
Raster 10.4ms / budget 16.67ms
분류: UI JANK

원인 후보
1. MainBottomNavScreen 38.5ms
2. IndexedStack 31.2ms
3. HomeScreen 5.8ms

자동 힌트
- 여러 IndexedStack 자식이 동시에 Build됨
~~~

### 단순화 Timeline

DevTools의 CPU counter, platform noise, 불필요한 system track은 기본 숨긴다.

기본 lane:

~~~text
UI
Raster
Frame markers
Custom markers
~~~

기능:

- frame 범위 자동 이동
- 확대/축소
- phase별 색상
- parent/child event tree
- 가장 긴 leaf event 강조
- self/inclusive duration 동시 표시
- 원본 이벤트 보기 토글

## 12. 세션 저장

세션 메타데이터:

- session id
- 시작/종료 시각
- git commit
- device model
- OS version
- Flutter version
- app flavor
- frame budget
- tracing 설정

저장 형식:

~~~text
perf/runs/<session-id>/session.json
perf/runs/<session-id>/timeline.jsonl
perf/runs/<session-id>/summary.json
~~~

기본 저장 위치는 local tool 실행 디렉터리다. 문서 내용, 사용자 ID, token, API response body는 저장하지 않는다.

## 13. 구현 단계

### Phase 1: Live JANK overview

- 별도 Dart tool package 생성
- VM Service URI 입력
- Timeline stream 연결
- Frame event 추출
- UI/Raster/JANK 그래프
- 최근 JANK 목록
- local WebSocket

완료 기준:

- profile 앱에 연결된다.
- 새 frame이 1초 이내 웹에 반영된다.
- JANK frame을 클릭할 수 있다.

### Phase 2: Frame detail

- 선택 frame 자동 zoom
- UI/Raster phase 상세
- parent/child event tree
- self duration 계산
- 원인 후보 상위 5개
- JSON export/import

완료 기준:

현재 DevTools에서 수동으로 찾는 다음 흐름을 한 화면에서 볼 수 있어야 한다.

~~~text
BUILD
→ MainBottomNavScreen
→ IndexedStack
→ HomeScreen/ContextScreen/PublicPageScreen
~~~

### Phase 3: Diagnostic controls

- Trace widget builds
- Trace layouts
- Trace paints
- tracing 오버헤드 경고
- tracing 상태 표시
- session marker

### Phase 4: Regression comparison

- 두 세션 비교
- frame budget 대비 변화
- JANK rate 변화
- max/P95/P99 변화
- 원인 후보 변화

### Phase 5: 선택적 runtime telemetry

- release 앱의 FrameTiming 저비용 수집
- 샘플링 비율 설정
- 기기/OS/route별 aggregate
- 특정 diagnostic session만 상세 tracing

Phase 5는 로컬 대시보드 MVP 이후 별도 진행한다.

## 14. 구현 규칙

- MVP는 앱 lib/를 수정하지 않고 tool package만 추가한다.
- VM Service와 web client 사이에 local server를 둔다.
- 서버는 기본적으로 127.0.0.1에만 bind한다.
- 알 수 없는 Timeline 이벤트를 버리지 않는다.
- Flutter/DevTools version별 schema 차이를 고려한다.
- tracing이 없어도 frame-level 분석은 동작해야 한다.
- tracing이 필요한 정보는 추가 tracing 필요로 표시한다.
- 부모 duration만으로 원인을 확정하지 않는다.
- 원인 후보에는 근거 이벤트와 confidence를 표시한다.
- 실제 성능 판정은 tracing을 끈 profile 측정값을 기준으로 한다.
- 구현 시 앱 기존 UI와 runtime 동작을 변경하지 않는다.

## 15. 테스트 계획

테스트 시나리오 이름은 한국어로 작성한다.

### 단위 테스트

- UI JANK frame 판정
- Raster JANK frame 판정
- UI+Raster 판정
- frame과 child event 연결
- parent/child self duration 계산
- Intrinsic 힌트 생성
- IndexedStack rebuild cascade 힌트 생성
- 알 수 없는 Timeline event 파싱
- 필드가 누락된 schema 파싱

### fixture

- Build 57ms UI JANK
- Raster 26ms
- widget build tree
- 빈 Timeline
- schema field 누락

### 수동 검증

1. profile 앱 실행
2. local dashboard 연결
3. 홈 리스트 스크롤
4. 빨간 frame 확인
5. MainBottomNavScreen 이벤트 확인
6. tracing 활성화 후 새 frame 확인
7. session JSON export
8. export 파일 재import

## 16. 수용 기준

- [ ] profile 앱 VM Service에 연결된다.
- [ ] Timeline 이벤트가 실시간으로 들어온다.
- [ ] 최근 frame 그래프가 표시된다.
- [ ] JANK가 UI/Raster로 분류된다.
- [ ] 선택 frame으로 자동 zoom된다.
- [ ] CPU counter와 platform noise가 기본 숨겨진다.
- [ ] UI/Raster/Frame marker만 기본 Timeline에 표시된다.
- [ ] widget tracing이 없어도 phase-level 분석이 된다.
- [ ] widget tracing이 있으면 widget 이름과 tree가 표시된다.
- [ ] 가장 긴 이벤트와 self duration이 표시된다.
- [ ] Intrinsic, rebuild cascade, raster effect 힌트가 표시된다.
- [ ] session을 JSON으로 export/import할 수 있다.
- [ ] VM Service disconnect 후 마지막 session을 볼 수 있다.
- [ ] 앱 lib/ 수정 없이 MVP가 동작한다.

## 17. 기대 결과 예시

현재 DevTools에서 관찰한 frame은 대시보드에서 다음처럼 보여야 한다.

~~~text
Frame 1907
UI: 38.5ms / 16.67ms
Raster: 10.4ms / 16.67ms
판정: UI JANK

원인 후보:
- MainBottomNavScreen
- IndexedStack
- 여러 하위 화면의 동시 Build

자동 힌트:
현재 프레임에서 MainBottomNavScreen 아래의 여러 탭 화면이 함께 Build되었습니다.
단순 스크롤 중 발생했다면 상위 상태 변경 범위와 IndexedStack 하위 화면의 상태 구독을 확인하세요.
~~~

목표는 자동으로 코드를 수정하는 것이 아니라, 사람이 수백 개 Timeline 이벤트를 직접 탐색하지 않고도 수정해야 할 화면·위젯·phase 후보를 빠르게 확인하게 하는 것이다.

