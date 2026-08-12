import assert from "node:assert/strict";
import test from "node:test";

import {
  combinedTimelineDurationMs,
  extractCpuHotspots,
  extractCpuWindowProfile,
  extractFrameTimelineEvents,
  findSourceMatches,
  isDbTimelineEvent,
  mergeTimelineEventBatches,
  summarizeDbTimeline,
  timelineEventOrigin,
  createTimelineIndex,
} from "../app/jank-analysis.ts";

function flatten(events) {
  return events.flatMap((event) => [event, ...flatten(event.children ?? [])]);
}

test("엔진 이벤트를 Dart 소스 위치와 연결하지 않는다", () => {
  const sources = [{
    path: "lib/main_common.dart",
    text: [
      "await _initializeGoogleMapsRendererIfNeeded();",
      "Future<void> _initializeGoogleMapsRendererIfNeeded() async {}",
    ].join("\n"),
  }];

  assert.equal(timelineEventOrigin("Animator::Render"), "engine");
  assert.deepEqual(findSourceMatches("Animator::Render", sources), []);
});

test("프레임워크 RenderObject를 앱 화면 소스와 연결하지 않는다", () => {
  const sources = [{
    path: "lib/ui/editor/editor_swipe_route.dart",
    text: "class EditorSwipeRoute extends StatefulWidget {}",
  }];

  assert.equal(timelineEventOrigin("RenderSliverFillViewport"), "framework");
  assert.deepEqual(findSourceMatches("RenderSliverFillViewport", sources), []);
});

test("Flutter 기본 위젯과 프레임 콜백을 앱 소스 후보로 분류하지 않는다", () => {
  assert.equal(timelineEventOrigin("ListenableBuilder"), "framework");
  assert.equal(timelineEventOrigin("CustomPaint"), "framework");
  assert.equal(timelineEventOrigin("VsyncProcessCallback"), "framework");
  assert.equal(timelineEventOrigin("_InheritedProviderScope<MainViewModel?>"), "framework");
  assert.equal(timelineEventOrigin("Semantics"), "framework");
  assert.equal(timelineEventOrigin("ValueListenableBuilder<bool?>"), "framework");
  assert.equal(timelineEventOrigin("ReactorGLES::Operation"), "engine");
  assert.equal(timelineEventOrigin("LayerTree::Paint"), "engine");
  assert.equal(timelineEventOrigin("Scavenge"), "engine");
});

test("엔진 파이프라인·GC·Vsync 이벤트를 앱 이벤트로 분류하지 않는다", () => {
  assert.equal(timelineEventOrigin("UPDATING COMPOSITING BITS (root)"), "framework");
  assert.equal(timelineEventOrigin("ui.Canvas::saveLayer (Recorded)"), "engine");
  assert.equal(timelineEventOrigin("RuntimeController::DispatchPointerDataPacket"), "engine");
  assert.equal(timelineEventOrigin("PlatformVsync"), "engine");
  assert.equal(timelineEventOrigin("VsyncFireCallback"), "engine");
  assert.equal(timelineEventOrigin("UpdateAtlasBitmap"), "engine");
  assert.equal(timelineEventOrigin("AppendToExistingAtlas"), "engine");
  assert.equal(timelineEventOrigin("SetViewportMetrics"), "engine");
  assert.equal(timelineEventOrigin("IterateIsolateRoots"), "engine");
  assert.equal(timelineEventOrigin("IterateStoreBuffers"), "engine");
  assert.equal(timelineEventOrigin("MournWeakHandles"), "engine");
});

test("프레임워크 레이아웃·인터랙션 래퍼 위젯을 앱 이벤트로 분류하지 않는다", () => {
  for (const name of [
    "SizedBox", "Stack", "Container", "Listener", "GestureDetector", "InkWell",
    "MouseRegion", "Focus", "Actions", "_ActionsScope", "_FocusInheritedScope",
    "_Theater", "FittedBox", "AnimatedSwitcher", "ImageFiltered", "SliverList", "RichText",
  ]) {
    assert.equal(timelineEventOrigin(name), "framework", name);
  }
});

test("4차 세션에서 확인된 프레임워크 래퍼와 GC 변형을 앱 이벤트로 분류하지 않는다", () => {
  for (const name of [
    "KeyedSubtree", "AutomaticKeepAlive", "DefaultTextStyle", "AnimatedTheme",
    "FractionalTranslation", "UnmanagedRestorationScope", "_InkFeatures",
    "_ShapeBorderPaint", "_IconButtonM3", "_FocusScopeWithExternalFocusNode",
    "_ScrollNotificationObserverScope", "_SingleChildViewport", "_RootWidget", "Theme",
  ]) {
    assert.equal(timelineEventOrigin(name), "framework", name);
  }
  assert.equal(timelineEventOrigin("IterateRememberedCards"), "engine");
});

test("앱 화면·컴포넌트 위젯은 app으로 유지된다", () => {
  for (const name of ["SpaceScreen", "ListItemWidget", "FlutterHtmlWidget", "DpImageLocal", "DpImageView"]) {
    assert.equal(timelineEventOrigin(name), "app", name);
  }
});

test("DB 인터셉터 이벤트를 별도 origin으로 분류한다", () => {
  assert.equal(isDbTimelineEvent("DB: SELECT * FROM notes"), true);
  assert.equal(timelineEventOrigin("DB: SELECT * FROM notes"), "database");
});

test("엔진 메시지·아틀라스·GC 변형 이벤트를 앱 이벤트로 분류하지 않는다", () => {
  assert.equal(timelineEventOrigin("BulkUpdateAtlasBitmap"), "engine");
  assert.equal(timelineEventOrigin("DartIsolate::HandleMessage"), "engine");
  assert.equal(timelineEventOrigin("DefaultPointerDataDispatcher::DispatchPacket"), "engine");
  assert.equal(timelineEventOrigin("AssetManager::GetAsMapping"), "engine");
  assert.equal(timelineEventOrigin("ScheduleSecondaryCallback"), "engine");
  assert.equal(timelineEventOrigin("IncrementalMarkWithSizeBudget"), "engine");
  assert.equal(timelineEventOrigin("ConcurrentSweep"), "engine");
  assert.equal(timelineEventOrigin("Sweep"), "engine");
  assert.equal(timelineEventOrigin("ParallelMark"), "engine");
  assert.equal(timelineEventOrigin("NotifyIdle"), "engine");
  assert.equal(timelineEventOrigin("ProcessIsolateGroupRoots"), "engine");
});

test("Build Instance of 형식은 내부 위젯 클래스 기준으로 origin을 판정한다", () => {
  assert.equal(timelineEventOrigin("Build Instance of 'SizedBox' (sync)"), "framework");
  assert.equal(timelineEventOrigin("Build Instance of 'HtmlWidget' (sync)"), "app");
});

test("Build Instance of 형식에서 앱 위젯 클래스를 소스와 연결한다", () => {
  const sources = [{
    path: "lib/ui/component/list_item_dao_widget.dart",
    text: "class HtmlWidget extends StatefulWidget {}",
  }];

  const matches = findSourceMatches("Build Instance of 'HtmlWidget' (sync)", sources);

  assert.equal(matches.length, 1);
  assert.match(matches[0].preview, /^class HtmlWidget/);
});

test("Build Instance of 형식의 프레임워크 위젯은 소스 후보에서 제외한다", () => {
  const sources = [{ path: "lib/fake.dart", text: "class Column {}" }];

  assert.deepEqual(findSourceMatches("Build Instance of 'Column' (sync)", sources), []);
  assert.deepEqual(findSourceMatches("Build Instance of 'Semantics' (sync)", sources), []);
});

test("앱 위젯은 정확한 클래스 선언만 소스 후보로 찾는다", () => {
  const sources = [{
    path: "lib/ui/home/widgets/home_banner.dart",
    text: [
      "Widget buildBanner() => HomeBanner();",
      "class HomeBanner extends StatefulWidget {}",
    ].join("\n"),
  }];

  const matches = findSourceMatches("HomeBanner", sources);

  assert.equal(matches.length, 1);
  assert.equal(matches[0].line, 2);
  assert.match(matches[0].preview, /^class HomeBanner/);
});

test("중첩된 완전 이벤트의 inclusive와 self 시간을 분리한다", () => {
  const events = extractFrameTimelineEvents([
    { name: "Animator::BeginFrame", ph: "B", ts: 1000, tid: 1 },
    { name: "HomeBanner", ph: "X", ts: 2000, dur: 4000, tid: 1 },
    { name: "Animator::BeginFrame", ph: "E", ts: 11000, tid: 1 },
  ], 1000, 10000);
  const flattened = flatten(events);
  const parent = flattened.find((event) => event.name === "Animator::BeginFrame");
  const child = flattened.find((event) => event.name === "HomeBanner");

  assert.equal(parent.durationMs, 10);
  assert.equal(parent.selfMs, 6);
  assert.equal(child.durationMs, 4);
  assert.equal(child.selfMs, 4);
});

test("프레임 밖으로 이어진 이벤트 시간을 프레임 구간으로 제한한다", () => {
  const events = extractFrameTimelineEvents([
    { name: "LongOperation", ph: "X", ts: 500, dur: 20000, tid: 1 },
  ], 1000, 10000);

  assert.equal(events.length, 1);
  assert.equal(events[0].durationMs, 10);
  assert.equal(events[0].selfMs, 10);
});

test("TimelineTask의 비동기 b/e DB 이벤트를 task id로 연결한다", () => {
  const events = extractFrameTimelineEvents([
    { name: "thread_name", ph: "M", ts: 1, tid: 1, args: { name: "1.ui" } },
    { json: { name: "DB: SELECT * FROM notes", ph: "b", ts: 1000, pid: 10, tid: 1, id2: { local: "0x1" }, args: { filterKey: "digitalpage.db" } } },
    { json: { name: "DB: SELECT * FROM notes", ph: "e", ts: 6000, pid: 10, tid: 2, id2: { local: "0x1" }, args: { filterKey: "digitalpage.db" } } },
  ], 1000, 10000);
  const dbEvent = flatten(events).find((event) => event.name === "DB: SELECT * FROM notes");

  assert.equal(dbEvent?.durationMs, 5);
  assert.equal(dbEvent?.selfMs, 5);
  assert.equal(dbEvent?.phase, "database");
  assert.equal(dbEvent?.async, true);
});

test("비동기 DB 구간은 동기 부모 이벤트의 self 시간에서 차감하지 않는다", () => {
  const events = extractFrameTimelineEvents([
    { name: "Animator::BeginFrame", ph: "B", ts: 1000, tid: 1 },
    { name: "DB: SELECT * FROM notes", ph: "b", ts: 2000, pid: 10, tid: 1, id: "0x1" },
    { name: "DB: SELECT * FROM notes", ph: "e", ts: 6000, pid: 10, tid: 1, id: "0x1" },
    { name: "Animator::BeginFrame", ph: "E", ts: 11000, tid: 1 },
  ], 1000, 10000);
  const parent = flatten(events).find((event) => event.name === "Animator::BeginFrame");

  assert.equal(parent?.selfMs, 10);
});

test("Timeline stream과 종료 snapshot의 중복 이벤트를 한 번만 보존한다", () => {
  const event = { name: "HomeBanner", ph: "X", ts: 1000, dur: 2000, pid: 1, tid: 2 };
  const merged = mergeTimelineEventBatches([[event], [event, { ...event, ts: 4000 }]]);

  assert.equal(merged.length, 2);
});

test("같은 시각의 비동기 이벤트도 task id가 다르면 모두 보존한다", () => {
  const first = { name: "DB: SELECT 1", ph: "b", ts: 1000, pid: 1, tid: 2, id: "0x1" };
  const second = { ...first, id: "0x2" };

  assert.equal(mergeTimelineEventBatches([[first, second]]).length, 2);
});

test("DB Timeline 통계와 JANK 중첩 프레임을 집계한다", () => {
  const index = createTimelineIndex([
    { name: "DB: SELECT * FROM notes", ph: "b", ts: 1000, pid: 1, tid: 1, id: "0x1" },
    { name: "DB: SELECT * FROM notes", ph: "e", ts: 5000, pid: 1, tid: 1, id: "0x1" },
    { name: "DB: UPDATE notes SET dirty = ?", ph: "b", ts: 20000, pid: 1, tid: 1, id: "0x2" },
    { name: "DB: UPDATE notes SET dirty = ?", ph: "e", ts: 30000, pid: 1, tid: 1, id: "0x2" },
  ]);
  const summary = summarizeDbTimeline(index, [{ frameNumber: 7, startUs: 2000, endUs: 6000 }]);

  assert.equal(summary.eventCount, 2);
  assert.equal(summary.jankEventCount, 1);
  assert.equal(summary.jankFrameCount, 1);
  assert.equal(summary.p95Ms, 10);
  assert.equal(summary.maxMs, 10);
  assert.equal(summary.queries.find((query) => query.name.includes("SELECT"))?.jankFrameCount, 1);
});

test("UI와 Raster thread 역할을 이벤트 트리에서 분리한다", () => {
  const events = extractFrameTimelineEvents([
    { name: "thread_name", ph: "M", ts: 1, tid: 1, args: { name: "1.ui" } },
    { name: "thread_name", ph: "M", ts: 1, tid: 2, args: { name: "1.raster" } },
    { name: "HomeBanner", ph: "X", ts: 1000, dur: 3000, tid: 1 },
    { name: "ReactorGLES::Operation", ph: "X", ts: 1000, dur: 3000, tid: 2 },
  ], 1000, 4000);
  const flattened = flatten(events);

  assert.equal(flattened.find((event) => event.name === "HomeBanner")?.threadRole, "ui");
  assert.equal(flattened.find((event) => event.name === "ReactorGLES::Operation")?.threadRole, "raster");
});

test("동일 이벤트의 겹친 inclusive 시간은 합집합으로 계산한다", () => {
  const duration = combinedTimelineDurationMs([
    { id: "a", name: "HomeBanner", phase: "build", durationMs: 10, selfMs: 2, threadId: 1, startUs: 1000, endUs: 11000 },
    { id: "b", name: "HomeBanner", phase: "build", durationMs: 5, selfMs: 1, threadId: 1, startUs: 3000, endUs: 8000 },
  ]);

  assert.equal(duration, 10);
});

test("JANK 프레임 시간 구간의 CPU 샘플과 호출 스택만 집계한다", () => {
  const payload = {
    functions: [
      { inclusiveTicks: 2, exclusiveTicks: 1, resolvedUrl: "package:app/foo.dart", function: { name: "foo" } },
      { inclusiveTicks: 2, exclusiveTicks: 0, resolvedUrl: "package:app/bar.dart", function: { name: "bar" } },
    ],
    samples: [
      { timestamp: 100, stack: [0, 1] },
      { timestamp: 300, stack: [1] },
    ],
  };

  assert.equal(extractCpuHotspots(payload)[0].name, "foo");
  const profile = extractCpuWindowProfile(payload, 50, 200);
  assert.equal(profile.hotspots[0].name, "foo");
  assert.equal(profile.hotspots[0].exclusiveSamples, 1);
  assert.deepEqual(profile.stacks[0].frames, ["foo", "bar"]);
  assert.equal(profile.stacks[0].sampleCount, 1);
});
