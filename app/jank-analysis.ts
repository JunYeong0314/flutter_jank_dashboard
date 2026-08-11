export type TimelinePhase = "build" | "layout" | "paint" | "raster";

export type TimelineEvent = {
  id: string;
  name: string;
  phase: TimelinePhase;
  durationMs: number;
  selfMs: number;
  children?: TimelineEvent[];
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

export type TimelineEventOrigin = "app" | "framework" | "engine";

type JsonMap = Record<string, unknown>;

type TimelineSpan = {
  id: string;
  name: string;
  phase: TimelinePhase;
  threadId: number;
  startUs: number;
  endUs: number;
  selfUs: number;
  parent?: TimelineSpan;
  children: TimelineSpan[];
};

const engineEventPattern = /^(Animator|Compositor|DisplayList|Engine|GPURasterizer|Impeller|OpenGL|Pipeline|RasterCache|Rasterizer|Reactor|RenderPass|ShaderCompiler|Shell|Skia|SurfaceFrame|Vulkan|VsyncWaiter)(::|$)/i;
const engineDetailPattern = /Collect(New|Old)Generation|GarbageCollect|EncodeCommands|FlushOps|PipelineFull/i;
const frameworkPhasePattern = /^(Flutter\.Frame|UI build|Raster|BUILD|LAYOUT|PAINT|COMPOSITING|FINALIZE TREE|Frame|VSYNC)$/i;
const frameworkRenderObjectPattern = /^_?Render[A-Z_]/;

function readObject(value: unknown): JsonMap {
  return value && typeof value === "object" ? value as JsonMap : {};
}

function readNumber(value: unknown) {
  const parsed = typeof value === "number" ? value : Number(value);
  return Number.isFinite(parsed) ? parsed : 0;
}

function escapeRegExp(value: string) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function timelineEventOrigin(name: string): TimelineEventOrigin {
  const normalizedName = name.trim();
  if (engineEventPattern.test(normalizedName) || engineDetailPattern.test(normalizedName)) {
    return "engine";
  }
  if (frameworkPhasePattern.test(normalizedName) || frameworkRenderObjectPattern.test(normalizedName)) {
    return "framework";
  }
  return "app";
}

export function isSystemTimelineEvent(name: string) {
  return timelineEventOrigin(name) !== "app";
}

export function inferTimelinePhase(name: string, inherited: TimelinePhase = "build"): TimelinePhase {
  if (/raster|gpu|compositor|renderpass|surfaceframe|encodecommands/i.test(name)) return "raster";
  if (/layout|intrinsic/i.test(name)) return "layout";
  if (/paint/i.test(name)) return "paint";
  if (/build/i.test(name)) return "build";
  return inherited;
}

function sourceIdentifierForEvent(eventName: string) {
  if (timelineEventOrigin(eventName) !== "app" || eventName.includes("::")) return null;

  const withoutBuildSuffix = eventName.trim().replace(/\.build$/, "");
  const withoutGenerics = withoutBuildSuffix.replace(/<.*>$/, "");
  return /^[_$A-Za-z][_$A-Za-z0-9]*$/.test(withoutGenerics)
    ? withoutGenerics
    : null;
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
    children: children.length ? children : undefined,
  };
}

export function extractFrameTimelineEvents(rawEvents: unknown[], frameStartUs: number, frameElapsedUs: number) {
  type OpenEvent = { name: string; startUs: number; phase: TimelinePhase };
  type NormalizedEvent = { name: string; tracePhase: string; timestampUs: number; durationUs: number; threadId: number };

  const frameEndUs = frameStartUs + Math.max(frameElapsedUs, 1);
  const stacks = new Map<number, OpenEvent[]>();
  const ungroupedSpans: TimelineSpan[] = [];
  const normalized: NormalizedEvent[] = rawEvents
    .map((raw) => {
      const source = readObject(raw);
      const json = Object.keys(readObject(source.json)).length ? readObject(source.json) : source;
      return {
        name: String(json.name ?? "Timeline event"),
        tracePhase: String(json.ph ?? ""),
        timestampUs: readNumber(json.ts ?? source.timestamp),
        durationUs: readNumber(json.dur ?? source.duration),
        threadId: readNumber(json.tid ?? source.threadId),
      };
    })
    .filter((event) => event.timestampUs > 0)
    .sort((a, b) => a.timestampUs - b.timestampUs || (a.tracePhase === "B" ? -1 : 1));

  const addSpan = (name: string, startUs: number, endUs: number, phase: TimelinePhase, threadId: number) => {
    const clippedStartUs = Math.max(startUs, frameStartUs);
    const clippedEndUs = Math.min(endUs, frameEndUs);
    if (clippedEndUs - clippedStartUs < 20) return;
    ungroupedSpans.push({
      id: `timeline-${threadId}-${startUs}-${ungroupedSpans.length}`,
      name,
      phase,
      threadId,
      startUs: clippedStartUs,
      endUs: clippedEndUs,
      selfUs: clippedEndUs - clippedStartUs,
      children: [],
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
      });
    } else if (event.tracePhase === "E" && stack.length) {
      const open = stack.pop()!;
      addSpan(open.name, open.startUs, event.timestampUs, open.phase, event.threadId);
    } else if (event.tracePhase === "X") {
      addSpan(
        event.name,
        event.timestampUs,
        event.timestampUs + Math.max(event.durationUs, 0),
        inferTimelinePhase(event.name, inheritedPhase),
        event.threadId,
      );
    }
  }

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
