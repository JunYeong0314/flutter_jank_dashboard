export type TimelinePhase = "build" | "layout" | "paint" | "raster" | "database";

export type TimelineEvent = {
  id: string;
  name: string;
  phase: TimelinePhase;
  durationMs: number;
  selfMs: number;
  threadId?: number;
  threadRole?: TimelineThreadRole;
  startUs?: number;
  endUs?: number;
  async?: boolean;
  children?: TimelineEvent[];
};

export type TimelineThreadRole = "ui" | "raster" | "unknown";

export type TimelineIndex = {
  spans: Array<{
    id: string;
    name: string;
    phase: TimelinePhase;
    threadId: number;
    threadRole: TimelineThreadRole;
    startUs: number;
    endUs: number;
    async?: boolean;
  }>;
};

export type DbTimelineQuerySummary = {
  name: string;
  count: number;
  jankEventCount: number;
  jankFrameCount: number;
  p95Ms: number;
  maxMs: number;
};

export type DbTimelineSummary = {
  eventCount: number;
  jankEventCount: number;
  jankFrameCount: number;
  p95Ms: number;
  maxMs: number;
  queries: DbTimelineQuerySummary[];
};

export type TimelineFrameWindow = {
  frameNumber: number;
  startUs: number;
  endUs: number;
};

export type SourceFile = {
  path: string;
  text: string;
};

export type SourceMatch = {
  path: string;
  line: number;
  preview: string;
  snippet: string;
};

export type TimelineEventOrigin = "app" | "framework" | "engine" | "database";

export type CpuHotspot = {
  name: string;
  url: string;
  inclusiveSamples: number;
  exclusiveSamples: number;
};

export type CpuStackSummary = {
  sampleCount: number;
  frames: string[];
};

type JsonMap = Record<string, unknown>;

type TimelineSpan = {
  id: string;
  name: string;
  phase: TimelinePhase;
  threadId: number;
  threadRole: TimelineThreadRole;
  startUs: number;
  endUs: number;
  selfUs: number;
  async?: boolean;
  parent?: TimelineSpan;
  children: TimelineSpan[];
};

const engineEventPattern = /^(?:ui\.)?(Animator|AppendToExistingAtlas|AssetManager|BulkUpdateAtlasBitmap|Canvas|Compositor|CompositorContext|ConsolidateHandles|CreateGlyphAtlas|DartIsolate|DefaultPointerDataDispatcher|DisplayList|Engine|GPURasterizer|Impeller|LayerTree|OpenGL|Pipeline|PlatformVsync|RasterCache|Rasterizer|ReactOnce|Reactor(?:GLES)?|RenderPass|RuntimeController|ScheduleSecondaryCallback|SetViewportMetrics|ShaderCompiler|Shell|Skia|Surface(?:Frame|GLES)|TexImage2DInitialization|UpdateAtlasBitmap|Vulkan|VsyncFireCallback|VsyncWaiter)(::|$)/i;
const engineDetailPattern = /Collect(New|Old)Generation|Concurrent(Mark|Sweep)|GarbageCollect|EncodeCommands|FlushOps|IncrementalMark\w*|Iterate(?:Isolate|Object|Remembered|Store|Weak)\w*|MournWeakHandles|NotifyIdle|ParallelMark|PipelineFull|ProcessIsolateGroupRoots|ProcessWeakHandles|Scavenge|\bSweep\b|SweepLarge/i;
const frameworkPhasePattern = /^(Flutter\.Frame|UI build|Raster|BUILD|LAYOUT|PAINT|COMPOSITING|FINALIZE TREE|UPDATING COMPOSITING BITS|Frame|VSYNC|POST_FRAME|VsyncProcessCallback|AsyncWaitForVsync)(?: \(root\))?$/i;
const frameworkRenderObjectPattern = /^_?Render[A-Z_]/;
const frameworkWidgetPattern = /^(?:AbsorbPointer|Actions|Align|AnimatedBuilder|AnimatedContainer|AnimatedDefaultTextStyle|AnimatedOpacity|AnimatedSwitcher|AnimatedTheme|AppBar|AutomaticKeepAlive|Builder|Card|Center|ClipOval|ClipPath|ClipRRect|ClipRect|ColoredBox|Column|ConstrainedBox|Container|CustomPaint|CustomScrollView|DecoratedBox|DefaultSelectionStyle|DefaultTextStyle|Expanded|FittedBox|Flexible|Focus|FocusScope|FocusTraversalGroup|FractionalTranslation|FutureBuilder|GestureDetector|Hero|Icon|IconButton|IgnorePointer|Image|ImageFiltered|InkWell|KeepAlive|KeyedSubtree|LayoutBuilder|ListView|ListenableBuilder|Listener|Material|MediaQuery|MouseRegion|MultiProvider|NotificationListener|Offstage|Opacity|Overlay|Padding|PageView|Positioned|RawGestureDetector|RepaintBoundary|RichText|Row|SafeArea|Scaffold|Scrollbar|Semantics|SingleChildBuilder|SingleChildScrollView|SizedBox|SliverList|SliverPadding|SliverToBoxAdapter|Spacer|Stack|StreamBuilder|Text|TextButton|Theme|Tooltip|Transform|UnmanagedRestorationScope|ValueListenableBuilder|VectorGraphic|Viewport|_ActionsScope|_FocusInheritedScope|_FocusScopeWithExternalFocusNode|_IconButtonM3|_InheritedProviderScope|_InkFeatures|_InkResponseStateWidget|_MaterialInterior|_NestedHook|_ParentInkResponseProvider|_RootWidget|_ScrollNotificationObserverScope|_ShapeBorderPaint|_SingleChildViewport|_Theater)(?:<.*>)?$/;

function readObject(value: unknown): JsonMap {
  return value && typeof value === "object" ? value as JsonMap : {};
}

function readNumber(value: unknown) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function cpuFunctionDetails(entry: JsonMap) {
  const functionRef = readObject(entry.function);
  return {
    name: String(functionRef.name ?? entry.name ?? "알 수 없는 함수"),
    url: String(entry.resolvedUrl ?? readObject(functionRef.owner).uri ?? "—"),
  };
}

export function extractCpuHotspots(payload: JsonMap): CpuHotspot[] {
  const functions = Array.isArray(payload.functions) ? payload.functions.map(readObject) : [];
  return functions
    .map((entry) => ({
      ...cpuFunctionDetails(entry),
      inclusiveSamples: readNumber(entry.inclusiveTicks),
      exclusiveSamples: readNumber(entry.exclusiveTicks),
    }))
    .filter((entry) => entry.inclusiveSamples > 0 || entry.exclusiveSamples > 0)
    .sort((a, b) => b.exclusiveSamples - a.exclusiveSamples || b.inclusiveSamples - a.inclusiveSamples)
    .slice(0, 20);
}

export function extractCpuWindowProfile(payload: JsonMap, startUs: number, endUs: number) {
  const functions = Array.isArray(payload.functions) ? payload.functions.map(readObject) : [];
  const samples = Array.isArray(payload.samples) ? payload.samples.map(readObject) : [];
  const counts = new Map<number, { inclusive: number; exclusive: number }>();
  const stacks = new Map<string, CpuStackSummary>();

  for (const sample of samples) {
    const timestamp = readNumber(sample.timestamp);
    if (timestamp < startUs || timestamp > endUs || !Array.isArray(sample.stack)) continue;
    const stack = sample.stack.map(readNumber).filter((index) => index >= 0 && index < functions.length);
    stack.forEach((index, position) => {
      const current = counts.get(index) ?? { inclusive: 0, exclusive: 0 };
      current.inclusive += 1;
      if (position === 0) current.exclusive += 1;
      counts.set(index, current);
    });

    const stackFrames = stack.slice(0, 12).map((index) => cpuFunctionDetails(functions[index]).name);
    if (!stackFrames.length) continue;
    const key = stackFrames.join("\u0000");
    const currentStack = stacks.get(key) ?? { sampleCount: 0, frames: stackFrames };
    currentStack.sampleCount += 1;
    stacks.set(key, currentStack);
  }

  const hotspots = [...counts.entries()]
    .map(([index, count]) => ({
      ...cpuFunctionDetails(functions[index]),
      inclusiveSamples: count.inclusive,
      exclusiveSamples: count.exclusive,
    }))
    .sort((a, b) => b.exclusiveSamples - a.exclusiveSamples || b.inclusiveSamples - a.inclusiveSamples)
    .slice(0, 10);
  const stackSummaries = [...stacks.values()].sort((a, b) => b.sampleCount - a.sampleCount).slice(0, 5);
  return { hotspots, stacks: stackSummaries };
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function isDbTimelineEvent(name: string) {
  return /^DB:\s/i.test(name.trim());
}

export function timelineEventOrigin(name: string): TimelineEventOrigin {
  const normalizedName = name.trim();
  if (isDbTimelineEvent(normalizedName)) return "database";
  // "Build Instance of 'X' (sync)" 형식은 감싼 이벤트 이름이 아니라 내부 위젯 클래스 X 기준으로 분류한다.
  const subjectName = normalizedName.match(/^Build Instance of '([^']+)'/)?.[1] ?? normalizedName;
  if (engineEventPattern.test(subjectName) || engineDetailPattern.test(subjectName)) {
    return "engine";
  }
  if (frameworkPhasePattern.test(subjectName) || frameworkRenderObjectPattern.test(subjectName) || frameworkWidgetPattern.test(subjectName)) {
    return "framework";
  }
  return "app";
}

export function isSystemTimelineEvent(name: string) {
  const origin = timelineEventOrigin(name);
  return origin === "framework" || origin === "engine";
}

export function inferTimelinePhase(name: string, inherited: TimelinePhase = "build"): TimelinePhase {
  if (isDbTimelineEvent(name)) return "database";
  if (/raster|gpu|compositor|renderpass|surfaceframe|encodecommands/i.test(name)) return "raster";
  if (/layout|intrinsic/i.test(name)) return "layout";
  if (/paint/i.test(name)) return "paint";
  if (/build/i.test(name)) return "build";
  return inherited;
}

function sourceIdentifierForEvent(eventName: string) {
  if (timelineEventOrigin(eventName) !== "app" || eventName.includes("::")) return null;

  const buildInstanceMatch = eventName.match(/^Build Instance of '([^']+)'/);
  const baseName = (buildInstanceMatch?.[1] ?? eventName.trim()).replace(/\.build$/, "");
  const withoutGenerics = baseName.replace(/<.*>$/, "");
  if (!/^[_$A-Za-z][_$A-Za-z0-9]*$/.test(withoutGenerics)) return null;
  return frameworkWidgetPattern.test(withoutGenerics) || frameworkRenderObjectPattern.test(withoutGenerics)
    ? null
    : withoutGenerics;
}

export function findSourceMatches(eventName: string, sourceFiles: SourceFile[]): SourceMatch[] {
  const identifier = sourceIdentifierForEvent(eventName);
  if (!identifier) return [];

  const declarationPattern = new RegExp(`\\b(?:class|enum|extension|mixin|typedef)\\s+${escapeRegExp(identifier)}\\b`);
  const matches: SourceMatch[] = [];

  for (const file of sourceFiles) {
    const lines = file.text.split(/\r?\n/);
    lines.forEach((lineText, index) => {
      if (!declarationPattern.test(lineText)) return;
      const start = Math.max(0, index - 12);
      const end = Math.min(lines.length, index + 13);
      matches.push({
        path: file.path,
        line: index + 1,
        preview: lineText.trim().slice(0, 180),
        snippet: lines.slice(start, end).map((line, offset) => `${start + offset + 1}: ${line}`).join("\n"),
      });
    });
  }

  return matches.slice(0, 8);
}

function coveredDurationUs(children: TimelineSpan[]) {
  if (!children.length) return 0;

  const intervals = children
    .map((child) => [child.startUs, child.endUs] as const)
    .sort((a, b) => a[0] - b[0]);
  let coveredUs = 0;
  let currentStart = intervals[0][0];
  let currentEnd = intervals[0][1];

  for (const [startUs, endUs] of intervals.slice(1)) {
    if (startUs <= currentEnd) {
      currentEnd = Math.max(currentEnd, endUs);
      continue;
    }
    coveredUs += currentEnd - currentStart;
    currentStart = startUs;
    currentEnd = endUs;
  }

  return coveredUs + currentEnd - currentStart;
}

function toTimelineEvent(span: TimelineSpan, selected: Set<TimelineSpan>): TimelineEvent {
  const children = span.children
    .filter((child) => selected.has(child))
    .map((child) => toTimelineEvent(child, selected));
  return {
    id: span.id,
    name: span.name,
    phase: span.phase,
    durationMs: (span.endUs - span.startUs) / 1000,
    selfMs: span.selfUs / 1000,
    threadId: span.threadId,
    threadRole: span.threadRole,
    startUs: span.startUs,
    endUs: span.endUs,
    async: span.async,
    children: children.length ? children : undefined,
  };
}

type NormalizedTimelineEvent = {
  name: string;
  tracePhase: string;
  timestampUs: number;
  durationUs: number;
  processId: number;
  threadId: number;
  threadName: string;
  asyncId: string;
  asyncScope: string;
};

function readTimelineId(value: unknown) {
  if (typeof value === "string" || typeof value === "number") return String(value);
  const object = readObject(value);
  if (object.global !== undefined) return `global:${String(object.global)}`;
  if (object.local !== undefined) return `local:${String(object.local)}`;
  return "";
}

function normalizeTimelineEvent(raw: unknown): NormalizedTimelineEvent {
  const source = readObject(raw);
  const json = Object.keys(readObject(source.json)).length ? readObject(source.json) : source;
  const args = readObject(json.args ?? source.args);
  return {
    name: String(json.name ?? "Timeline event"),
    tracePhase: String(json.ph ?? ""),
    timestampUs: readNumber(json.ts ?? source.timestamp),
    durationUs: readNumber(json.dur ?? source.duration),
    processId: readNumber(json.pid ?? source.processId),
    threadId: readNumber(json.tid ?? source.threadId),
    threadName: String(args.name ?? ""),
    asyncId: readTimelineId(json.id ?? source.id ?? json.id2 ?? source.id2),
    asyncScope: String(json.scope ?? json.s ?? source.scope ?? source.s ?? ""),
  };
}

function timelineEventKey(raw: unknown) {
  const event = normalizeTimelineEvent(raw);
  return `${event.processId}|${event.threadId}|${event.timestampUs}|${event.tracePhase}|${event.durationUs}|${event.asyncScope}|${event.asyncId}|${event.name}`;
}

export function mergeTimelineEventBatches(batches: unknown[][]) {
  const merged: unknown[] = [];
  const seen = new Set<string>();
  for (const batch of batches) {
    for (const event of batch) {
      const key = timelineEventKey(event);
      if (seen.has(key)) continue;
      seen.add(key);
      merged.push(event);
    }
  }
  return merged;
}

function inferThreadRoles(events: NormalizedTimelineEvent[]) {
  const threadNames = new Map<number, string>();
  const scores = new Map<number, { ui: number; raster: number }>();
  for (const event of events) {
    if (event.tracePhase === "M" && event.name === "thread_name" && event.threadName) {
      threadNames.set(event.threadId, event.threadName.toLowerCase());
    }
    const score = scores.get(event.threadId) ?? { ui: 0, raster: 0 };
    if (/Animator::BeginFrame|VsyncProcessCallback|Framework Workload|^BUILD$|^LAYOUT|^PAINT \(root\)|UPDATING COMPOSITING BITS/i.test(event.name)) score.ui += 2;
    if (/Rasterizer|GPURasterizer|CompositorContext|LayerTree|Reactor|SurfaceFrame|SurfaceGLES|RenderPass|Canvas::|TexImage2D/i.test(event.name)) score.raster += 2;
    scores.set(event.threadId, score);
  }

  const roles = new Map<number, TimelineThreadRole>();
  for (const [threadId, score] of scores) {
    const name = threadNames.get(threadId) ?? "";
    if (/(^|\.)ui$|flutter.*ui/.test(name)) roles.set(threadId, "ui");
    else if (/raster|gpu/.test(name)) roles.set(threadId, "raster");
    else if (score.ui > score.raster) roles.set(threadId, "ui");
    else if (score.raster > score.ui) roles.set(threadId, "raster");
    else roles.set(threadId, "unknown");
  }
  return roles;
}

function tracePhaseOrder(phase: string) {
  if (phase === "M") return 0;
  if (phase === "B" || phase === "b") return 1;
  if (phase === "E" || phase === "e") return 3;
  return 2;
}

export function createTimelineIndex(rawEvents: unknown[]): TimelineIndex {
  type OpenEvent = { name: string; startUs: number; phase: TimelinePhase; threadId: number };
  const stacks = new Map<number, OpenEvent[]>();
  const asyncStacks = new Map<string, OpenEvent[]>();
  const indexedSpans: TimelineIndex["spans"] = [];
  const normalized = rawEvents
    .map(normalizeTimelineEvent)
    .filter((event) => event.timestampUs > 0 || event.tracePhase === "M")
    .sort((a, b) => a.timestampUs - b.timestampUs || tracePhaseOrder(a.tracePhase) - tracePhaseOrder(b.tracePhase));
  const threadRoles = inferThreadRoles(normalized);

  const addSpan = (name: string, startUs: number, endUs: number, phase: TimelinePhase, threadId: number, async = false) => {
    if (endUs - startUs < 20) return;
    indexedSpans.push({
      id: `timeline-${threadId}-${startUs}-${indexedSpans.length}`,
      name,
      phase,
      threadId,
      threadRole: threadRoles.get(threadId) ?? "unknown",
      startUs,
      endUs,
      async,
    });
  };

  for (const event of normalized) {
    const stack = stacks.get(event.threadId) ?? [];
    stacks.set(event.threadId, stack);
    const inheritedPhase = stack[stack.length - 1]?.phase ?? "build";

    if (event.tracePhase === "B") {
      stack.push({
        name: event.name,
        startUs: event.timestampUs,
        phase: inferTimelinePhase(event.name, inheritedPhase),
        threadId: event.threadId,
      });
    } else if (event.tracePhase === "E" && stack.length) {
      const open = stack.pop()!;
      addSpan(open.name, open.startUs, event.timestampUs, open.phase, open.threadId);
    } else if (event.tracePhase === "X") {
      addSpan(
        event.name,
        event.timestampUs,
        event.timestampUs + Math.max(event.durationUs, 0),
        inferTimelinePhase(event.name, inheritedPhase),
        event.threadId,
      );
    } else if (event.tracePhase === "b" && event.asyncId) {
      const asyncKey = `${event.processId}|${event.asyncScope}|${event.asyncId}`;
      const asyncStack = asyncStacks.get(asyncKey) ?? [];
      asyncStack.push({
        name: event.name,
        startUs: event.timestampUs,
        phase: inferTimelinePhase(event.name, inheritedPhase),
        threadId: event.threadId,
      });
      asyncStacks.set(asyncKey, asyncStack);
    } else if (event.tracePhase === "e" && event.asyncId) {
      const asyncKey = `${event.processId}|${event.asyncScope}|${event.asyncId}`;
      const asyncStack = asyncStacks.get(asyncKey);
      const open = asyncStack?.pop();
      if (open) addSpan(open.name, open.startUs, event.timestampUs, open.phase, open.threadId, true);
      if (!asyncStack?.length) asyncStacks.delete(asyncKey);
    }
  }

  return { spans: indexedSpans };
}

export function extractFrameTimelineEventsFromIndex(index: TimelineIndex, frameStartUs: number, frameElapsedUs: number) {
  const frameEndUs = frameStartUs + Math.max(frameElapsedUs, 1);
  const ungroupedSpans: TimelineSpan[] = index.spans
    .filter((span) => span.startUs < frameEndUs && span.endUs > frameStartUs)
    .map((span) => {
      const startUs = Math.max(span.startUs, frameStartUs);
      const endUs = Math.min(span.endUs, frameEndUs);
      return {
        ...span,
        startUs,
        endUs,
        selfUs: endUs - startUs,
        children: [],
      };
    });

  const roots: TimelineSpan[] = [];
  const spansByThread = new Map<number, TimelineSpan[]>();
  for (const span of ungroupedSpans) {
    const threadSpans = spansByThread.get(span.threadId) ?? [];
    threadSpans.push(span);
    spansByThread.set(span.threadId, threadSpans);
  }

  for (const threadSpans of spansByThread.values()) {
    const stack: TimelineSpan[] = [];
    threadSpans.sort((a, b) => a.startUs - b.startUs || b.endUs - a.endUs);
    for (const span of threadSpans) {
      // 비동기 구간은 연속 CPU 점유가 아니므로 동기 이벤트의 self 시간에서 빼지 않는다.
      if (span.async) {
        roots.push(span);
        continue;
      }
      while (stack.length && !(stack[stack.length - 1].startUs <= span.startUs && span.endUs <= stack[stack.length - 1].endUs)) {
        stack.pop();
      }
      const parent = stack[stack.length - 1];
      if (parent) {
        span.parent = parent;
        parent.children.push(span);
      } else {
        roots.push(span);
      }
      stack.push(span);
    }
  }

  for (const span of ungroupedSpans) {
    span.selfUs = Math.max(0, span.endUs - span.startUs - coveredDurationUs(span.children));
  }

  const rankedSpans = [...ungroupedSpans].sort((a, b) => b.selfUs - a.selfUs || (b.endUs - b.startUs) - (a.endUs - a.startUs));
  const selected = new Set<TimelineSpan>([
    ...rankedSpans.slice(0, 60),
    ...rankedSpans.filter((span) => timelineEventOrigin(span.name) === "app").slice(0, 30),
    ...rankedSpans.filter((span) => isDbTimelineEvent(span.name)).slice(0, 30),
  ]);
  for (const span of [...selected]) {
    let parent = span.parent;
    while (parent) {
      selected.add(parent);
      parent = parent.parent;
    }
  }

  return roots
    .filter((root) => selected.has(root))
    .sort((a, b) => a.startUs - b.startUs)
    .map((root) => toTimelineEvent(root, selected));
}

export function extractFrameTimelineEvents(rawEvents: unknown[], frameStartUs: number, frameElapsedUs: number) {
  return extractFrameTimelineEventsFromIndex(createTimelineIndex(rawEvents), frameStartUs, frameElapsedUs);
}

function timelinePercentile(values: number[], target: number) {
  if (!values.length) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  return sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * target) - 1)];
}

export function summarizeDbTimeline(index: TimelineIndex, jankWindows: TimelineFrameWindow[] = []): DbTimelineSummary {
  const dbSpans = index.spans.filter((span) => isDbTimelineEvent(span.name));
  const durations = dbSpans.map((span) => (span.endUs - span.startUs) / 1000);
  const jankFrames = new Set<number>();
  let jankEventCount = 0;
  const byQuery = new Map<string, { durations: number[]; jankEventCount: number; jankFrames: Set<number> }>();

  for (const span of dbSpans) {
    const overlappingFrames = jankWindows.filter((window) => span.startUs < window.endUs && span.endUs > window.startUs);
    if (overlappingFrames.length) jankEventCount += 1;
    const query = byQuery.get(span.name) ?? { durations: [], jankEventCount: 0, jankFrames: new Set<number>() };
    query.durations.push((span.endUs - span.startUs) / 1000);
    if (overlappingFrames.length) query.jankEventCount += 1;
    for (const frame of overlappingFrames) {
      query.jankFrames.add(frame.frameNumber);
      jankFrames.add(frame.frameNumber);
    }
    byQuery.set(span.name, query);
  }

  const queries = [...byQuery.entries()]
    .map(([name, query]) => ({
      name,
      count: query.durations.length,
      jankEventCount: query.jankEventCount,
      jankFrameCount: query.jankFrames.size,
      p95Ms: timelinePercentile(query.durations, 0.95),
      maxMs: query.durations.reduce((max, duration) => Math.max(max, duration), 0),
    }))
    .sort((a, b) => b.jankEventCount - a.jankEventCount || b.maxMs - a.maxMs || b.count - a.count)
    .slice(0, 20);

  return {
    eventCount: dbSpans.length,
    jankEventCount,
    jankFrameCount: jankFrames.size,
    p95Ms: timelinePercentile(durations, 0.95),
    maxMs: durations.reduce((max, duration) => Math.max(max, duration), 0),
    queries,
  };
}

export function combinedTimelineDurationMs(events: TimelineEvent[]) {
  const intervalsByThread = new Map<number, Array<[number, number]>>();
  for (const event of events) {
    if (event.startUs === undefined || event.endUs === undefined) continue;
    const intervals = intervalsByThread.get(event.threadId ?? -1) ?? [];
    intervals.push([event.startUs, event.endUs]);
    intervalsByThread.set(event.threadId ?? -1, intervals);
  }
  if (!intervalsByThread.size) return Math.max(0, ...events.map((event) => event.durationMs));

  let totalUs = 0;
  for (const intervals of intervalsByThread.values()) {
    intervals.sort((a, b) => a[0] - b[0]);
    let [currentStart, currentEnd] = intervals[0];
    for (const [startUs, endUs] of intervals.slice(1)) {
      if (startUs <= currentEnd) currentEnd = Math.max(currentEnd, endUs);
      else {
        totalUs += currentEnd - currentStart;
        currentStart = startUs;
        currentEnd = endUs;
      }
    }
    totalUs += currentEnd - currentStart;
  }
  return totalUs / 1000;
}
