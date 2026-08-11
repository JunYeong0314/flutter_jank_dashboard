# Flutter JANK Local Observatory

Flutter profile 앱의 느린 프레임을 UI/Raster 단계로 나눠 살펴보는 로컬 웹 대시보드입니다.

## 실행

Node.js 22.13 이상이 필요합니다.

```bash
npm install
npm run dev
```

연결 전에는 성능 데이터가 표시되지 않습니다. `flutter run --profile` 출력에 나타나는 VM Service URL 또는 DevTools URL을 연결란에 붙여넣으면 브라우저가 Extension 스트림의 `Flutter.Frame` 이벤트를 구독하고 실제 build/raster 프레임 시간을 표시합니다.

## 지원하는 웹 기능

- UI / Raster / UI+Raster JANK 분류와 필터
- 모든 Flutter 프로젝트의 VM Service URL 직접 연결
- VM 응답 기반 앱·플랫폼 정보 표시
- 60Hz, 90Hz, 120Hz 프레임 예산 변경
- 선택 프레임 상세와 inclusive/self duration 표시
- 진단 tracing 상태와 오버헤드 경고
- 세션 JSON import/export
- 반응형 데스크톱·모바일 레이아웃
- 라이트·다크 테마와 사용자 설정 저장

VM Service 인증 토큰은 브라우저 저장소나 export JSON에 저장하지 않습니다. 앱이 종료되어 연결이 끊겨도 마지막으로 받은 프레임은 화면에 유지됩니다.
