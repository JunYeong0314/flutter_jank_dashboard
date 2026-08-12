import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";

const root = new URL("../", import.meta.url);

test("대시보드 핵심 분석 화면을 제공한다", async () => {
  const page = await readFile(new URL("app/page.tsx", root), "utf8");
  const analysis = await readFile(new URL("app/jank-analysis.ts", root), "utf8");

  assert.match(page, /JANK 한눈에 보기/);
  assert.match(page, /VM Service URL/);
  assert.match(page, /수집된 프레임/);
  assert.match(page, /JANK Frames/);
  assert.match(page, /프레임 상세 분석/);
  assert.match(page, /WidgetBreakdown/);
  assert.match(page, /conic-gradient/);
  assert.match(page, /modalFrameNumber/);
  assert.match(page, /findSourceMatches/);
  assert.match(page, /Dart 소스 연결/);
  assert.match(page, /SessionComparisonModal/);
  assert.match(page, /기준선 저장/);
  assert.match(page, /누적된 \$\{frames\.length\}개 프레임 모두 비우기/);
  assert.match(page, /setSelectedFrameNumber\(0\)/);
  assert.match(page, /liveFrameReceivedRef\.current = false/);
  assert.match(page, /buildAiAnalysisPrompt/);
  assert.match(page, /AI 분석 복사/);
  assert.match(page, /위젯 원인 있음/);
  assert.match(page, /문제 구간 수동 녹화/);
  assert.match(page, /실성능 측정/);
  assert.match(page, /Widget Build 진단/);
  assert.match(page, /Layout 진단/);
  assert.match(page, /Paint\/Raster 진단/);
  assert.match(page, /recordingRef\.current/);
  assert.match(page, /if \(payload\.method !== "streamNotify" \|\| pausedRef\.current \|\| !recordingRef\.current\) return/);
  assert.match(page, /getCpuSamples/);
  assert.match(page, /extractCpuWindowProfile/);
  assert.match(page, /event\.kind !== "TimelineEvents"/);
  assert.match(page, /mergeTimelineEventBatches/);
  assert.match(page, /createTimelineIndex/);
  assert.match(page, /세션 분석 복사/);
  assert.match(page, /buildSessionAnalysisPrompt/);
  assert.match(page, /겹친 DB Timeline/);
  assert.match(page, /JANK 중첩/);
  assert.match(analysis, /event\.tracePhase === "b"/);
  assert.match(analysis, /event\.tracePhase === "e"/);
  assert.match(analysis, /summarizeDbTimeline/);
  assert.match(analysis, /Reactor/);
  assert.match(page, /특정 화면을 추정하지 마세요/);
  assert.match(page, /엔진·프레임워크 이벤트만으로는 현재 화면의 Dart 코드를 특정할 수 없습니다/);
  assert.match(page, /소스 읽는 중/);
  assert.match(page, /로컬 소스 연결됨/);
  assert.match(page, /ext\.flutter\.profileWidgetBuilds/);
  assert.match(page, /profileRenderObjectLayouts.*enabled: "true"/s);
  assert.match(page, /getVMTimeline/);
  assert.match(page, /slice\(-MAX_SESSION_FRAMES\)/);
  assert.doesNotMatch(page, /INITIAL_FRAMES|createFrames|SAMPLE DATA/);
});

test("세션 JSON 가져오기와 내보내기를 제공한다", async () => {
  const page = await readFile(new URL("app/page.tsx", root), "utf8");

  assert.match(page, /exportSession/);
  assert.match(page, /importSession/);
  assert.match(page, /application\/json/);
});

test("한국어 메타데이터와 접근 가능한 문서 언어를 사용한다", async () => {
  const layout = await readFile(new URL("app/layout.tsx", root), "utf8");

  assert.match(layout, /Flutter JANK Local Observatory/);
  assert.match(layout, /<html lang="ko"/);
  assert.doesNotMatch(layout, /Starter Project|codex-preview/);
});
