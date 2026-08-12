"use client";

import {
  ChangeEvent,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import {
  combinedTimelineDurationMs,
  createTimelineIndex,
  extractCpuHotspots,
  extractCpuWindowProfile,
  extractFrameTimelineEventsFromIndex,
  findSourceMatches,
  isDbTimelineEvent,
  isSystemTimelineEvent,
  mergeTimelineEventBatches,
  summarizeDbTimeline,
  timelineEventOrigin,
  type CpuHotspot,
  type CpuStackSummary,
  type DbTimelineSummary,
  type SourceFile,
  type TimelineEvent,
} from "./jank-analysis";

type JankType = "smooth" | "ui" | "raster" | "both";

type FrameRecord = {
  frameNumber: number;
  timestamp: number;
  uiMs: number;
  rasterMs: number;
  type: JankType;
  shader?: boolean;
  candidate: string;
  route: string;
  events: TimelineEvent[];
  cpuHotspots?: CpuHotspot[];
  cpuStacks?: CpuStackSummary[];
};

type ConnectionStatus = "disconnected" | "connecting" | "listening" | "error";
type Theme = "light" | "dark";
type CaptureMode = "measure" | "build" | "layout" | "paint" | "diagnose";
type MeasurementStatus = "idle" | "preparing" | "recording" | "processing" | "completed";

type VmMetadata = {
  app: string;
  device: string;
  runtime: string;
};

type JsonMap = Record<string, unknown>;

type SourceStatus = "idle" | "loading" | "ready" | "error";

type BaselineSession = {
  createdAt: string;
  budget: number;
  frames: FrameRecord[];
};

type MeasurementSession = {
  id: string;
  scenario: string;
  captureMode: CaptureMode;
  startedAt: string;
  endedAt?: string;
  timelineEventCount?: number;
  timelineTruncated?: boolean;
  detailedJankCount?: number;
  dbTimeline?: DbTimelineSummary;
};

type SessionStats = {
  max: number;
  p95: number;
  p99: number;
  uiP95: number;
  uiP99: number;
  rasterP95: number;
  rasterP99: number;
  uiJankCount: number;
  rasterJankCount: number;
  maxConsecutiveJank: number;
  jankCount: number;
  jankRate: number;
  worstFrame: FrameRecord | null;
};

const typeLabel: Record<JankType, string> = {
  smooth: "정상",
  ui: "UI JANK",
  raster: "RASTER JANK",
  both: "UI + RASTER",
};

const MAX_LIVE_TIMELINE_EVENTS = 500_000;
const MAX_SESSION_FRAMES = 5_000;

function isDiagnosticCaptureMode(mode: CaptureMode | undefined) {
  return mode !== undefined && mode !== "measure";
}

function captureModeLabel(mode: CaptureMode | undefined) {
  if (mode === "build") return "Widget Build 진단";
  if (mode === "layout") return "Layout 진단";
  if (mode === "paint") return "Paint/Raster 진단";
  if (mode === "diagnose") return "통합 정밀 진단(이전 형식)";
  return "실성능 측정";
}

function formatMs(value: number) {
  return `${value.toFixed(1)}ms`;
}

function classify(uiMs: number, rasterMs: number, budgetMs: number): JankType {
  if (uiMs > budgetMs && rasterMs > budgetMs) return "both";
  if (uiMs > budgetMs) return "ui";
  if (rasterMs > budgetMs) return "raster";
  return "smooth";
}

function percentile(values: number[], target: number) {
  const sorted = [...values].sort((a, b) => a - b);
  const index = Math.min(sorted.length - 1, Math.ceil(sorted.length * target) - 1);
  return sorted[index] ?? 0;
}

function summarizeFrames(frames: FrameRecord[], budget: number): SessionStats {
  const analyzedFrames = frames.map((frame) => ({ ...frame, type: classify(frame.uiMs, frame.rasterMs, budget) }));
  const uiValues = analyzedFrames.map((frame) => frame.uiMs);
  const rasterValues = analyzedFrames.map((frame) => frame.rasterMs);
  const totals = analyzedFrames.map((frame) => Math.max(frame.uiMs, frame.rasterMs));
  const jank = analyzedFrames.filter((frame) => frame.type !== "smooth");
  let consecutiveJank = 0;
  let maxConsecutiveJank = 0;
  for (const frame of analyzedFrames) {
    consecutiveJank = frame.type === "smooth" ? 0 : consecutiveJank + 1;
    maxConsecutiveJank = Math.max(maxConsecutiveJank, consecutiveJank);
  }
  const worstFrame = analyzedFrames.reduce<FrameRecord | null>((worst, frame) => {
    if (!worst) return frame;
    return Math.max(frame.uiMs, frame.rasterMs) > Math.max(worst.uiMs, worst.rasterMs) ? frame : worst;
  }, null);
  return {
    max: Math.max(...totals, 0),
    p95: percentile(totals, 0.95),
    p99: percentile(totals, 0.99),
    uiP95: percentile(uiValues, 0.95),
    uiP99: percentile(uiValues, 0.99),
    rasterP95: percentile(rasterValues, 0.95),
    rasterP99: percentile(rasterValues, 0.99),
    uiJankCount: analyzedFrames.filter((frame) => frame.uiMs > budget).length,
    rasterJankCount: analyzedFrames.filter((frame) => frame.rasterMs > budget).length,
    maxConsecutiveJank,
    jankCount: jank.length,
    jankRate: analyzedFrames.length ? (jank.length / analyzedFrames.length) * 100 : 0,
    worstFrame,
  };
}

function formatElapsed(milliseconds: number) {
  return `${(milliseconds / 1000).toFixed(1)}초`;
}

function hasDetailedTimeline(frame: FrameRecord) {
  return flattenEvents(frame.events).some((event) => !["Flutter.Frame", "UI build", "Raster"].includes(event.name));
}

function findJankSequences(frames: FrameRecord[], budget: number) {
  const sequences: FrameRecord[][] = [];
  let current: FrameRecord[] = [];
  for (const frame of frames) {
    if (classify(frame.uiMs, frame.rasterMs, budget) !== "smooth") current.push(frame);
    else if (current.length) {
      sequences.push(current);
      current = [];
    }
  }
  if (current.length) sequences.push(current);
  return sequences.sort((a, b) => b.length - a.length || Math.max(...b.map((frame) => Math.max(frame.uiMs, frame.rasterMs))) - Math.max(...a.map((frame) => Math.max(frame.uiMs, frame.rasterMs))));
}

function buildAiAnalysisPrompt(frame: FrameRecord, budget: number, sourceFiles: SourceFile[], metadata: VmMetadata) {
  const classification = classify(frame.uiMs, frame.rasterMs, budget);
  const candidates = getCandidateEvents(frame, budget).slice(0, 5);
  const dbEvents = flattenEvents(frame.events).filter((event) => isDbTimelineEvent(event.name));
  const sourceMatches = candidates
    .flatMap((event) => findSourceMatches(event.name, sourceFiles).slice(0, 2).map((match) => ({ eventName: event.name, match })))
    .slice(0, 8);
  const eventSummary = flattenEvents(frame.events)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 20)
    .map((event) => `- ${event.name} [${event.phase} · ${timelineEventOrigin(event.name)} · ${event.threadRole ?? "unknown"} thread] 전체 ${event.durationMs.toFixed(2)}ms / 자체 ${event.selfMs.toFixed(2)}ms`)
    .join("\n");
  const sourceSummary = sourceMatches.length
    ? sourceMatches.map(({ eventName, match }) => `### ${eventName}\n- 위치: ${match.path}:${match.line}\n- 검색 결과: ${match.preview}\n\n\`\`\`dart\n${match.snippet}\n\`\`\``).join("\n\n")
    : "연결된 Dart 소스에서 일치하는 위치를 찾지 못했습니다.";

  return `# Flutter JANK 분석 및 수정 요청

당신은 Flutter 성능 최적화 전문가입니다. 아래 프레임 데이터를 근거로 추측과 사실을 구분해 분석하고, 기존 화면 동작을 유지하는 최소 수정안을 제시하세요.

## 실행 환경
- 앱: ${metadata.app}
- 디바이스/타깃: ${metadata.device}
- 런타임: ${metadata.runtime}
- route: ${frame.route}
- frame: #${frame.frameNumber}
- timestamp: ${frame.timestamp.toFixed(3)}s
- budget: ${budget.toFixed(2)}ms
- classification: ${typeLabel[classification]}

## 프레임 지표
- UI thread: ${frame.uiMs.toFixed(2)}ms
- Raster thread: ${frame.rasterMs.toFixed(2)}ms
- frame span: ${Math.max(frame.uiMs, frame.rasterMs).toFixed(2)}ms
- UI budget 초과: ${frame.uiMs > budget ? "예" : "아니오"}
- Raster budget 초과: ${frame.rasterMs > budget ? "예" : "아니오"}

## 상위 원인 후보
${candidates.length ? candidates.map((event, index) => `${index + 1}. ${event.name} [${event.phase}] 전체 ${event.durationMs.toFixed(2)}ms / 자체 ${event.selfMs.toFixed(2)}ms`).join("\n") : "상세 원인 이벤트가 없습니다."}

## 해당 프레임 DB Timeline
${dbEvents.length ? dbEvents.map((event) => `- ${event.name} · 프레임 내 중첩 ${event.durationMs.toFixed(2)}ms`).join("\n") : "- 프레임과 겹친 DB 인터셉터 이벤트가 없습니다."}

## 연결된 소스 위치 후보
${sourceSummary}

## 해당 프레임 CPU 샘플
${frame.cpuHotspots?.length ? frame.cpuHotspots.map((entry) => `- ${entry.name} · exclusive ${entry.exclusiveSamples} · inclusive ${entry.inclusiveSamples} · ${entry.url}`).join("\n") : "해당 JANK 시간창에 CPU 샘플이 없거나 수집되지 않았습니다."}

## 해당 프레임 CPU 호출 스택
${frame.cpuStacks?.length ? frame.cpuStacks.map((stack) => `- ${stack.sampleCount} samples · ${stack.frames.join(" → ")}`).join("\n") : "해당 JANK 시간창에 보존된 CPU 호출 스택이 없습니다."}

## 분석 신뢰도 및 제한
- 현재 route는 ${frame.route === "—" ? "수집되지 않았습니다. 특정 화면을 추정하지 마세요." : frame.route}
- engine/framework 이벤트는 앱 Dart 소스 위치가 아니며 코드 수정 후보로 사용하지 마세요.
- 위 앱 위젯 후보와 정확히 선언이 일치하는 소스가 없으면 저장소의 다른 화면을 임의로 검색하거나 수정하지 마세요.
- 상위 원인 후보가 비어 있으면 이 데이터만으로 앱 코드 원인을 특정할 수 없습니다.
- CPU 샘플과 호출 스택은 루트 isolate(UI/Dart 스레드) 기준이므로 Raster 스레드 작업의 직접 증거로 사용하지 마세요.
- sigprocmask 등 libc 시그널 처리 프레임은 샘플링 프로파일러의 흔적일 수 있으며 실제 작업의 증거로 사용하지 마세요.
- DB Timeline 시간은 비동기 wall-clock 구간이며 프레임과 겹쳤다는 사실만으로 JANK 원인이라고 단정하지 마세요.

## 프레임 이벤트 요약
${eventSummary || "상세 이벤트가 없습니다."}

## 요청 사항
1. UI와 Raster 중 실제 병목 단계를 먼저 판정하세요.
2. 상위 후보가 부모 이벤트인지 실제 원인인지 inclusive/self duration과 이벤트 관계로 구분하세요.
3. 앱 위젯 후보와 연결된 소스가 있을 때만 매 프레임 계산, Path/Clip/CustomPaint, rebuild, 캐시 누락을 확인하세요.
4. route 또는 앱 위젯 소스 근거가 없으면 코드를 수정하지 말고 필요한 추가 trace를 명시하세요. 수정 근거가 있으면 파일별 최소 diff를 제시하세요.
5. 변경 후 동일 시나리오로 검증할 구체적인 절차와 기대 지표(UI, Raster, JANK rate, P95)를 제시하세요.
6. 근거가 부족한 부분은 추가로 필요한 로그나 이벤트를 명시하고 단정하지 마세요.
`;
}

function buildSessionAnalysisPrompt(
  frames: FrameRecord[],
  budget: number,
  sourceFiles: SourceFile[],
  metadata: VmMetadata,
  session: MeasurementSession | null,
  cpuHotspots: CpuHotspot[],
) {
  const stats = summarizeFrames(frames, budget);
  const analyzedFrames = frames.map((frame) => ({ ...frame, type: classify(frame.uiMs, frame.rasterMs, budget) }));
  const jankFrames = analyzedFrames
    .filter((frame) => frame.type !== "smooth")
    .sort((a, b) => Math.max(b.uiMs, b.rasterMs) - Math.max(a.uiMs, a.rasterMs));
  const recurringCandidates = new Map<string, { frameCount: number; selfMs: number; inclusiveMs: number }>();

  for (const frame of jankFrames) {
    const eventsByName = new Map<string, TimelineEvent[]>();
    for (const event of getCandidateEvents(frame, budget)) {
      const events = eventsByName.get(event.name) ?? [];
      events.push(event);
      eventsByName.set(event.name, events);
    }
    for (const [name, events] of eventsByName) {
      const current = recurringCandidates.get(name) ?? { frameCount: 0, selfMs: 0, inclusiveMs: 0 };
      current.frameCount += 1;
      current.selfMs += events.reduce((sum, event) => sum + event.selfMs, 0);
      current.inclusiveMs += combinedTimelineDurationMs(events);
      recurringCandidates.set(name, current);
    }
  }

  const rankedCandidates = [...recurringCandidates.entries()]
    .sort((a, b) => b[1].selfMs - a[1].selfMs)
    .slice(0, 12);
  const sourceMatches = rankedCandidates
    .flatMap(([name]) => findSourceMatches(name, sourceFiles).slice(0, 1).map((match) => ({ name, match })))
    .slice(0, 8);
  const durationSeconds = session?.endedAt
    ? Math.max(0, (new Date(session.endedAt).getTime() - new Date(session.startedAt).getTime()) / 1000)
    : 0;
  const jankSequences = findJankSequences(frames, budget).filter((sequence) => sequence.length > 1).slice(0, 10);
  const detailedJankCount = jankFrames.filter(hasDetailedTimeline).length;
  const dbTimeline = session?.dbTimeline;

  return `# Flutter JANK 녹화 세션 종합 분석 요청

아래 데이터는 사용자가 수동으로 시작하고 종료한 하나의 시나리오 구간입니다. 사실과 추정을 구분하고, 세션 밖 화면이나 이벤트를 원인으로 추정하지 마세요.

## 녹화 환경
- 앱: ${metadata.app}
- 디바이스/타깃: ${metadata.device}
- 런타임: ${metadata.runtime}
- 시나리오: ${session?.scenario || "미입력"}
- 녹화 모드: ${session ? `${captureModeLabel(session.captureMode)}${isDiagnosticCaptureMode(session.captureMode) ? " · 추적 오버헤드 포함" : " · 상세 추적 비활성"}` : "수집 모드 정보 없음"}
- 녹화 시간: ${durationSeconds.toFixed(1)}초
- 프레임 예산: ${budget.toFixed(2)}ms
- 수집 프레임: ${frames.length}개
- 실시간 Timeline 이벤트: ${session?.timelineEventCount ?? 0}개${session?.timelineTruncated ? " · 저장 한도 초과로 일부 누락" : ""}
- 상세 Timeline이 연결된 JANK: ${detailedJankCount}/${jankFrames.length}개

## 세션 통계
- 전체 JANK: ${stats.jankCount}개 / ${stats.jankRate.toFixed(2)}%
- UI JANK: ${stats.uiJankCount}개
- Raster JANK: ${stats.rasterJankCount}개
- UI+RASTER 동시 JANK: ${analyzedFrames.filter((frame) => frame.type === "both").length}개 (위 UI/Raster 수에 각각 중복 포함)
- 최대 연속 JANK: ${stats.maxConsecutiveJank}개
- UI P95 / P99: ${stats.uiP95.toFixed(2)}ms / ${stats.uiP99.toFixed(2)}ms
- Raster P95 / P99: ${stats.rasterP95.toFixed(2)}ms / ${stats.rasterP99.toFixed(2)}ms
- Frame span P95 / P99 / Max: ${stats.p95.toFixed(2)}ms / ${stats.p99.toFixed(2)}ms / ${stats.max.toFixed(2)}ms

## 느린 프레임
${jankFrames.length ? jankFrames.slice(0, 20).map((frame) => `- #${frame.frameNumber} · ${typeLabel[frame.type]} · UI ${frame.uiMs.toFixed(2)}ms · Raster ${frame.rasterMs.toFixed(2)}ms · ${frame.candidate}${frame.cpuHotspots?.length ? ` · CPU top(개별 함수 순위, 호출 체인 아님) ${frame.cpuHotspots.slice(0, 3).map((entry) => entry.name).join(", ")}` : ""}${frame.cpuStacks?.[0] ? ` · stack ${frame.cpuStacks[0].frames.slice(0, 6).join(" → ")}` : ""}`).join("\n") : "- 예산을 초과한 프레임이 없습니다."}

## 연속 JANK 구간
${jankSequences.length ? jankSequences.map((sequence) => `- ${sequence.length}연속 · #${sequence[0].frameNumber}~#${sequence[sequence.length - 1].frameNumber} · 최대 ${Math.max(...sequence.map((frame) => Math.max(frame.uiMs, frame.rasterMs))).toFixed(2)}ms`).join("\n") : "- 2프레임 이상 연속된 JANK가 없습니다."}

## 반복 앱 이벤트 후보
${rankedCandidates.length ? rankedCandidates.map(([name, value]) => `- ${name}: ${value.frameCount}개 JANK 프레임 · self 합계 ${value.selfMs.toFixed(2)}ms · inclusive 합계 ${value.inclusiveMs.toFixed(2)}ms`).join("\n") : "- 정확히 식별된 앱 이벤트가 없습니다."}

## DB Timeline
${dbTimeline ? `- 완료된 DB 작업: ${dbTimeline.eventCount}개
- JANK와 겹친 DB 작업: ${dbTimeline.jankEventCount}개 / ${dbTimeline.jankFrameCount}개 JANK 프레임
- DB 경과시간 P95 / Max: ${dbTimeline.p95Ms.toFixed(2)}ms / ${dbTimeline.maxMs.toFixed(2)}ms
${dbTimeline.queries.length ? dbTimeline.queries.slice(0, 10).map((query) => `- ${query.name} · ${query.count}회 · P95 ${query.p95Ms.toFixed(2)}ms · Max ${query.maxMs.toFixed(2)}ms · JANK 중첩 ${query.jankEventCount}회/${query.jankFrameCount}프레임`).join("\n") : "- 수집된 DB 인터셉터 이벤트가 없습니다."}` : "- 이 세션에는 DB Timeline 집계 정보가 없습니다. 이전 형식으로 저장됐거나 DB 분석 지원 전 세션일 수 있습니다."}

## CPU 샘플 상위 함수
${cpuHotspots.length ? cpuHotspots.slice(0, 15).map((entry) => `- ${entry.name} · exclusive ${entry.exclusiveSamples} · inclusive ${entry.inclusiveSamples} · ${entry.url}`).join("\n") : "- CPU 샘플을 가져오지 못했거나 유효한 함수가 없습니다."}

## 연결된 Dart 소스
${sourceMatches.length ? sourceMatches.map(({ name, match }) => `- ${name}: ${match.path}:${match.line} · ${match.preview}`).join("\n") : "- 정확한 클래스 선언과 일치하는 소스가 없습니다."}

## 분석 제한
- 시나리오 이름은 사용자가 입력한 표식이며 실제 Navigator route가 아닙니다.
- engine/framework 이벤트는 앱 소스 수정 후보로 사용하지 마세요.
- 실성능 측정 모드에서는 정확한 시간 판정을 우선하며 위젯 상세 이벤트가 없을 수 있습니다.
- Build/Layout/Paint 진단 모드의 시간은 추적 오버헤드를 포함하므로 실성능 측정 세션과 절대 시간으로 합산하지 마세요.
- 반복 앱 이벤트와 CPU 샘플, 정확한 Dart 선언이 함께 지목할 때만 코드 원인 신뢰도를 높이세요.
- CPU 샘플과 호출 스택은 루트 isolate(UI/Dart 스레드) 기준입니다. Raster 스레드와 백그라운드 isolate 작업은 포함되지 않으므로 RASTER JANK의 직접 원인으로 단정하지 마세요.
- sigprocmask 등 libc 시그널 처리 프레임은 샘플링 프로파일러의 흔적일 수 있으며 실제 작업의 증거로 사용하지 마세요.
- 긴 세션에서는 CPU 샘플 버퍼가 초반 구간을 덮어쓸 수 있어, 샘플이 없다는 것이 CPU 작업이 없었다는 의미는 아닙니다.
- DB Timeline은 비동기 wall-clock 시간입니다. JANK 중첩은 상관관계이며 CPU를 직접 점유한 시간이나 인과관계를 의미하지 않습니다.

## 요청 사항
1. UI와 Raster 병목을 세션 통계로 먼저 판정하세요.
2. 단발 JANK와 반복 JANK를 구분하고, 연속 JANK 구간을 설명하세요.
3. inclusive/self duration으로 부모 컨테이너와 실제 작업 후보를 구분하세요.
4. CPU 샘플과 Timeline 앱 이벤트가 서로 지지하는 후보만 높은 신뢰도로 제시하세요.
5. 소스 근거가 없으면 코드를 추정하지 말고 다음 정밀 진단에 필요한 이벤트를 명시하세요.
6. 수정 근거가 충분할 때만 화면 결과를 유지하는 최소 diff와 동일 시나리오 검증 기준을 제시하세요.
`;
}

async function copyToClipboard(value: string) {
  if (navigator.clipboard?.writeText) {
    await navigator.clipboard.writeText(value);
    return;
  }
  const textarea = document.createElement("textarea");
  textarea.value = value;
  textarea.style.position = "fixed";
  textarea.style.opacity = "0";
  document.body.appendChild(textarea);
  textarea.select();
  const copied = document.execCommand("copy");
  textarea.remove();
  if (!copied) throw new Error("클립보드에 복사하지 못했습니다.");
}

function flattenEvents(events: TimelineEvent[]): TimelineEvent[] {
  return events.flatMap((event) => [event, ...flattenEvents(event.children ?? [])]);
}

function normalizeVmServiceUrl(input: string) {
  const trimmed = input.trim();
  if (!trimmed) throw new Error("VM Service URL을 입력하세요.");

  const entered = new URL(trimmed);
  const embeddedUri = entered.searchParams.get("uri");
  const serviceUrl = embeddedUri ? new URL(embeddedUri) : entered;
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(serviceUrl.protocol)) {
    throw new Error("http 또는 ws로 시작하는 VM Service URL이 필요합니다.");
  }

  serviceUrl.protocol = serviceUrl.protocol === "https:" || serviceUrl.protocol === "wss:" ? "wss:" : "ws:";
  serviceUrl.pathname = serviceUrl.pathname.endsWith("/ws")
    ? serviceUrl.pathname
    : `${serviceUrl.pathname.replace(/\/$/, "")}/ws`;
  serviceUrl.search = "";
  serviceUrl.hash = "";
  return serviceUrl.toString();
}

function readObject(value: unknown): JsonMap {
  return value && typeof value === "object" ? value as JsonMap : {};
}

function readNumber(value: unknown) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function flutterFrameToRecord(data: JsonMap, fallbackFrameNumber: number): FrameRecord | null {
  const buildMs = readNumber(data.build) / 1000;
  const rasterMs = readNumber(data.raster) / 1000;
  const elapsedMs = readNumber(data.elapsed) / 1000;
  if (buildMs <= 0 && rasterMs <= 0 && elapsedMs <= 0) return null;

  const frameNumber = readNumber(data.number) || fallbackFrameNumber;
  const startTimeUs = readNumber(data.startTime);
  const candidate = buildMs >= rasterMs ? "Flutter UI build" : "Flutter raster";
  const buildEvent: TimelineEvent = {
    id: `frame-${frameNumber}-build`,
    name: "UI build",
    phase: "build",
    durationMs: buildMs,
    selfMs: buildMs,
    threadRole: "ui",
  };
  const rasterEvent: TimelineEvent = {
    id: `frame-${frameNumber}-raster`,
    name: "Raster",
    phase: "raster",
    durationMs: rasterMs,
    selfMs: rasterMs,
    threadRole: "raster",
  };

  return {
    frameNumber,
    timestamp: startTimeUs > 0 ? startTimeUs / 1_000_000 : performance.now() / 1000,
    uiMs: buildMs,
    rasterMs,
    type: "smooth",
    candidate,
    route: "—",
    events: [{
      id: `frame-${frameNumber}`,
      name: "Flutter.Frame",
      phase: "build",
      durationMs: elapsedMs || Math.max(buildMs, rasterMs),
      selfMs: Math.max(0, (elapsedMs || Math.max(buildMs, rasterMs)) - buildMs - rasterMs),
      children: [buildEvent, rasterEvent],
    }],
  };
}

function getDiagnosis(frame: FrameRecord, budget: number) {
  const eventNames = flattenEvents(frame.events).map((event) => event.name).join(" ");
  if (/intrinsic/i.test(eventNames)) {
    return {
      title: "Intrinsic layout 반복 감지",
      description: "Intrinsic 계열 레이아웃 이벤트가 프레임에 포함되어 있습니다.",
      suggestions: ["IntrinsicHeight/IntrinsicWidth 사용 범위를 확인하세요.", "가능하면 명시적인 제약조건으로 대체하세요."],
    };
  }
  if (frame.rasterMs > budget) {
    return {
      title: "Raster 작업이 프레임 예산을 초과했습니다",
      description: `${frame.candidate} 이벤트를 우선 확인하세요.`,
      suggestions: ["큰 이미지 디코딩과 saveLayer 사용을 확인하세요.", "Opacity, Clip, blur, shadow 적용 범위를 줄일 수 있는지 확인하세요."],
    };
  }
  if (!getCandidateEvents(frame, budget).length) {
    return {
      title: "UI 예산 초과 · 앱 위젯 원인 미확인",
      description: "엔진·프레임워크 이벤트만으로는 현재 화면의 Dart 코드를 특정할 수 없습니다.",
      suggestions: ["위젯 Build 추적이 실제로 활성화됐는지 확인하세요.", "현재 route와 UI thread CPU sample을 함께 수집하세요."],
    };
  }
  return {
    title: "UI 작업이 프레임 예산을 초과했습니다",
    description: `${frame.candidate} 이벤트의 self duration과 하위 이벤트를 확인하세요.`,
    suggestions: ["상태 변경과 rebuild 범위를 확인하세요.", "build 중 동기 파싱·정렬·데이터 조회가 있는지 확인하세요."],
  };
}

function getCandidateEvents(frame: FrameRecord, budget: number) {
  const classification = classify(frame.uiMs, frame.rasterMs, budget);
  return flattenEvents(frame.events)
    .filter((event) => {
      if (isSystemTimelineEvent(event.name)) return false;
      if (isDbTimelineEvent(event.name)) return false;
      if (classification === "ui" || classification === "both") {
        return event.threadRole !== "raster" && event.phase !== "raster";
      }
      if (classification === "raster") {
        return event.threadRole !== "ui" && (event.phase === "raster" || event.phase === "paint");
      }
      return event.threadRole !== "raster";
    })
    .sort((a, b) => b.selfMs - a.selfMs);
}

function ProductMark() {
  return (
    <span className="product-mark" aria-hidden="true">
      <i />
      <i />
      <i />
    </span>
  );
}

function Icon({ children }: { children: React.ReactNode }) {
  return <span className="icon" aria-hidden="true">{children}</span>;
}

function FrameChart({
  frames,
  selected,
  budget,
  onSelect,
}: {
  frames: FrameRecord[];
  selected: number;
  budget: number;
  onSelect: (frame: FrameRecord) => void;
}) {
  const maxMs = Math.max(46, ...frames.flatMap((frame) => [frame.uiMs, frame.rasterMs]));
  const scrollRef = useRef<HTMLDivElement>(null);
  const lastFrameNumber = frames[frames.length - 1]?.frameNumber;

  useEffect(() => {
    const viewport = scrollRef.current;
    if (viewport) viewport.scrollLeft = viewport.scrollWidth;
  }, [lastFrameNumber]);

  return (
    <div className="chart-wrap">
      <div className="axis-labels" aria-hidden="true">
        <span>40</span><span>30</span><span>20</span><span>10</span><span>0</span>
      </div>
      <div className="chart-stage" ref={scrollRef}>
        <div className="chart-canvas" style={{ minWidth: `${Math.max(720, frames.length * 24)}px` }}>
          <div className="grid-lines" aria-hidden="true"><i /><i /><i /><i /><i /></div>
          <div className="budget-line" style={{ bottom: `${(budget / maxMs) * 100}%` }}>
            <span>{budget.toFixed(2)}ms budget</span>
          </div>
          <div className="bars" aria-label="최근 프레임 성능">
            {frames.map((frame) => (
              <button
                type="button"
                key={frame.frameNumber}
                className={`frame-bar ${selected === frame.frameNumber ? "selected" : ""}`}
                onClick={() => onSelect(frame)}
                aria-label={`Frame ${frame.frameNumber}, UI ${formatMs(frame.uiMs)}, Raster ${formatMs(frame.rasterMs)}`}
              >
                <span className={`bar ui ${frame.uiMs > budget ? "jank" : ""}`} style={{ height: `${(frame.uiMs / maxMs) * 100}%` }} />
                <span className={`bar raster ${frame.rasterMs > budget ? "jank" : ""}`} style={{ height: `${(frame.rasterMs / maxMs) * 100}%` }} />
                {frame.shader && <span className="shader-marker" title="Shader compilation">◆</span>}
              </button>
            ))}
          </div>
        </div>
      </div>
    </div>
  );
}

function WidgetBreakdown({ frame, budget }: { frame: FrameRecord; budget: number }) {
  const events = getCandidateEvents(frame, budget).filter((event) => event.selfMs > 0.01);
  const topEvents = events.slice(0, 5);
  const otherMs = events.slice(5).reduce((sum, event) => sum + event.selfMs, 0);
  const segments = [...topEvents.map((event, index) => ({
    name: event.name,
    value: event.selfMs,
    color: ["var(--rose)", "var(--violet)", "var(--cyan)", "var(--amber)", "var(--blue)"][index],
  })), ...(otherMs > 0 ? [{ name: "기타 이벤트", value: otherMs, color: "var(--subtle)" }] : [])];
  const totalMs = segments.reduce((sum, segment) => sum + segment.value, 0);
  let cursor = 0;
  const gradient = segments.map((segment) => {
    const start = cursor;
    cursor += (segment.value / Math.max(totalMs, 0.001)) * 100;
    return `${segment.color} ${start.toFixed(2)}% ${cursor.toFixed(2)}%`;
  }).join(", ");

  return (
    <section className="widget-breakdown">
      <div className="section-label"><span>원형 차트 · 위젯별 시간 분포</span><small>self duration 기준</small></div>
      {segments.length ? (
        <div className="breakdown-content">
          <div className="donut-chart" style={{ background: `conic-gradient(${gradient})` }} aria-label="위젯별 self duration 원형 차트">
            <div><b>{totalMs.toFixed(1)}ms</b><span>추적 시간</span></div>
          </div>
          <div className="donut-legend">
            {segments.map((segment) => (
              <div className="donut-legend-row" key={segment.name}>
                <i style={{ background: segment.color }} />
                <strong title={segment.name}>{segment.name}</strong>
                <span>{((segment.value / Math.max(totalMs, 0.001)) * 100).toFixed(0)}%</span>
                <small>{segment.value.toFixed(1)}ms</small>
              </div>
            ))}
          </div>
        </div>
      ) : (
        <div className="widget-breakdown-empty">
          <b>위젯별 이벤트가 아직 없습니다</b>
          <p>진단을 시작한 뒤 앱에서 JANK를 다시 재현하면 실제 위젯·레이아웃 이벤트가 이 차트에 표시됩니다.</p>
        </div>
      )}
      <p className="duration-help">각 조각은 프레임 안에서 이벤트가 직접 사용한 시간(self)의 비중입니다. 하위 작업을 포함한 전체 시간과는 다릅니다.</p>
    </section>
  );
}

function SourceLocations({
  events,
  sourceFiles,
  onOpenSourcePicker,
}: {
  events: TimelineEvent[];
  sourceFiles: SourceFile[];
  onOpenSourcePicker: () => void;
}) {
  const locations = useMemo(() => events
    .flatMap((event) => findSourceMatches(event.name, sourceFiles).slice(0, 2).map((match) => ({ eventName: event.name, match })))
    .slice(0, 8), [events, sourceFiles]);

  return (
    <section className="source-locations">
      <div className="section-label"><span>코드 위치 후보</span><small>{sourceFiles.length ? `${sourceFiles.length}개 Dart 파일 검색` : "소스 연결 필요"}</small></div>
      {!sourceFiles.length ? (
        <div className="source-empty">
          <div><b>프로젝트 소스를 연결하면 파일·줄 번호를 찾습니다.</b><p>브라우저에서 선택한 Dart 파일은 업로드하지 않고 이 화면 안에서만 검색합니다.</p></div>
          <button className="button small" type="button" onClick={onOpenSourcePicker}>Dart 소스 연결</button>
        </div>
      ) : locations.length ? (
        <div className="source-location-list">
          {locations.map(({ eventName, match }) => (
            <div className="source-location-row" key={`${eventName}-${match.path}-${match.line}`}>
              <strong title={eventName}>{eventName}</strong>
              <code>{match.path}:{match.line}</code>
              <span>{match.preview || "(빈 줄)"}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="source-empty"><div><b>일치하는 소스 라인을 찾지 못했습니다.</b><p>패키지 내부 위젯이거나 이벤트명이 런타임 이름과 다를 수 있습니다.</p></div><button className="button small" type="button" onClick={onOpenSourcePicker}>소스 다시 선택</button></div>
      )}
      <p className="duration-help">앱 위젯 이벤트와 Dart 클래스 선언이 정확히 일치할 때만 표시합니다. 엔진·프레임워크 이벤트는 소스 후보에서 제외합니다.</p>
    </section>
  );
}

function FrameAnalysisModal({
  frame,
  budget,
  diagnostics,
  metadata,
  sourceFiles,
  onOpenSourcePicker,
  onClose,
}: {
  frame: FrameRecord;
  budget: number;
  diagnostics: boolean;
  metadata: VmMetadata;
  sourceFiles: SourceFile[];
  onOpenSourcePicker: () => void;
  onClose: () => void;
}) {
  const [detailTab, setDetailTab] = useState<"analysis" | "raw">("analysis");
  const [copyStatus, setCopyStatus] = useState("");
  const selectedEvents = useMemo(() => flattenEvents(frame.events), [frame]);
  const causeCandidates = useMemo(() => getCandidateEvents(frame, budget).slice(0, 3), [frame, budget]);
  const eventPreview = useMemo(() => [...selectedEvents].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10), [selectedEvents]);
  const dbEvents = useMemo(() => selectedEvents.filter((event) => isDbTimelineEvent(event.name)), [selectedEvents]);
  const diagnosis = getDiagnosis(frame, budget);
  const classification = classify(frame.uiMs, frame.rasterMs, budget);

  const copyAnalysis = async () => {
    try {
      await copyToClipboard(buildAiAnalysisPrompt(frame, budget, sourceFiles, metadata));
      setCopyStatus("복사됨");
      window.setTimeout(() => setCopyStatus(""), 2200);
    } catch {
      setCopyStatus("복사 실패");
    }
  };

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  return (
    <div className="analysis-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="analysis-modal" role="dialog" aria-modal="true" aria-labelledby="frame-analysis-title">
        <header className="modal-header">
          <div>
            <p className="eyebrow">프레임 상세 분석 · SELECTED FRAME</p>
            <h2 id="frame-analysis-title">프레임 #{frame.frameNumber}</h2>
            <span>{frame.timestamp.toFixed(2)}s · {frame.route}</span>
          </div>
          <div className="modal-header-actions">
            <span className={`classification large ${classification}`}>{typeLabel[classification]}</span>
            <button className="button ai-copy-button" type="button" onClick={copyAnalysis}><Icon>⧉</Icon>{copyStatus || "AI 분석 복사"}</button>
            <button className="modal-close" type="button" onClick={onClose} aria-label="상세 분석 창 닫기">×</button>
          </div>
        </header>

        <div className="modal-body">
          <div className="modal-metrics">
            <div><span>UI THREAD</span><b>{formatMs(frame.uiMs)}</b><small>/{budget.toFixed(2)}ms budget</small><i className={frame.uiMs > budget ? "danger" : ""} style={{ width: `${Math.min((frame.uiMs / Math.max(budget * 2.5, 1)) * 100, 100)}%` }} /></div>
            <div><span>RASTER THREAD</span><b>{formatMs(frame.rasterMs)}</b><small>/{budget.toFixed(2)}ms budget</small><i className={frame.rasterMs > budget ? "danger" : ""} style={{ width: `${Math.min((frame.rasterMs / Math.max(budget * 2.5, 1)) * 100, 100)}%` }} /></div>
            <div><span>FRAME SPAN</span><b>{formatMs(Math.max(frame.uiMs, frame.rasterMs))}</b><small>{Math.max(frame.uiMs, frame.rasterMs) > budget ? "예산 초과" : "예산 이내"}</small></div>
          </div>

          <div className="modal-tabs">
            <button type="button" className={detailTab === "analysis" ? "active" : ""} onClick={() => setDetailTab("analysis")}>자동 분석</button>
            <button type="button" className={detailTab === "raw" ? "active" : ""} onClick={() => setDetailTab("raw")}>원본 이벤트</button>
          </div>

          {detailTab === "analysis" ? (
            <>
              <div className="modal-analysis-grid">
                <WidgetBreakdown frame={frame} budget={budget} />
                <section className="modal-cause-panel">
                  <div className="section-label"><span>가장 의심되는 원인</span><small>self duration 우선</small></div>
                  {causeCandidates.length ? causeCandidates.map((event, index) => (
                    <div className="cause-row" key={event.id}>
                      <b>{index + 1}</b><span><strong title={event.name}>{event.name}</strong><i style={{ width: `${Math.min((event.selfMs / Math.max(causeCandidates[0]?.selfMs ?? 1, 1)) * 100, 100)}%` }} /></span><em>{event.selfMs.toFixed(1)}ms</em><small>{index === 0 ? "HIGH" : "MED"}</small>
                    </div>
                  )) : (
                    <div className="widget-trace-callout">
                      <b>{diagnostics ? "앱 위젯 원인을 특정하지 못했습니다" : "위젯 이름 추적이 꺼져 있습니다"}</b>
                      <p>{diagnostics ? "현재 프레임에는 엔진·프레임워크 이벤트만 있습니다. 이 정보만으로 특정 화면을 추정하지 않습니다." : "FrameTiming에는 UI/Raster 합계만 있습니다. 실제 위젯을 찾으려면 상세 진단을 켜세요."}</p>
                      {!diagnostics && <p>새 녹화에서 Widget Build 진단 모드를 선택하면 위젯별 이벤트를 수집합니다.</p>}
                    </div>
                  )}
                </section>
              </div>

              <SourceLocations events={causeCandidates} sourceFiles={sourceFiles} onOpenSourcePicker={onOpenSourcePicker} />

              {dbEvents.length ? (
                <section className="event-summary modal-events db-timeline-events">
                  <div className="section-label"><span>겹친 DB Timeline</span><small>비동기 wall-clock · {dbEvents.length}개</small></div>
                  <div className="event-summary-list">
                    {dbEvents.map((event) => (
                      <div className="event-summary-row" key={event.id}>
                        <span className="phase-badge database">DB</span>
                        <strong title={event.name}>{event.name}</strong>
                        <span>겹침 {event.durationMs.toFixed(1)}ms</span>
                        <span>상관관계</span>
                      </div>
                    ))}
                  </div>
                  <p className="duration-help">프레임과 실행 시간이 겹친 쿼리입니다. 중첩만으로 JANK 원인이라고 단정하지 않습니다.</p>
                </section>
              ) : null}

              {frame.cpuHotspots?.length ? (
                <section className="event-summary modal-events frame-cpu-samples">
                  <div className="section-label"><span>이 프레임의 UI CPU 샘플</span><small>프레임 시간창 기준</small></div>
                  <div className="event-summary-list">
                    {frame.cpuHotspots.slice(0, 8).map((entry) => (
                      <div className="event-summary-row" key={`${entry.name}-${entry.url}`}>
                        <span className="phase-badge">CPU</span>
                        <strong title={entry.url}>{entry.name}</strong>
                        <span>inclusive {entry.inclusiveSamples}</span>
                        <span>exclusive {entry.exclusiveSamples}</span>
                      </div>
                    ))}
                  </div>
                </section>
              ) : null}

              <section className="hint-card modal-hint-card">
                <div><span>!</span><b>{diagnosis.title}</b><small>자동 분석</small></div>
                <p>{diagnosis.description}</p>
                <ul>{diagnosis.suggestions.map((suggestion) => <li key={suggestion}>{suggestion}</li>)}</ul>
              </section>

              <section className="event-summary modal-events">
                <div className="section-label"><span>프레임 상세 이벤트</span><small>소요 시간 상위 {eventPreview.length}개</small></div>
                <p className="duration-help"><b>전체</b>는 하위 작업을 포함한 시간이고, <b>자체</b>는 해당 이벤트가 직접 사용한 시간입니다.</p>
                <div className="event-summary-list">
                  {eventPreview.map((event) => (
                    <div className="event-summary-row" key={event.id}>
                      <span className={`phase-badge ${isSystemTimelineEvent(event.name) ? "system" : event.phase}`}>{timelineEventOrigin(event.name) === "app" ? event.phase.toUpperCase() : timelineEventOrigin(event.name).toUpperCase()}</span>
                      <strong title={event.name}>{event.name}</strong>
                      <span>전체 {event.durationMs.toFixed(1)}ms</span>
                      <span>자체 {event.selfMs.toFixed(1)}ms</span>
                    </div>
                  ))}
                </div>
                {selectedEvents.length > eventPreview.length && <p className="event-more">나머지 {selectedEvents.length - eventPreview.length}개 이벤트는 원본 이벤트 탭에서 확인할 수 있습니다.</p>}
              </section>
            </>
          ) : (
            <pre className="raw-event modal-raw-event">{JSON.stringify(frame, null, 2)}</pre>
          )}
        </div>
      </section>
    </div>
  );
}

function ComparisonRow({
  label,
  before,
  after,
  unit,
}: {
  label: string;
  before: number;
  after: number;
  unit: "ms" | "%" | "개";
}) {
  const delta = after - before;
  const deltaText = `${delta > 0 ? "+" : ""}${delta.toFixed(unit === "개" ? 0 : 1)}${unit === "%" ? "%p" : unit}`;
  return (
    <div className="comparison-row">
      <strong>{label}</strong>
      <span>{before.toFixed(unit === "개" ? 0 : 1)}{unit}</span>
      <span>{after.toFixed(unit === "개" ? 0 : 1)}{unit}</span>
      <b className={delta < 0 ? "better" : delta > 0 ? "worse" : "same"}>{deltaText}</b>
    </div>
  );
}

function SessionComparisonModal({
  baseline,
  currentFrames,
  onClose,
}: {
  baseline: BaselineSession;
  currentFrames: FrameRecord[];
  onClose: () => void;
}) {
  const budget = baseline.budget;
  const before = useMemo(() => summarizeFrames(baseline.frames, budget), [baseline.frames, budget]);
  const after = useMemo(() => summarizeFrames(currentFrames, budget), [currentFrames, budget]);
  const improved = after.jankRate < before.jankRate;

  useEffect(() => {
    const previousOverflow = document.body.style.overflow;
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key === "Escape") onClose();
    };
    document.body.style.overflow = "hidden";
    window.addEventListener("keydown", handleKeyDown);
    return () => {
      document.body.style.overflow = previousOverflow;
      window.removeEventListener("keydown", handleKeyDown);
    };
  }, [onClose]);

  return (
    <div className="analysis-modal-backdrop" role="presentation" onMouseDown={(event) => { if (event.target === event.currentTarget) onClose(); }}>
      <section className="analysis-modal comparison-modal" role="dialog" aria-modal="true" aria-labelledby="comparison-title">
        <header className="modal-header">
          <div>
            <p className="eyebrow">BEFORE / AFTER · SESSION COMPARISON</p>
            <h2 id="comparison-title">개선 전·후 비교</h2>
            <span>기준선 저장 시점 {baseline.createdAt} · 동일 예산 {budget.toFixed(2)}ms</span>
          </div>
          <button className="modal-close" type="button" onClick={onClose} aria-label="비교 창 닫기">×</button>
        </header>
        <div className="modal-body comparison-body">
          <div className={`comparison-summary ${improved ? "improved" : "needs-work"}`}>
            <b>{improved ? "JANK 비율이 줄었습니다." : "아직 개선 여부를 확인해야 합니다."}</b>
            <span>같은 화면과 같은 조작 시나리오로 수집한 세션일수록 이 비교가 의미 있습니다.</span>
          </div>
          <div className="comparison-table">
            <div className="comparison-row comparison-heading"><strong>지표</strong><span>개선 전</span><span>개선 후</span><span>변화</span></div>
            <ComparisonRow label="JANK rate" before={before.jankRate} after={after.jankRate} unit="%" />
            <ComparisonRow label="Max frame" before={before.max} after={after.max} unit="ms" />
            <ComparisonRow label="P95 frame" before={before.p95} after={after.p95} unit="ms" />
            <ComparisonRow label="P99 frame" before={before.p99} after={after.p99} unit="ms" />
            <ComparisonRow label="JANK frames" before={before.jankCount} after={after.jankCount} unit="개" />
            <div className="comparison-row comparison-sample"><strong>수집 프레임</strong><span>{baseline.frames.length}개</span><span>{currentFrames.length}개</span><small>프레임 수가 다르면 JANK rate를 우선 비교하세요.</small></div>
          </div>
          <div className="comparison-guide">
            <b>권장 비교 순서</b>
            <ol><li>개선 전 상태에서 한 가지 시나리오만 재현하고 기준선을 저장합니다.</li><li>코드를 수정한 뒤 앱을 완전히 재시작하고 같은 시나리오를 반복합니다.</li><li>JANK rate와 P95가 함께 내려갔는지 확인하고, 특정 프레임의 원인 후보도 다시 비교합니다.</li></ol>
          </div>
        </div>
      </section>
    </div>
  );
}

function MeasurementControls({
  connectionStatus,
  status,
  scenario,
  captureMode,
  frameCount,
  elapsedMs,
  onScenarioChange,
  onCaptureModeChange,
  onStart,
  onStop,
}: {
  connectionStatus: ConnectionStatus;
  status: MeasurementStatus;
  scenario: string;
  captureMode: CaptureMode;
  frameCount: number;
  elapsedMs: number;
  onScenarioChange: (value: string) => void;
  onCaptureModeChange: (value: CaptureMode) => void;
  onStart: () => void;
  onStop: () => void;
}) {
  const isRecording = status === "recording";
  const isProcessing = status === "preparing" || status === "processing";
  return (
    <div className={`measurement-controls ${isRecording ? "recording" : ""}`}>
      <label>
        <span>측정 시나리오</span>
        <input
          value={scenario}
          onChange={(event) => onScenarioChange(event.target.value)}
          placeholder="예: HomeScreen에서 페이지 조회"
          disabled={isRecording || isProcessing}
        />
      </label>
      <label>
        <span>녹화 모드</span>
        <select value={captureMode} onChange={(event) => onCaptureModeChange(event.target.value as CaptureMode)} disabled={isRecording || isProcessing}>
          <option value="measure">실성능 측정</option>
          <option value="build">Widget Build 진단</option>
          <option value="layout">Layout 진단</option>
          <option value="paint">Paint/Raster 진단</option>
        </select>
      </label>
      <div className="measurement-action">
        {isRecording ? (
          <button type="button" className="button recording-stop" onClick={onStop}><Icon>■</Icon>녹화 종료</button>
        ) : (
          <button type="button" className="button primary" onClick={onStart} disabled={connectionStatus !== "listening" || isProcessing}>
            <Icon>●</Icon>{status === "preparing" ? "측정 준비 중…" : status === "processing" ? "분석 정리 중…" : "측정 시작"}
          </button>
        )}
        <small>{isRecording ? `${formatElapsed(elapsedMs)} · ${frameCount} frames` : status === "completed" ? `${frameCount} frames 분석 완료` : "시작 이후 프레임만 저장합니다."}</small>
      </div>
    </div>
  );
}

export default function Home() {
  const [frames, setFrames] = useState<FrameRecord[]>([]);
  const [selectedFrameNumber, setSelectedFrameNumber] = useState(0);
  const [modalFrameNumber, setModalFrameNumber] = useState<number | null>(null);
  const [budget, setBudget] = useState(16.67);
  const [filters, setFilters] = useState<Set<JankType>>(new Set(["ui", "raster", "both"]));
  const [shaderOnly, setShaderOnly] = useState(false);
  const [paused, setPaused] = useState(false);
  const [diagnostics, setDiagnostics] = useState(false);
  const [captureMode, setCaptureMode] = useState<CaptureMode>("measure");
  const [measurementStatus, setMeasurementStatus] = useState<MeasurementStatus>("idle");
  const [measurementSession, setMeasurementSession] = useState<MeasurementSession | null>(null);
  const [measurementScenario, setMeasurementScenario] = useState("");
  const [recordingElapsedMs, setRecordingElapsedMs] = useState(0);
  const [cpuHotspots, setCpuHotspots] = useState<CpuHotspot[]>([]);
  const [timelineEventCount, setTimelineEventCount] = useState(0);
  const [timelineTruncated, setTimelineTruncated] = useState(false);
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>("disconnected");
  const [connectionError, setConnectionError] = useState("");
  const [vmServiceUri, setVmServiceUri] = useState("");
  const [vmMetadata, setVmMetadata] = useState<VmMetadata>({ app: "연결 전", device: "연결 전", runtime: "—" });
  const [sessionSource, setSessionSource] = useState<"idle" | "live" | "import">("idle");
  const [theme, setTheme] = useState<Theme>("light");
  const [showFrameModal, setShowFrameModal] = useState(false);
  const [widgetOnly, setWidgetOnly] = useState(false);
  const [sourceFiles, setSourceFiles] = useState<SourceFile[]>([]);
  const [sourceStatus, setSourceStatus] = useState<SourceStatus>("idle");
  const [sourceProgress, setSourceProgress] = useState({ loaded: 0, total: 0 });
  const [baselineSession, setBaselineSession] = useState<BaselineSession | null>(null);
  const [showComparison, setShowComparison] = useState(false);
  const [toast, setToast] = useState("");
  const fileInput = useRef<HTMLInputElement>(null);
  const sourceDirectoryInput = useRef<HTMLInputElement>(null);
  const socketRef = useRef<WebSocket | null>(null);
  const rpcIdRef = useRef(0);
  const frameNumberRef = useRef(1);
  const pausedRef = useRef(false);
  const diagnosticsRef = useRef(false);
  const recordingRef = useRef(false);
  const budgetRef = useRef(16.67);
  const liveFrameReceivedRef = useRef(false);
  const framesRef = useRef<FrameRecord[]>([]);
  const frameWindowsRef = useRef(new Map<number, { startUs: number; elapsedUs: number }>());
  const timelineEventBlocksRef = useRef<unknown[][]>([]);
  const timelineEventCountRef = useRef(0);
  const timelineTruncatedRef = useRef(false);
  const themeReadyRef = useRef(false);
  const isolateIdRef = useRef("");
  const rpcRef = useRef<((method: string, params?: JsonMap) => Promise<JsonMap>) | null>(null);
  const pendingRpcRef = useRef(new Map<number, {
    resolve: (value: JsonMap) => void;
    reject: (reason: Error) => void;
  }>());

  const selectedFrame = useMemo(
    () => frames.find((frame) => frame.frameNumber === selectedFrameNumber) ?? frames[frames.length - 1],
    [frames, selectedFrameNumber],
  );
  const modalFrame = useMemo(
    () => modalFrameNumber === null ? undefined : frames.find((frame) => frame.frameNumber === modalFrameNumber),
    [frames, modalFrameNumber],
  );

  const analyzedFrames = useMemo(
    () => frames.map((frame) => ({ ...frame, type: classify(frame.uiMs, frame.rasterMs, budget) })),
    [frames, budget],
  );

  const jankFrames = useMemo(
    () => analyzedFrames
      .filter((frame) => frame.type !== "smooth" && filters.has(frame.type) && (!shaderOnly || frame.shader) && (!widgetOnly || getCandidateEvents(frame, budget).some((event) => event.selfMs > 0.01)))
      .sort((a, b) => Math.max(b.uiMs, b.rasterMs) - Math.max(a.uiMs, a.rasterMs)),
    [analyzedFrames, budget, filters, shaderOnly, widgetOnly],
  );
  const visibleFrames = useMemo(
    () => widgetOnly
      ? analyzedFrames.filter((frame) => getCandidateEvents(frame, budget).some((event) => event.selfMs > 0.01))
      : analyzedFrames,
    [analyzedFrames, budget, widgetOnly],
  );
  const chartLabels = useMemo(() => {
    if (!visibleFrames.length) return [];
    return [0, .25, .5, .75, 1].map((ratio) => {
      const frame = visibleFrames[Math.min(visibleFrames.length - 1, Math.round((visibleFrames.length - 1) * ratio))];
      return `${frame.timestamp.toFixed(1)}s`;
    });
  }, [visibleFrames]);

  const stats = useMemo(() => {
    return summarizeFrames(frames, budget);
  }, [frames, budget]);
  const measurementBusy = measurementStatus === "preparing" || measurementStatus === "recording" || measurementStatus === "processing";

  useEffect(() => {
    const animationFrame = window.requestAnimationFrame(() => {
      const savedTheme = window.localStorage.getItem("jank-dashboard-theme");
      const nextTheme: Theme = savedTheme === "light" || savedTheme === "dark"
        ? savedTheme
        : window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light";
      themeReadyRef.current = true;
      setTheme(nextTheme);
      document.documentElement.dataset.theme = nextTheme;
      document.documentElement.style.colorScheme = nextTheme;
    });
    return () => window.cancelAnimationFrame(animationFrame);
  }, []);

  useEffect(() => {
    if (!themeReadyRef.current) return;
    document.documentElement.dataset.theme = theme;
    document.documentElement.style.colorScheme = theme;
    window.localStorage.setItem("jank-dashboard-theme", theme);
  }, [theme]);

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    diagnosticsRef.current = diagnostics;
  }, [diagnostics]);

  useEffect(() => {
    budgetRef.current = budget;
  }, [budget]);

  useEffect(() => {
    if (measurementStatus !== "recording" || !measurementSession) return;
    const startedAtMs = new Date(measurementSession.startedAt).getTime();
    const updateElapsed = () => setRecordingElapsedMs(Date.now() - startedAtMs);
    updateElapsed();
    const interval = window.setInterval(updateElapsed, 250);
    return () => window.clearInterval(interval);
  }, [measurementSession, measurementStatus]);

  useEffect(() => () => socketRef.current?.close(), []);

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(""), 2400);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const disconnectVmService = useCallback(async () => {
    recordingRef.current = false;
    const rpc = rpcRef.current;
    const isolateId = isolateIdRef.current;
    if (rpc && isolateId && diagnosticsRef.current) {
      await Promise.allSettled([
        rpc("ext.flutter.profileWidgetBuilds", { isolateId, enabled: "false" }),
        rpc("ext.flutter.profileRenderObjectLayouts", { isolateId, enabled: "false" }),
        rpc("ext.flutter.profileRenderObjectPaints", { isolateId, enabled: "false" }),
      ]);
    }
    socketRef.current?.close();
    socketRef.current = null;
    pendingRpcRef.current.forEach(({ reject }) => reject(new Error("VM Service 연결이 종료되었습니다.")));
    pendingRpcRef.current.clear();
    rpcRef.current = null;
    isolateIdRef.current = "";
    diagnosticsRef.current = false;
    setDiagnostics(false);
    setMeasurementStatus((current) => current === "preparing" || current === "recording" || current === "processing"
      ? framesRef.current.length ? "completed" : "idle"
      : current);
    setMeasurementSession((current) => current && !current.endedAt ? {
      ...current,
      endedAt: new Date().toISOString(),
      timelineEventCount: timelineEventCountRef.current,
      timelineTruncated: timelineTruncatedRef.current,
    } : current);
    setConnectionStatus("disconnected");
  }, []);

  const connectVmService = useCallback(() => {
    let webSocketUrl: string;
    try {
      webSocketUrl = normalizeVmServiceUrl(vmServiceUri);
    } catch (error) {
      setConnectionError(error instanceof Error ? error.message : "URL을 확인하세요.");
      setConnectionStatus("error");
      return;
    }

    socketRef.current?.close();
    setConnectionError("");
    setConnectionStatus("connecting");
    diagnosticsRef.current = false;
    setDiagnostics(false);
    liveFrameReceivedRef.current = false;
    recordingRef.current = false;
    const socket = new WebSocket(webSocketUrl);
    socketRef.current = socket;

    const rpc = (method: string, params: JsonMap = {}) => new Promise<JsonMap>((resolve, reject) => {
      const id = ++rpcIdRef.current;
      pendingRpcRef.current.set(id, { resolve, reject });
      socket.send(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    });
    rpcRef.current = rpc;

    const appendFrame = (frame: FrameRecord) => {
      setFrames((current) => {
        const next = liveFrameReceivedRef.current ? [...current, frame] : [frame];
        liveFrameReceivedRef.current = true;
        framesRef.current = next.slice(-MAX_SESSION_FRAMES);
        return framesRef.current;
      });
      setSelectedFrameNumber(frame.frameNumber);
      setSessionSource("live");
    };

    socket.addEventListener("message", (message) => {
      try {
        const payload = readObject(JSON.parse(String(message.data)));
        const id = readNumber(payload.id);
        if (id && pendingRpcRef.current.has(id)) {
          const pending = pendingRpcRef.current.get(id)!;
          pendingRpcRef.current.delete(id);
          if (payload.error) pending.reject(new Error(String(readObject(payload.error).message ?? "VM Service 요청 실패")));
          else pending.resolve(readObject(payload.result));
          return;
        }

        if (payload.method !== "streamNotify" || pausedRef.current || !recordingRef.current) return;
        const params = readObject(payload.params);
        const event = readObject(params.event);
        if (params.streamId === "Timeline") {
          if (event.kind !== "TimelineEvents" || !Array.isArray(event.timelineEvents)) return;
          const remaining = MAX_LIVE_TIMELINE_EVENTS - timelineEventCountRef.current;
          if (remaining <= 0) {
            if (!timelineTruncatedRef.current) {
              timelineTruncatedRef.current = true;
              setTimelineTruncated(true);
            }
            return;
          }
          const nextEvents = event.timelineEvents.slice(0, remaining);
          if (nextEvents.length) timelineEventBlocksRef.current.push(nextEvents);
          timelineEventCountRef.current += nextEvents.length;
          setTimelineEventCount(timelineEventCountRef.current);
          if (nextEvents.length < event.timelineEvents.length) {
            timelineTruncatedRef.current = true;
            setTimelineTruncated(true);
          }
          return;
        }
        if (params.streamId !== "Extension") return;
        if (event.extensionKind !== "Flutter.Frame") return;
        const frameData = readObject(event.extensionData);
        const frame = flutterFrameToRecord(frameData, frameNumberRef.current++);
        if (!frame) return;
        frameWindowsRef.current.set(frame.frameNumber, {
          startUs: readNumber(frameData.startTime),
          elapsedUs: readNumber(frameData.elapsed),
        });
        appendFrame(frame);
      } catch {
        // Unknown VM event schemas are ignored while the stream remains active.
      }
    });

    socket.addEventListener("open", async () => {
      try {
        const vm = await rpc("getVM");
        const isolateRefs = Array.isArray(vm.isolates) ? vm.isolates.map(readObject) : [];
        const firstIsolateId = String(isolateRefs[0]?.id ?? "");
        isolateIdRef.current = firstIsolateId;
        const isolate = firstIsolateId ? await rpc("getIsolate", { isolateId: firstIsolateId }) : {};
        const rootLib = readObject(isolate.rootLib);
        const rootUri = String(rootLib.uri ?? "");
        const packageMatch = rootUri.match(/^package:([^/]+)/);
        const appName = packageMatch?.[1] ?? String(isolate.name ?? isolateRefs[0]?.name ?? "Flutter app");
        const device = [vm.operatingSystem, vm.targetCPU].filter(Boolean).join(" · ") || "VM Service target";
        const runtime = String(vm.version ?? "Dart VM").split(" (")[0];

        setVmMetadata({ app: appName, device, runtime });
        // Timeline 스트림은 여기(연결 시점)가 아니라 녹화 시작 시에만 구독한다.
        // 연결만 해둔 대기 상태에서도 VM이 초당 수천 개의 이벤트를 직렬화·전송하는
        // 상시 부하를 앱에 주지 않기 위함. Extension(Flutter.Frame)은 저용량이라 유지한다.
        await rpc("streamListen", { streamId: "Extension" });
        await Promise.allSettled([
          rpc("ext.flutter.profileWidgetBuilds", { isolateId: firstIsolateId, enabled: "false" }),
          rpc("ext.flutter.profileRenderObjectLayouts", { isolateId: firstIsolateId, enabled: "false" }),
          rpc("ext.flutter.profileRenderObjectPaints", { isolateId: firstIsolateId, enabled: "false" }),
        ]);
        diagnosticsRef.current = false;
        setDiagnostics(false);
        setConnectionStatus("listening");
        setToast("연결했습니다. 시나리오를 준비한 뒤 측정을 시작하세요.");
      } catch (error) {
        setConnectionError(error instanceof Error ? error.message : "Flutter 프레임 스트림을 시작하지 못했습니다.");
        setConnectionStatus("error");
        socket.close();
      }
    });

    socket.addEventListener("error", () => {
      setConnectionError("VM Service에 연결하지 못했습니다. URL과 앱 실행 상태를 확인하세요.");
      setConnectionStatus("error");
    });

    socket.addEventListener("close", () => {
      if (socketRef.current !== socket) return;
      recordingRef.current = false;
      pendingRpcRef.current.forEach(({ reject }) => reject(new Error("VM Service 연결이 종료되었습니다.")));
      pendingRpcRef.current.clear();
      rpcRef.current = null;
      isolateIdRef.current = "";
      diagnosticsRef.current = false;
      setDiagnostics(false);
      setMeasurementStatus((current) => current === "preparing" || current === "recording" || current === "processing"
        ? framesRef.current.length ? "completed" : "idle"
        : current);
      setMeasurementSession((current) => current && !current.endedAt ? {
        ...current,
        endedAt: new Date().toISOString(),
        timelineEventCount: timelineEventCountRef.current,
        timelineTruncated: timelineTruncatedRef.current,
      } : current);
      setConnectionStatus((current) => current === "error" ? "error" : "disconnected");
      socketRef.current = null;
    });
  }, [vmServiceUri]);

  const startMeasurement = useCallback(async () => {
    const rpc = rpcRef.current;
    if (!rpc || connectionStatus !== "listening") {
      setToast("먼저 실행 중인 Flutter 앱을 연결하세요.");
      return;
    }
    setMeasurementStatus("preparing");

    let isolateId = isolateIdRef.current;
    try {
      // 연결 이후 앱이 재시작(콜드스타트)됐거나 연결 시점에 isolate가 아직 준비되지 않았으면
      // 기존 참조가 무효라 진단 플래그 적용과 CPU 샘플 수집이 조용히 실패한다.
      // 측정 시작 시점의 isolate를 다시 조회해 사용한다.
      const vm = await rpc("getVM");
      const isolateRefs = Array.isArray(vm.isolates) ? vm.isolates.map(readObject) : [];
      const freshIsolateId = String(isolateRefs[0]?.id ?? "");
      if (freshIsolateId) {
        isolateId = freshIsolateId;
        isolateIdRef.current = freshIsolateId;
      }
      if (!isolateId) {
        throw new Error("Flutter isolate를 찾지 못했습니다. 앱이 실행 중인지 확인한 뒤 다시 시도하세요.");
      }
      await Promise.allSettled([
        rpc("ext.flutter.profileWidgetBuilds", { isolateId, enabled: "false" }),
        rpc("ext.flutter.profileRenderObjectLayouts", { isolateId, enabled: "false" }),
        rpc("ext.flutter.profileRenderObjectPaints", { isolateId, enabled: "false" }),
      ]);
      if (isDiagnosticCaptureMode(captureMode)) {
        const tracingRequests: Promise<JsonMap>[] = [];
        if (captureMode === "build" || captureMode === "diagnose") tracingRequests.push(rpc("ext.flutter.profileWidgetBuilds", { isolateId, enabled: "true" }));
        if (captureMode === "layout" || captureMode === "diagnose") tracingRequests.push(rpc("ext.flutter.profileRenderObjectLayouts", { isolateId, enabled: "true" }));
        if (captureMode === "paint" || captureMode === "diagnose") tracingRequests.push(rpc("ext.flutter.profileRenderObjectPaints", { isolateId, enabled: "true" }));
        await Promise.all(tracingRequests);
        diagnosticsRef.current = true;
        setDiagnostics(true);
      } else {
        diagnosticsRef.current = false;
        setDiagnostics(false);
      }
      await Promise.allSettled([
        rpc("clearVMTimeline"),
        rpc("clearCpuSamples", { isolateId }),
      ]);
      // Timeline 스트림은 녹화 구간에만 구독한다. 이미 구독된 상태(직전 종료 시 해제 실패 등)면
      // 오류가 나도 무방하다 — 종료 시점의 getVMTimeline 스냅샷 병합이 이벤트를 복구한다.
      await Promise.allSettled([rpc("streamListen", { streamId: "Timeline" })]);
    } catch (error) {
      await Promise.allSettled([
        rpc("ext.flutter.profileWidgetBuilds", { isolateId, enabled: "false" }),
        rpc("ext.flutter.profileRenderObjectLayouts", { isolateId, enabled: "false" }),
        rpc("ext.flutter.profileRenderObjectPaints", { isolateId, enabled: "false" }),
      ]);
      diagnosticsRef.current = false;
      setDiagnostics(false);
      setMeasurementStatus(framesRef.current.length ? "completed" : "idle");
      setToast(error instanceof Error ? error.message : "이 Flutter 버전에서는 정밀 진단을 시작할 수 없습니다.");
      return;
    }

    const startedAt = new Date().toISOString();
    const session: MeasurementSession = {
      id: `measurement-${startedAt}`,
      scenario: measurementScenario.trim() || "이름 없는 시나리오",
      captureMode,
      startedAt,
    };
    framesRef.current = [];
    frameWindowsRef.current.clear();
    timelineEventBlocksRef.current = [];
    timelineEventCountRef.current = 0;
    timelineTruncatedRef.current = false;
    liveFrameReceivedRef.current = false;
    recordingRef.current = true;
    pausedRef.current = false;
    setPaused(false);
    setFrames([]);
    setSelectedFrameNumber(0);
    setModalFrameNumber(null);
    setShowFrameModal(false);
    setShowComparison(false);
    setCpuHotspots([]);
    setTimelineEventCount(0);
    setTimelineTruncated(false);
    setRecordingElapsedMs(0);
    setMeasurementSession(session);
    setMeasurementStatus("recording");
    setSessionSource("live");
    setToast(isDiagnosticCaptureMode(captureMode)
      ? `${captureModeLabel(captureMode)} 녹화를 시작했습니다. 같은 시나리오를 재현하세요.`
      : "실성능 측정을 시작했습니다. 지금부터의 프레임만 저장합니다.");
  }, [captureMode, connectionStatus, measurementScenario]);

  const stopMeasurement = useCallback(async () => {
    if (!recordingRef.current) return;
    recordingRef.current = false;
    setMeasurementStatus("processing");

    const rpc = rpcRef.current;
    // 녹화 종료와 함께 Timeline 스트리밍도 해제해 대기 상태의 앱을 조용하게 유지한다.
    if (rpc) await Promise.allSettled([rpc("streamCancel", { streamId: "Timeline" })]);
    const isolateId = isolateIdRef.current;
    const capturedFrames = framesRef.current;
    const windows = [...frameWindowsRef.current.values()].filter((window) => window.startUs > 0 && window.elapsedUs > 0);
    const timeOriginMicros = windows.length ? Math.min(...windows.map((window) => window.startUs)) : 0;
    const timeEndMicros = windows.length ? Math.max(...windows.map((window) => window.startUs + window.elapsedUs)) : 0;

    let enrichedFrames = capturedFrames;
    let nextCpuHotspots: CpuHotspot[] = [];
    let cpuPayload: JsonMap = {};
    let timelineSnapshot: unknown[] = [];
    if (rpc) {
      const [timelineResult, cpuResult] = await Promise.allSettled([
        rpc("getVMTimeline"),
        isolateId && timeOriginMicros > 0 && timeEndMicros > timeOriginMicros
          ? rpc("getCpuSamples", {
            isolateId,
            timeOriginMicros,
            timeExtentMicros: timeEndMicros - timeOriginMicros,
          })
          : Promise.resolve({}),
      ]);

      if (timelineResult.status === "fulfilled" && Array.isArray(timelineResult.value.traceEvents)) timelineSnapshot = timelineResult.value.traceEvents;
      if (cpuResult.status === "fulfilled") {
        cpuPayload = cpuResult.value;
        nextCpuHotspots = extractCpuHotspots(cpuPayload);
      }

      if (diagnosticsRef.current && isolateId) {
        await Promise.allSettled([
          rpc("ext.flutter.profileWidgetBuilds", { isolateId, enabled: "false" }),
          rpc("ext.flutter.profileRenderObjectLayouts", { isolateId, enabled: "false" }),
          rpc("ext.flutter.profileRenderObjectPaints", { isolateId, enabled: "false" }),
        ]);
      }
    }

    const mergedTimelineEvents = mergeTimelineEventBatches([...timelineEventBlocksRef.current, timelineSnapshot]);
    const timelineIndex = createTimelineIndex(mergedTimelineEvents);
    const jankWindows = capturedFrames.flatMap((frame) => {
      if (classify(frame.uiMs, frame.rasterMs, budgetRef.current) === "smooth") return [];
      const window = frameWindowsRef.current.get(frame.frameNumber);
      return window?.startUs && window.elapsedUs
        ? [{ frameNumber: frame.frameNumber, startUs: window.startUs, endUs: window.startUs + window.elapsedUs }]
        : [];
    });
    const dbTimeline = summarizeDbTimeline(timelineIndex, jankWindows);
    enrichedFrames = capturedFrames.map((frame) => {
      if (frame.uiMs <= budgetRef.current && frame.rasterMs <= budgetRef.current) return frame;
      const window = frameWindowsRef.current.get(frame.frameNumber);
      if (!window?.startUs || !window.elapsedUs) return frame;
      const detailedEvents = extractFrameTimelineEventsFromIndex(timelineIndex, window.startUs, window.elapsedUs);
      const perFrameCpuProfile = extractCpuWindowProfile(cpuPayload, window.startUs, window.startUs + window.elapsedUs);
      if (!detailedEvents.length && !perFrameCpuProfile.hotspots.length && !perFrameCpuProfile.stacks.length) return frame;
      const detailedFrame = {
        ...frame,
        events: detailedEvents.length ? detailedEvents : frame.events,
        cpuHotspots: perFrameCpuProfile.hotspots,
        cpuStacks: perFrameCpuProfile.stacks,
      };
      const primaryCandidate = getCandidateEvents(detailedFrame, budgetRef.current)[0];
      return {
        ...detailedFrame,
        candidate: primaryCandidate?.name ?? "앱 위젯 원인 미확인",
      };
    });
    const detailedJankCount = enrichedFrames.filter((frame) => classify(frame.uiMs, frame.rasterMs, budgetRef.current) !== "smooth" && hasDetailedTimeline(frame)).length;

    diagnosticsRef.current = false;
    setDiagnostics(false);
    framesRef.current = enrichedFrames;
    setFrames(enrichedFrames);
    setCpuHotspots(nextCpuHotspots);
    setTimelineEventCount(mergedTimelineEvents.length);
    setTimelineTruncated(timelineTruncatedRef.current);
    setSelectedFrameNumber(enrichedFrames[enrichedFrames.length - 1]?.frameNumber ?? 0);
    setMeasurementSession((current) => current ? {
      ...current,
      endedAt: new Date().toISOString(),
      timelineEventCount: mergedTimelineEvents.length,
      timelineTruncated: timelineTruncatedRef.current,
      detailedJankCount,
      dbTimeline,
    } : current);
    setMeasurementStatus("completed");
    setToast(enrichedFrames.length
      ? `${enrichedFrames.length}개 프레임의 녹화를 종료하고 Timeline · CPU 분석을 정리했습니다.`
      : "녹화 구간에 수집된 프레임이 없습니다. 앱을 조작한 뒤 다시 측정하세요.");
  }, []);

  const toggleFilter = (type: JankType) => {
    setFilters((current) => {
      const next = new Set(current);
      if (next.has(type)) next.delete(type);
      else next.add(type);
      return next;
    });
  };

  const openSourcePicker = () => {
    const input = sourceDirectoryInput.current;
    if (!input || sourceStatus === "loading") return;
    input.setAttribute("webkitdirectory", "");
    input.setAttribute("directory", "");
    input.click();
  };

  const importSourceFiles = async (event: ChangeEvent<HTMLInputElement>) => {
    const dartFiles = Array.from(event.target.files ?? []).filter((file) => file.name.endsWith(".dart"));
    if (!dartFiles.length) {
      if (event.target.files?.length) {
        setSourceStatus("error");
        setToast("Dart 파일이 있는 프로젝트 폴더를 선택하세요.");
      }
      event.target.value = "";
      return;
    }
    setSourceStatus("loading");
    setSourceProgress({ loaded: 0, total: dartFiles.length });
    try {
      let loaded = 0;
      const loadedFiles = await Promise.all(dartFiles.map(async (file) => {
        const text = await file.text();
        loaded += 1;
        setSourceProgress({ loaded, total: dartFiles.length });
        return {
          path: (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
          text,
        };
      }));
      setSourceFiles(loadedFiles);
      setSourceStatus("ready");
      setToast(`${loadedFiles.length}개 Dart 파일을 로컬에서 연결했습니다.`);
    } catch {
      setSourceStatus("error");
      setToast("Dart 소스를 읽지 못했습니다. 폴더를 다시 선택하세요.");
    } finally {
      event.target.value = "";
    }
  };

  const saveBaseline = () => {
    if (!frames.length) {
      setToast("기준선으로 저장할 프레임이 없습니다.");
      return;
    }
    if (isDiagnosticCaptureMode(measurementSession?.captureMode)) {
      setToast("정밀 진단 세션은 추적 오버헤드가 있어 기준선으로 저장할 수 없습니다.");
      return;
    }
    setBaselineSession({ createdAt: new Date().toISOString(), budget, frames });
    setToast(`${frames.length}개 프레임을 개선 전 기준선으로 저장했습니다.`);
  };

  const exportSession = () => {
    const payload = {
      metadata: {
        sessionId: `local-${new Date().toISOString()}`,
        app: vmMetadata.app,
        device: vmMetadata.device,
        runtime: vmMetadata.runtime,
        mode: "profile",
        source: sessionSource,
        frameBudgetMs: budget,
        tracingEnabled: isDiagnosticCaptureMode(measurementSession?.captureMode),
      },
      measurement: measurementSession,
      cpuHotspots,
      frames,
      baseline: baselineSession,
    };
    const blob = new Blob([JSON.stringify(payload, null, 2)], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const anchor = document.createElement("a");
    anchor.href = url;
    anchor.download = "jank-session-local-2026-08-11.json";
    anchor.click();
    URL.revokeObjectURL(url);
    setToast("세션 JSON을 내보냈습니다.");
  };

  const importSession = async (event: ChangeEvent<HTMLInputElement>) => {
    const file = event.target.files?.[0];
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text()) as { frames?: FrameRecord[]; baseline?: BaselineSession | null; measurement?: MeasurementSession | null; cpuHotspots?: CpuHotspot[] } | FrameRecord[];
      const imported = Array.isArray(parsed) ? parsed : parsed.frames;
      if (!Array.isArray(imported) || imported.length === 0) throw new Error("invalid frames");
      framesRef.current = imported;
      setFrames(imported);
      if (!Array.isArray(parsed) && parsed.baseline?.frames?.length) setBaselineSession(parsed.baseline);
      if (!Array.isArray(parsed)) {
        setMeasurementSession(parsed.measurement ?? null);
        setMeasurementScenario(parsed.measurement?.scenario ?? "");
        setCaptureMode(parsed.measurement?.captureMode === "diagnose" ? "build" : parsed.measurement?.captureMode ?? "measure");
        setCpuHotspots(Array.isArray(parsed.cpuHotspots) ? parsed.cpuHotspots : []);
        setTimelineEventCount(parsed.measurement?.timelineEventCount ?? 0);
        setTimelineTruncated(parsed.measurement?.timelineTruncated ?? false);
      }
      setSelectedFrameNumber(imported[imported.length - 1].frameNumber);
      setMeasurementStatus("completed");
      setSessionSource("import");
      setToast(`${imported.length}개 프레임${!Array.isArray(parsed) && parsed.baseline?.frames?.length ? "과 기준선" : ""}을 불러왔습니다.`);
    } catch {
      setToast("지원하지 않는 세션 JSON입니다.");
    } finally {
      event.target.value = "";
    }
  };

  const clearFrames = () => {
    const clearedFrameCount = frames.length;
    recordingRef.current = false;
    framesRef.current = [];
    frameWindowsRef.current.clear();
    timelineEventBlocksRef.current = [];
    timelineEventCountRef.current = 0;
    timelineTruncatedRef.current = false;
    setFrames([]);
    setSelectedFrameNumber(0);
    setModalFrameNumber(null);
    setShowFrameModal(false);
    setShowComparison(false);
    setMeasurementStatus("idle");
    setMeasurementSession(null);
    setCpuHotspots([]);
    setTimelineEventCount(0);
    setTimelineTruncated(false);
    setRecordingElapsedMs(0);
    liveFrameReceivedRef.current = false;
    setSessionSource(connectionStatus === "listening" ? "live" : "idle");
    setToast(`누적된 ${clearedFrameCount}개 프레임을 모두 비웠습니다.`);
  };

  const copySessionAnalysis = async () => {
    if (!frames.length || measurementBusy) {
      setToast("녹화를 종료한 뒤 세션 분석을 복사하세요.");
      return;
    }
    try {
      await copyToClipboard(buildSessionAnalysisPrompt(frames, budget, sourceFiles, vmMetadata, measurementSession, cpuHotspots));
      setToast("녹화 세션 종합 분석 내용을 복사했습니다.");
    } catch (error) {
      setToast(error instanceof Error ? error.message : "세션 분석을 복사하지 못했습니다.");
    }
  };

  const selectFrame = (frame: FrameRecord) => {
    setSelectedFrameNumber(frame.frameNumber);
    setModalFrameNumber(frame.frameNumber);
    setShowFrameModal(true);
  };

  if (!selectedFrame) {
    return (
      <main className="empty-state">
        <ProductMark />
        <h1>{connectionStatus === "listening" ? measurementStatus === "recording" ? "측정 중입니다" : "측정을 시작하세요" : "Flutter 앱을 연결하세요"}</h1>
        <p>{connectionStatus === "listening" ? measurementStatus === "recording" ? "지금 문제 동작을 재현한 뒤 녹화를 종료하세요." : "연결만으로는 프레임을 저장하지 않습니다. 시나리오를 정하고 수동으로 시작하세요." : "연결 전에는 성능 데이터가 표시되지 않습니다."}</p>
        <div className="empty-connect">
          <input value={vmServiceUri} onChange={(event) => setVmServiceUri(event.target.value)} placeholder="http://127.0.0.1:12345/auth-token=/" aria-label="Flutter VM Service URL" />
          {connectionStatus === "listening" ? (
            <button className="button disconnect" onClick={disconnectVmService} disabled={measurementBusy}>연결 해제</button>
          ) : (
            <button className="button primary" onClick={connectVmService} disabled={connectionStatus === "connecting"}>{connectionStatus === "connecting" ? "연결 중…" : "연결"}</button>
          )}
        </div>
        {connectionError && <p className="connection-error" role="alert">{connectionError}</p>}
        {connectionStatus === "listening" && (
          <MeasurementControls
            connectionStatus={connectionStatus}
            status={measurementStatus}
            scenario={measurementScenario}
            captureMode={captureMode}
            frameCount={frames.length}
            elapsedMs={recordingElapsedMs}
            onScenarioChange={setMeasurementScenario}
            onCaptureModeChange={setCaptureMode}
            onStart={startMeasurement}
            onStop={stopMeasurement}
          />
        )}
        <div className="empty-actions">
          <button className="button" onClick={() => fileInput.current?.click()}>JSON 가져오기</button>
          <button className="button" onClick={() => setTheme((current) => current === "light" ? "dark" : "light")}>{theme === "light" ? "다크 모드" : "라이트 모드"}</button>
        </div>
        <input ref={fileInput} hidden type="file" accept="application/json,.json" onChange={importSession} />
      </main>
    );
  }

  return (
    <main className="dashboard-shell">
      <section className="workspace">
        <header className="status-header">
          <div className="brand-lockup">
            <ProductMark />
            <div><b>Flutter JANK</b><span>LOCAL OBSERVATORY</span></div>
          </div>
          <div className="connection-details">
            <button className="connection-pill" onClick={connectionStatus === "listening" ? disconnectVmService : connectVmService} disabled={measurementBusy}>
              <i className={connectionStatus === "listening" ? "online" : connectionStatus === "connecting" ? "pending" : "offline"} />
              {connectionStatus === "listening" ? measurementStatus === "recording" ? "녹화 중" : "앱 연결됨" : connectionStatus === "connecting" ? "연결 중…" : "연결 안 됨"}
            </button>
            <span className="meta-item"><b>APP</b> {vmMetadata.app}</span>
            <span className="meta-item"><b>TARGET</b> {vmMetadata.device}</span>
            <span className="meta-item"><b>RUNTIME</b> {vmMetadata.runtime}</span>
            <span className="mode-chip">{measurementStatus === "recording" ? isDiagnosticCaptureMode(captureMode) ? "DIAGNOSING" : "MEASURING" : sessionSource === "idle" ? "NO SESSION" : sessionSource === "import" ? "IMPORTED" : isDiagnosticCaptureMode(measurementSession?.captureMode) ? "DIAGNOSTIC SESSION" : "MEASUREMENT READY"}</span>
          </div>
          <div className="header-actions">
            <input ref={sourceDirectoryInput} hidden type="file" multiple accept=".dart,text/x-dart" onChange={importSourceFiles} />
            <button className={`button source-button ${sourceStatus === "ready" ? "connected" : ""}`} onClick={openSourcePicker} disabled={sourceStatus === "loading"}>
              {sourceStatus === "loading" ? <span className="source-spinner" aria-hidden="true" /> : <Icon>⌕</Icon>}
              {sourceStatus === "loading" ? `소스 읽는 중 ${sourceProgress.loaded}/${sourceProgress.total}` : sourceStatus === "ready" ? `로컬 소스 연결됨 · ${sourceFiles.length}` : sourceStatus === "error" ? "소스 다시 연결" : "소스 연결"}
            </button>
            <label className="budget-select">Budget
              <select value={budget} onChange={(event) => setBudget(Number(event.target.value))}>
                <option value={16.67}>60Hz · 16.67ms</option>
                <option value={11.11}>90Hz · 11.11ms</option>
                <option value={8.33}>120Hz · 8.33ms</option>
              </select>
            </label>
            <button className="icon-button" onClick={() => setPaused((value) => !value)} disabled={measurementStatus === "recording"} aria-label={paused ? "재개" : "일시정지"}>{paused ? "▶" : "Ⅱ"}</button>
            <button className="theme-button" onClick={() => setTheme((current) => current === "light" ? "dark" : "light")} aria-label={`${theme === "light" ? "다크" : "라이트"} 모드로 전환`}>
              <span aria-hidden="true">{theme === "light" ? "☾" : "☀"}</span>{theme === "light" ? "다크" : "라이트"}
            </button>
          </div>
        </header>

        {(diagnostics || isDiagnosticCaptureMode(measurementSession?.captureMode)) && (
          <div className="diagnostic-banner">
            <span>!</span>
            {diagnostics
              ? `${captureModeLabel(captureMode)} tracing 활성화 중 — 이 세션 수치는 최종 성능 판정에 사용하지 마세요.`
              : `현재 표시된 ${captureModeLabel(measurementSession?.captureMode)} 세션은 추적 오버헤드를 포함합니다. 최종 성능 수치는 실성능 측정 모드로 다시 확인하세요.`}
          </div>
        )}

        <div className="content-scroll">
          <section className="page-heading">
            <div>
              <p className="eyebrow">FLUTTER PROFILE PERFORMANCE</p>
              <h1>JANK 한눈에 보기</h1>
              <p>느린 프레임을 UI와 Raster 단계로 분리해 가장 가능성 높은 원인을 먼저 보여줍니다.</p>
            </div>
            <div className="session-actions">
              <input ref={fileInput} hidden type="file" accept="application/json,.json" onChange={importSession} />
              <button className="button" onClick={() => fileInput.current?.click()}><Icon>↥</Icon>Import</button>
              <button className="button" onClick={saveBaseline} disabled={!frames.length || isDiagnosticCaptureMode(measurementSession?.captureMode)}><Icon>◇</Icon>{baselineSession ? "기준선 교체" : "기준선 저장"}</button>
              <button className="button" onClick={() => setShowComparison(true)} disabled={!baselineSession || !frames.length || isDiagnosticCaptureMode(measurementSession?.captureMode)}><Icon>⇄</Icon>비교 보기</button>
              <button className="button" onClick={copySessionAnalysis} disabled={!frames.length || measurementBusy}><Icon>⧉</Icon>세션 분석 복사</button>
              <button className="button" onClick={clearFrames} disabled={!frames.length || measurementBusy} aria-label={`누적된 ${frames.length}개 프레임 모두 비우기`}><Icon>×</Icon>전체 비우기</button>
              <button className="button primary" onClick={exportSession} disabled={measurementBusy}><Icon>↓</Icon>Export JSON</button>
            </div>
          </section>

          <section className={`vm-connect-card ${connectionStatus}`} aria-label="Flutter 앱 연결">
            <div className="connect-copy">
              <span className="step-number">1</span>
              <div>
                <h2>실행 중인 Flutter 앱 연결</h2>
                <p><code>flutter run --profile</code> 출력의 VM Service URL 또는 DevTools URL을 그대로 붙여넣으세요.</p>
              </div>
            </div>
            <form className="connect-form" onSubmit={(event) => { event.preventDefault(); connectVmService(); }}>
              <label htmlFor="vm-service-uri">VM Service URL</label>
              <div>
                <input
                  id="vm-service-uri"
                  value={vmServiceUri}
                  onChange={(event) => setVmServiceUri(event.target.value)}
                  placeholder="http://127.0.0.1:12345/auth-token=/"
                  spellCheck={false}
                  autoComplete="off"
                />
                {connectionStatus === "listening" ? (
                  <button type="button" className="button disconnect" onClick={disconnectVmService} disabled={measurementBusy}>연결 해제</button>
                ) : (
                  <button type="submit" className="button primary" disabled={connectionStatus === "connecting"}>{connectionStatus === "connecting" ? "연결 중…" : "연결"}</button>
                )}
              </div>
              {connectionError && <p className="connection-error" role="alert">{connectionError}</p>}
            </form>
          </section>

          <section className={`measurement-card ${measurementStatus}`} aria-label="수동 성능 측정">
            <div className="connect-copy">
              <span className="step-number">2</span>
              <div>
                <h2>문제 구간 수동 녹화</h2>
                <p>시작 전 프레임은 제외됩니다. 녹화를 시작하고 문제 동작만 재현한 뒤 종료하세요.</p>
              </div>
            </div>
            <MeasurementControls
              connectionStatus={connectionStatus}
              status={measurementStatus}
              scenario={measurementScenario}
              captureMode={captureMode}
              frameCount={frames.length}
              elapsedMs={recordingElapsedMs}
              onScenarioChange={setMeasurementScenario}
              onCaptureModeChange={setCaptureMode}
              onStart={startMeasurement}
              onStop={stopMeasurement}
            />
            <div className={`timeline-capture-status ${timelineTruncated ? "warning" : ""}`}>
              Timeline {timelineEventCount.toLocaleString()} events · 상세 JANK {measurementSession?.detailedJankCount ?? 0}/{stats.jankCount}
              {measurementSession?.dbTimeline && <> · <span className={measurementSession.dbTimeline.eventCount ? "db-active" : ""}>DB {measurementSession.dbTimeline.eventCount}개 · JANK 중첩 {measurementSession.dbTimeline.jankEventCount}개/{measurementSession.dbTimeline.jankFrameCount}프레임</span></>}
              {timelineTruncated && " · 저장 한도 초과"}
            </div>
          </section>

          <section className="metric-grid" aria-label="세션 핵심 지표">
            <article className="metric-card critical">
              <div className="metric-title"><span>JANK RATE</span><i>전체 세션 {frames.length} frames</i></div>
              <strong>{stats.jankRate.toFixed(1)}<small>%</small></strong>
              <div className="metric-track"><i style={{ width: `${Math.min(stats.jankRate * 3, 100)}%` }} /></div>
              <p><b>{stats.jankCount}개</b> 예산 초과 <span>{frames.length}개 프레임 기준</span></p>
            </article>
            <article className="metric-card">
              <div className="metric-title"><span>MAX FRAME</span><i>worst span</i></div>
              <strong>{stats.max.toFixed(1)}<small>ms</small></strong>
              <p><b className="bad">{(stats.max / budget).toFixed(1)}×</b> 예산 대비 <span>Frame #{stats.worstFrame?.frameNumber ?? "—"}</span></p>
            </article>
            <article className="metric-card">
              <strong>{stats.p95.toFixed(1)}<small>ms</small></strong>
              <p><b className={stats.p95 <= budget ? "good" : "warn"}>{stats.p95 <= budget ? "예산 이내" : "확인 필요"}</b><span>최근 세션 기준</span></p>
            </article>
            <article className="metric-card">
              <div className="metric-title"><span>P99</span><i>frame span</i></div>
              <strong>{stats.p99.toFixed(1)}<small>ms</small></strong>
              <p><b className={stats.p99 <= budget ? "good" : "warn"}>{stats.p99 <= budget ? "예산 이내" : "확인 필요"}</b><span>+{Math.max(0, stats.p99 - stats.p95).toFixed(1)}ms vs P95</span></p>
            </article>
          </section>

          <section className="analysis-layout">
            <div className="analysis-main">
              <article className="panel frame-panel">
                <div className="panel-heading">
                  <div><h2>수집된 프레임</h2><p>전체 수집 구간을 가로로 스크롤해 확인하세요. 프레임을 누르면 상세 분석 창이 열립니다.</p></div>
                  <div className="legend"><span><i className="ui-key" />UI</span><span><i className="raster-key" />Raster</span><span><i className="jank-key" />Budget 초과</span><span><b>◆</b>Shader</span></div>
                </div>
                <FrameChart frames={visibleFrames} selected={selectedFrameNumber} budget={budget} onSelect={selectFrame} />
                <div className="chart-footer">{chartLabels.map((label, index) => <span key={`${label}-${index}`}>{label}</span>)}</div>
              </article>

              <article className="panel list-panel">
                <div className="panel-heading list-heading">
                  <div><h2>JANK Frames</h2><p>느린 순서 · {jankFrames.length} frames</p></div>
                  <div className="filter-row">
                    {(["ui", "raster", "both"] as JankType[]).map((type) => (
                      <button key={type} className={filters.has(type) ? "filter-chip active" : "filter-chip"} onClick={() => toggleFilter(type)}>{typeLabel[type]}</button>
                    ))}
                    <button className={widgetOnly ? "filter-chip active" : "filter-chip"} onClick={() => setWidgetOnly((value) => !value)}>위젯 원인 있음</button>
                    <button className={shaderOnly ? "filter-chip active shader" : "filter-chip"} onClick={() => setShaderOnly((value) => !value)}>◆ Shader</button>
                  </div>
                </div>
                <div className="table-wrap">
                  <table>
                    <thead><tr><th>FRAME</th><th>TIME</th><th>UI</th><th>RASTER</th><th>CLASSIFICATION</th><th>PRIMARY CANDIDATE</th><th aria-label="상세" /></tr></thead>
                    <tbody>
                      {jankFrames.map((frame) => (
                        <tr key={frame.frameNumber} className={selectedFrameNumber === frame.frameNumber ? "selected-row" : ""} onClick={() => selectFrame(frame)}>
                          <td><b>#{frame.frameNumber}</b>{frame.shader && <span className="mini-shader">◆</span>}</td>
                          <td>{frame.timestamp.toFixed(2)}s</td>
                          <td className={frame.uiMs > budget ? "over" : ""}>{formatMs(frame.uiMs)}</td>
                          <td className={frame.rasterMs > budget ? "over" : ""}>{formatMs(frame.rasterMs)}</td>
                          <td><span className={`classification ${frame.type}`}>{typeLabel[frame.type]}</span></td>
                          <td><span className="candidate-code">{frame.candidate}</span></td>
                          <td>›</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {jankFrames.length === 0 && <div className="table-empty">{widgetOnly ? "상세 위젯 이벤트가 있는 JANK 프레임이 없습니다. 필터를 끄면 전체 JANK를 확인할 수 있습니다." : "선택한 조건에 해당하는 JANK 프레임이 없습니다."}</div>}
                </div>
              </article>
            </div>

          </section>
          <footer className="footer-note"><span><i /> 로컬 세션 · VM Service 인증 토큰은 저장하거나 export하지 않습니다.</span><span>{measurementStatus === "recording" ? "수동 녹화 중" : measurementStatus === "processing" ? "Timeline · CPU 분석 정리 중" : "마지막 녹화 세션 표시 중"} · {frames.length}/{MAX_SESSION_FRAMES} frames buffered</span></footer>
        </div>
      </section>
      {modalFrame && showFrameModal && <FrameAnalysisModal frame={modalFrame} budget={budget} diagnostics={diagnostics || isDiagnosticCaptureMode(measurementSession?.captureMode) && measurementStatus === "completed"} metadata={vmMetadata} sourceFiles={sourceFiles} onOpenSourcePicker={openSourcePicker} onClose={() => setShowFrameModal(false)} />}
      {baselineSession && showComparison && <SessionComparisonModal baseline={baselineSession} currentFrames={frames} onClose={() => setShowComparison(false)} />}
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}
