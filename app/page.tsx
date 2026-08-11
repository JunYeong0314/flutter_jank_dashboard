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
  extractFrameTimelineEvents,
  findSourceMatches,
  isSystemTimelineEvent,
  timelineEventOrigin,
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
};

type ConnectionStatus = "disconnected" | "connecting" | "listening" | "error";
type Theme = "light" | "dark";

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

type SessionStats = {
  max: number;
  p95: number;
  p99: number;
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
  const totals = analyzedFrames.map((frame) => Math.max(frame.uiMs, frame.rasterMs));
  const jank = analyzedFrames.filter((frame) => frame.type !== "smooth");
  const worstFrame = analyzedFrames.reduce<FrameRecord | null>((worst, frame) => {
    if (!worst) return frame;
    return Math.max(frame.uiMs, frame.rasterMs) > Math.max(worst.uiMs, worst.rasterMs) ? frame : worst;
  }, null);
  return {
    max: Math.max(...totals, 0),
    p95: percentile(totals, 0.95),
    p99: percentile(totals, 0.99),
    jankCount: jank.length,
    jankRate: analyzedFrames.length ? (jank.length / analyzedFrames.length) * 100 : 0,
    worstFrame,
  };
}

function buildAiAnalysisPrompt(frame: FrameRecord, budget: number, sourceFiles: SourceFile[], metadata: VmMetadata) {
  const classification = classify(frame.uiMs, frame.rasterMs, budget);
  const candidates = getCandidateEvents(frame, budget).slice(0, 5);
  const sourceMatches = candidates
    .flatMap((event) => findSourceMatches(event.name, sourceFiles).slice(0, 2).map((match) => ({ eventName: event.name, match })))
    .slice(0, 8);
  const eventSummary = flattenEvents(frame.events)
    .sort((a, b) => b.durationMs - a.durationMs)
    .slice(0, 20)
    .map((event) => `- ${event.name} [${event.phase} · ${timelineEventOrigin(event.name)}] 전체 ${event.durationMs.toFixed(2)}ms / 자체 ${event.selfMs.toFixed(2)}ms`)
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

## 연결된 소스 위치 후보
${sourceSummary}

## 분석 신뢰도 및 제한
- 현재 route는 ${frame.route === "—" ? "수집되지 않았습니다. 특정 화면을 추정하지 마세요." : frame.route}
- engine/framework 이벤트는 앱 Dart 소스 위치가 아니며 코드 수정 후보로 사용하지 마세요.
- 위 앱 위젯 후보와 정확히 선언이 일치하는 소스가 없으면 저장소의 다른 화면을 임의로 검색하거나 수정하지 마세요.
- 상위 원인 후보가 비어 있으면 이 데이터만으로 앱 코드 원인을 특정할 수 없습니다.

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
  };
  const rasterEvent: TimelineEvent = {
    id: `frame-${frameNumber}-raster`,
    name: "Raster",
    phase: "raster",
    durationMs: rasterMs,
    selfMs: rasterMs,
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
      if (classification === "ui") return event.phase !== "raster";
      if (classification === "raster") return event.phase === "raster" || event.phase === "paint";
      return true;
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
  onToggleDiagnostics,
  onOpenSourcePicker,
  onClose,
}: {
  frame: FrameRecord;
  budget: number;
  diagnostics: boolean;
  metadata: VmMetadata;
  sourceFiles: SourceFile[];
  onToggleDiagnostics: () => void;
  onOpenSourcePicker: () => void;
  onClose: () => void;
}) {
  const [detailTab, setDetailTab] = useState<"analysis" | "raw">("analysis");
  const [copyStatus, setCopyStatus] = useState("");
  const selectedEvents = useMemo(() => flattenEvents(frame.events), [frame]);
  const causeCandidates = useMemo(() => getCandidateEvents(frame, budget).slice(0, 3), [frame, budget]);
  const eventPreview = useMemo(() => [...selectedEvents].sort((a, b) => b.durationMs - a.durationMs).slice(0, 10), [selectedEvents]);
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
                      {!diagnostics && <button className="button primary" type="button" onClick={onToggleDiagnostics}>위젯 추적 시작</button>}
                    </div>
                  )}
                </section>
              </div>

              <SourceLocations events={causeCandidates} sourceFiles={sourceFiles} onOpenSourcePicker={onOpenSourcePicker} />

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

export default function Home() {
  const [frames, setFrames] = useState<FrameRecord[]>([]);
  const [selectedFrameNumber, setSelectedFrameNumber] = useState(0);
  const [modalFrameNumber, setModalFrameNumber] = useState<number | null>(null);
  const [budget, setBudget] = useState(16.67);
  const [filters, setFilters] = useState<Set<JankType>>(new Set(["ui", "raster", "both"]));
  const [shaderOnly, setShaderOnly] = useState(false);
  const [paused, setPaused] = useState(false);
  const [diagnostics, setDiagnostics] = useState(false);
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
  const budgetRef = useRef(16.67);
  const liveFrameReceivedRef = useRef(false);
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

  useEffect(() => () => socketRef.current?.close(), []);

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(""), 2400);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const disconnectVmService = useCallback(() => {
    socketRef.current?.close();
    socketRef.current = null;
    pendingRpcRef.current.forEach(({ reject }) => reject(new Error("VM Service 연결이 종료되었습니다.")));
    pendingRpcRef.current.clear();
    rpcRef.current = null;
    isolateIdRef.current = "";
    diagnosticsRef.current = false;
    setDiagnostics(false);
    setConnectionStatus("disconnected");
  }, []);

  const toggleDiagnostics = useCallback(async () => {
    const rpc = rpcRef.current;
    const isolateId = isolateIdRef.current;
    if (!rpc || !isolateId || connectionStatus !== "listening") {
      setToast("먼저 실행 중인 Flutter 앱을 연결하세요.");
      return;
    }

    const enabled = !diagnostics;
    try {
      await Promise.all([
        rpc("ext.flutter.profileWidgetBuilds", { isolateId, enabled: String(enabled) }),
        rpc("ext.flutter.profileRenderObjectLayouts", { isolateId, enabled: String(enabled) }),
        rpc("ext.flutter.profileRenderObjectPaints", { isolateId, enabled: String(enabled) }),
      ]);
      await rpc("clearVMTimeline");
      diagnosticsRef.current = enabled;
      setDiagnostics(enabled);
      setToast(enabled
        ? "위젯 Build · Layout · Paint 추적을 시작했습니다. 앱을 다시 조작하세요."
        : "상세 위젯 추적을 종료했습니다.");
    } catch (error) {
      await Promise.allSettled([
        rpc("ext.flutter.profileWidgetBuilds", { isolateId, enabled: "false" }),
        rpc("ext.flutter.profileRenderObjectLayouts", { isolateId, enabled: "false" }),
        rpc("ext.flutter.profileRenderObjectPaints", { isolateId, enabled: "false" }),
      ]);
      diagnosticsRef.current = false;
      setDiagnostics(false);
      setToast(error instanceof Error ? error.message : "이 Flutter 버전에서는 상세 추적을 사용할 수 없습니다.");
    }
  }, [connectionStatus, diagnostics]);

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
        return next.slice(-1000);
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

        if (payload.method !== "streamNotify" || pausedRef.current) return;
        const params = readObject(payload.params);
        if (params.streamId !== "Extension") return;
        const event = readObject(params.event);
        if (event.extensionKind !== "Flutter.Frame") return;
        const frameData = readObject(event.extensionData);
        const frame = flutterFrameToRecord(frameData, frameNumberRef.current++);
        if (!frame) return;
        appendFrame(frame);

        if (diagnosticsRef.current && (frame.uiMs > budgetRef.current || frame.rasterMs > budgetRef.current)) {
          void rpc("getVMTimeline").then((timeline) => {
            const traceEvents = timeline.traceEvents;
            if (!Array.isArray(traceEvents)) return;
            const detailedEvents = extractFrameTimelineEvents(
              traceEvents,
              readNumber(frameData.startTime),
              readNumber(frameData.elapsed),
            );
            if (!detailedEvents.length) return;
            const detailedFrame = { ...frame, events: detailedEvents };
            const primaryCandidate = getCandidateEvents(detailedFrame, budgetRef.current)[0];
            setFrames((current) => current.map((currentFrame) => currentFrame.frameNumber === frame.frameNumber
              ? { ...currentFrame, candidate: primaryCandidate?.name ?? "앱 위젯 원인 미확인", events: detailedEvents }
              : currentFrame));
          }).catch(() => {
            // Frame-level metrics remain available if the detailed snapshot is unavailable.
          });
        }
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
        await Promise.all([
          rpc("streamListen", { streamId: "Extension" }),
          rpc("streamListen", { streamId: "Timeline" }),
        ]);
        const tracingResults = await Promise.allSettled([
          rpc("ext.flutter.profileWidgetBuilds", { isolateId: firstIsolateId, enabled: "true" }),
          rpc("ext.flutter.profileRenderObjectLayouts", { isolateId: firstIsolateId, enabled: "true" }),
          rpc("ext.flutter.profileRenderObjectPaints", { isolateId: firstIsolateId, enabled: "true" }),
        ]);
        const tracingEnabled = tracingResults.every((result) => result.status === "fulfilled");
        if (tracingEnabled) {
          await rpc("clearVMTimeline").catch(() => undefined);
          diagnosticsRef.current = true;
          setDiagnostics(true);
        } else {
          await Promise.allSettled([
            rpc("ext.flutter.profileWidgetBuilds", { isolateId: firstIsolateId, enabled: "false" }),
            rpc("ext.flutter.profileRenderObjectLayouts", { isolateId: firstIsolateId, enabled: "false" }),
            rpc("ext.flutter.profileRenderObjectPaints", { isolateId: firstIsolateId, enabled: "false" }),
          ]);
        }
        setConnectionStatus("listening");
        setToast(tracingEnabled
          ? "연결했습니다. 위젯 Build · Layout · Paint 추적을 자동으로 시작했습니다."
          : "연결했습니다. 이 Flutter 버전에서는 위젯 상세 추적을 사용할 수 없습니다.");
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
      setConnectionStatus((current) => current === "error" ? "error" : "disconnected");
      socketRef.current = null;
    });
  }, [vmServiceUri]);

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
        tracingEnabled: diagnostics,
      },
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
      const parsed = JSON.parse(await file.text()) as { frames?: FrameRecord[]; baseline?: BaselineSession | null } | FrameRecord[];
      const imported = Array.isArray(parsed) ? parsed : parsed.frames;
      if (!Array.isArray(imported) || imported.length === 0) throw new Error("invalid frames");
      setFrames(imported);
      if (!Array.isArray(parsed) && parsed.baseline?.frames?.length) setBaselineSession(parsed.baseline);
      setSelectedFrameNumber(imported[imported.length - 1].frameNumber);
      setSessionSource("import");
      setToast(`${imported.length}개 프레임${!Array.isArray(parsed) && parsed.baseline?.frames?.length ? "과 기준선" : ""}을 불러왔습니다.`);
    } catch {
      setToast("지원하지 않는 세션 JSON입니다.");
    } finally {
      event.target.value = "";
    }
  };

  const clearFrames = () => {
    setFrames([]);
    setModalFrameNumber(null);
    setShowFrameModal(false);
    setToast("현재 세션 화면을 비웠습니다.");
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
        <h1>{connectionStatus === "listening" ? "프레임을 기다리고 있습니다" : "Flutter 앱을 연결하세요"}</h1>
        <p>{connectionStatus === "listening" ? "Flutter.Frame 스트림에 연결되었습니다. 앱을 스크롤하거나 화면을 전환하면 수집된 프레임이 표시됩니다." : "연결 전에는 성능 데이터가 표시되지 않습니다."}</p>
        <div className="empty-connect">
          <input value={vmServiceUri} onChange={(event) => setVmServiceUri(event.target.value)} placeholder="http://127.0.0.1:12345/auth-token=/" aria-label="Flutter VM Service URL" />
          {connectionStatus === "listening" ? (
            <button className="button disconnect" onClick={disconnectVmService}>연결 해제</button>
          ) : (
            <button className="button primary" onClick={connectVmService} disabled={connectionStatus === "connecting"}>{connectionStatus === "connecting" ? "연결 중…" : "연결"}</button>
          )}
        </div>
        {connectionError && <p className="connection-error" role="alert">{connectionError}</p>}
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
            <button className="connection-pill" onClick={connectionStatus === "listening" ? disconnectVmService : connectVmService}>
              <i className={connectionStatus === "listening" ? "online" : connectionStatus === "connecting" ? "pending" : "offline"} />
              {connectionStatus === "listening" ? "프레임 수집 중" : connectionStatus === "connecting" ? "연결 중…" : "연결 안 됨"}
            </button>
            <span className="meta-item"><b>APP</b> {vmMetadata.app}</span>
            <span className="meta-item"><b>TARGET</b> {vmMetadata.device}</span>
            <span className="meta-item"><b>RUNTIME</b> {vmMetadata.runtime}</span>
            <span className="mode-chip">{sessionSource === "idle" ? "NO SESSION" : sessionSource === "import" ? "IMPORTED" : "LIVE PROFILE"}</span>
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
            <button className={`button ${diagnostics ? "warning" : ""}`} onClick={toggleDiagnostics}>
              <Icon>◎</Icon>{diagnostics ? "진단 종료" : "진단 시작"}
            </button>
            <button className="icon-button" onClick={() => setPaused((value) => !value)} aria-label={paused ? "재개" : "일시정지"}>{paused ? "▶" : "Ⅱ"}</button>
            <button className="theme-button" onClick={() => setTheme((current) => current === "light" ? "dark" : "light")} aria-label={`${theme === "light" ? "다크" : "라이트"} 모드로 전환`}>
              <span aria-hidden="true">{theme === "light" ? "☾" : "☀"}</span>{theme === "light" ? "다크" : "라이트"}
            </button>
          </div>
        </header>

        {diagnostics && (
          <div className="diagnostic-banner">
            <span>!</span>
            Widget build · Layout · Paint tracing 활성화 중 — 이 세션 수치는 최종 성능 판정에 사용하지 마세요.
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
              <button className="button" onClick={saveBaseline} disabled={!frames.length}><Icon>◇</Icon>{baselineSession ? "기준선 교체" : "기준선 저장"}</button>
              <button className="button" onClick={() => setShowComparison(true)} disabled={!baselineSession || !frames.length}><Icon>⇄</Icon>비교 보기</button>
              <button className="button" onClick={clearFrames}><Icon>×</Icon>Clear</button>
              <button className="button primary" onClick={exportSession}><Icon>↓</Icon>Export JSON</button>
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
                  <button type="button" className="button disconnect" onClick={disconnectVmService}>연결 해제</button>
                ) : (
                  <button type="submit" className="button primary" disabled={connectionStatus === "connecting"}>{connectionStatus === "connecting" ? "연결 중…" : "연결하고 분석 시작"}</button>
                )}
              </div>
              {connectionError && <p className="connection-error" role="alert">{connectionError}</p>}
            </form>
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
          <footer className="footer-note"><span><i /> 로컬 세션 · VM Service 인증 토큰은 저장하거나 export하지 않습니다.</span><span>{connectionStatus === "listening" ? "Flutter.Frame 수집 중" : "마지막 세션 표시 중"} · {frames.length}/1000 frames buffered</span></footer>
        </div>
      </section>
      {modalFrame && showFrameModal && <FrameAnalysisModal frame={modalFrame} budget={budget} diagnostics={diagnostics} metadata={vmMetadata} sourceFiles={sourceFiles} onToggleDiagnostics={toggleDiagnostics} onOpenSourcePicker={openSourcePicker} onClose={() => setShowFrameModal(false)} />}
      {baselineSession && showComparison && <SessionComparisonModal baseline={baselineSession} currentFrames={frames} onClose={() => setShowComparison(false)} />}
      {toast && <div className="toast" role="status">{toast}</div>}
    </main>
  );
}
