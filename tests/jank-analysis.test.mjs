import assert from "node:assert/strict";
import test from "node:test";

import {
  extractFrameTimelineEvents,
  findSourceMatches,
  timelineEventOrigin,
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
