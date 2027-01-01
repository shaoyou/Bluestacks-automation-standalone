import { useEffect, useRef, useState } from "react";
import { AlignLeft, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, CircleStop, Copy, Crosshair, FileCode2, FolderOpen, ImagePlus, LocateFixed, LockKeyhole, MonitorSmartphone, PanelsTopLeft, Pencil, Play, PlayCircle, Plus, RefreshCw, Save, ScanText, Search, SquareDashedMousePointer, TerminalSquare, Trash2, Upload, X } from "lucide-react";
import { LogActions, LogPanel, PageHeading, PromptDialog, Toggle } from "../components/layout";
import { joinOrderedValues, newestFirstLog, parsePlanVariables, splitOrderedValues, updateVariables, type RunnerSelection, type ScriptVariable, type SharedProps } from "../app/shared";

type ImageRegion = { x: number; y: number; width: number; height: number };
type WheelTurn = { id: number; angle: string; seconds: string };
type CaptureMode = "template" | "region";
const DEBUG_SNIPPET_PLAN = "__debug_snippet__.json";
const EDITOR_INDENT = "  ";

// 界面只展示脚本名，实际读写仍使用带 .json 的文件名。
function planDisplayName(name: string) {
  return name.replace(/\.json$/i, "");
}

function OrderedMultiSelect({ options, value, onChange, ariaLabel, iconDir }: { options: string[]; value: string; onChange: (value: string) => void; ariaLabel: string; iconDir?: string }) {
  const [open, setOpen] = useState(false);
  const [icons, setIcons] = useState<Record<string, string>>({});
  const rootRef = useRef<HTMLDivElement>(null);
  const selected = splitOrderedValues(value);
  const allOptions = [...options];
  for (const item of selected) if (!allOptions.includes(item)) allOptions.push(item);
  const optionsKey = allOptions.join("\u0000");
  useEffect(() => {
    if (!iconDir) { setIcons({}); return; }
    let cancelled = false;
    const folder = iconDir.replace(/\/+$/, "");
    Promise.all(allOptions.map(async (option) => {
      try {
        const src = await window.bsManager.templatesImage(`${folder}/${option}.png`);
        return [option, src ?? ""] as const;
      } catch {
        return [option, ""] as const;
      }
    })).then((entries) => {
      if (cancelled) return;
      setIcons(Object.fromEntries(entries.filter(([, src]) => Boolean(src))));
    }).catch(() => { if (!cancelled) setIcons({}); });
    return () => { cancelled = true; };
  }, [iconDir, optionsKey]);
  useEffect(() => {
    if (!open) return;
    const handlePointerDown = (event: MouseEvent) => { if (!rootRef.current?.contains(event.target as Node)) setOpen(false); };
    const handleKeyDown = (event: KeyboardEvent) => { if (event.key === "Escape") setOpen(false); };
    document.addEventListener("mousedown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => { document.removeEventListener("mousedown", handlePointerDown); document.removeEventListener("keydown", handleKeyDown); };
  }, [open]);
  const commit = (next: string[]) => onChange(joinOrderedValues(next));
  const toggle = (option: string) => {
    if (selected.includes(option)) commit(selected.filter((item) => item !== option));
    else commit([...selected, option]);
  };
  const move = (index: number, delta: number) => {
    const target = index + delta;
    if (target < 0 || target >= selected.length) return;
    const next = [...selected];
    [next[index], next[target]] = [next[target], next[index]];
    commit(next);
  };
  return <div className="ordered-select" ref={rootRef}>
    <button type="button" className="ordered-select-trigger" aria-label={ariaLabel} aria-expanded={open} onClick={() => setOpen((current) => !current)}>
      <span>{selected.length ? `已选 ${selected.length} 项（按序号优先）` : "请选择（可多选）"}</span>
      <ChevronDown size={14} />
    </button>
    <div className="ordered-select-chips">
      {selected.length === 0 && <span className="ordered-select-empty">未选择，点击上方下拉选择</span>}
      {selected.map((item, index) => <div className="ordered-select-chip" key={item}>
        <span className="ordered-select-order">{index + 1}</span>
        {icons[item] ? <img className="ordered-select-chip-icon" src={icons[item]} alt="" /> : null}
        <span className="ordered-select-name">{item}</span>
        <button type="button" title="上移（提高优先级）" disabled={index === 0} onClick={() => move(index, -1)}><ChevronUp size={12} /></button>
        <button type="button" title="下移（降低优先级）" disabled={index === selected.length - 1} onClick={() => move(index, 1)}><ChevronDown size={12} /></button>
        <button type="button" title="移除" onClick={() => commit(selected.filter((_, itemIndex) => itemIndex !== index))}><X size={12} /></button>
      </div>)}
      {selected.length > 1 && <span className="ordered-select-hint">序号 1 优先级最高，按选择顺序从左到右执行</span>}
    </div>
    {open && <div className="ordered-select-menu" role="listbox" aria-multiselectable="true" aria-label={ariaLabel}>
      {allOptions.map((option) => {
        const index = selected.indexOf(option);
        return <button type="button" role="option" aria-selected={index >= 0} key={option} className={index >= 0 ? "selected" : ""} onClick={() => toggle(option)}>
          <span className="ordered-select-check">{index >= 0 ? index + 1 : ""}</span>
          {icons[option] ? <img className="ordered-select-icon" src={icons[option]} alt="" /> : <span className="ordered-select-icon ordered-select-icon-fallback">{option.slice(0, 1)}</span>}
          <span>{option}</span>
        </button>;
      })}
    </div>}
  </div>;
}

function VariableValueEditor({ variable, onChange, onCommit, ariaLabel }: { variable: ScriptVariable; onChange: (value: string) => void; onCommit?: () => void; ariaLabel: string }) {
  if (variable.options && variable.options.length > 0) {
    if (variable.multiple) return <OrderedMultiSelect options={variable.options} value={variable.value} onChange={onChange} ariaLabel={ariaLabel} iconDir={variable.icon_dir} />;
    const optionList = !variable.value || variable.options.includes(variable.value) ? variable.options : [variable.value, ...variable.options];
    return <select aria-label={ariaLabel} value={variable.value} onChange={(event) => onChange(event.target.value)}>
      <option value="">未选择</option>
      {optionList.map((option) => <option key={option} value={option}>{option}</option>)}
    </select>;
  }
  return <input aria-label={ariaLabel} value={variable.value} placeholder="value" onChange={(event) => onChange(event.target.value)} onBlur={onCommit} />;
}

type IndentResult = { source: string; start: number; end: number };

// Tab 缩进：单行选区/光标处插入两个空格；跨行选区整体缩进。
// Shift+Tab 则去掉当前行或选中行行首的一个 Tab/最多两个空格。
function indentText(source: string, start: number, end: number, outdent: boolean): IndentResult | null {
  const hasSelection = end > start;
  const multiLine = hasSelection && source.slice(start, end).includes("\n");
  if (!outdent && !multiLine) {
    const next = `${source.slice(0, start)}${EDITOR_INDENT}${source.slice(end)}`;
    return { source: next, start: start + EDITOR_INDENT.length, end: start + EDITOR_INDENT.length };
  }
  const firstLineStart = source.lastIndexOf("\n", start - 1) + 1;
  const lastLineProbe = hasSelection ? end - 1 : end;
  const lastLineStart = source.lastIndexOf("\n", lastLineProbe - 1) + 1;
  let blockEnd = source.indexOf("\n", lastLineStart);
  if (blockEnd < 0) blockEnd = source.length;
  const lines = source.slice(firstLineStart, blockEnd).split("\n");
  if (!outdent) {
    const indented = lines.map((line) => `${EDITOR_INDENT}${line}`).join("\n");
    return {
      source: source.slice(0, firstLineStart) + indented + source.slice(blockEnd),
      start: start + EDITOR_INDENT.length,
      end: end + EDITOR_INDENT.length * lines.length,
    };
  }
  let removedBeforeStart = 0;
  let removedBeforeEnd = 0;
  let offset = firstLineStart;
  const outdented = lines.map((line) => {
    const match = /^( {1,2}|\t)/.exec(line);
    const remove = match ? match[0].length : 0;
    if (offset < start) removedBeforeStart += remove;
    if (offset < end) removedBeforeEnd += remove;
    offset += line.length + 1;
    return line.slice(remove);
  });
  const next = source.slice(0, firstLineStart) + outdented.join("\n") + source.slice(blockEnd);
  if (next === source) return null;
  return {
    source: next,
    start: Math.max(firstLineStart, start - removedBeforeStart),
    end: Math.max(firstLineStart, end - removedBeforeEnd),
  };
}

type TextRange = { start: number; end: number };

function bracketRangeAtSelection(source: string, start: number, end: number): TextRange | null {
  const isBracket = (character: string) => character === "[" || character === "]" || character === "{" || character === "}";
  const selected = source.slice(start, end);
  let bracketIndex = -1;
  if (selected.length === 1 && isBracket(selected)) bracketIndex = start;
  if (bracketIndex < 0) {
    for (let offset = 0; offset < selected.length; offset += 1) {
      if (isBracket(selected[offset])) {
        bracketIndex = start + offset;
        break;
      }
    }
  }
  if (bracketIndex < 0 && start < source.length && isBracket(source[start])) bracketIndex = start;
  if (bracketIndex < 0 && start > 0 && isBracket(source[start - 1])) bracketIndex = start - 1;
  if (bracketIndex < 0) return null;

  const pairs = new Map<number, number>();
  const stack: number[] = [];
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < source.length; index += 1) {
    const character = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") quoted = false;
      continue;
    }
    if (character === "\"") {
      quoted = true;
      continue;
    }
    if (character === "[" || character === "{") {
      stack.push(index);
      continue;
    }
    if (character !== "]" && character !== "}") continue;
    const opener = stack.pop();
    if (opener === undefined) continue;
    const pairMatches = (source[opener] === "[" && character === "]") || (source[opener] === "{" && character === "}");
    if (!pairMatches) continue;
    pairs.set(opener, index);
    pairs.set(index, opener);
    if (opener === bracketIndex || index === bracketIndex) break;
  }
  const partner = pairs.get(bracketIndex);
  if (partner === undefined) return null;
  return { start: Math.min(bracketIndex, partner), end: Math.max(bracketIndex, partner) + 1 };
}

function findTextMatches(source: string, query: string, caseSensitive: boolean): TextRange[] {
  if (!query) return [];
  const haystack = caseSensitive ? source : source.toLowerCase();
  const needle = caseSensitive ? query : query.toLowerCase();
  const matches: TextRange[] = [];
  let offset = 0;
  while (offset <= haystack.length - needle.length) {
    const found = haystack.indexOf(needle, offset);
    if (found < 0) break;
    matches.push({ start: found, end: found + needle.length });
    offset = found + Math.max(1, needle.length);
  }
  return matches;
}

type FindHighlightSegment = { text: string; match: boolean; current: boolean };

function buildFindHighlights(source: string, matches: TextRange[], activeIndex: number): FindHighlightSegment[] {
  const segments: FindHighlightSegment[] = [];
  let cursor = 0;
  matches.forEach((match, index) => {
    if (match.start > cursor) segments.push({ text: source.slice(cursor, match.start), match: false, current: false });
    segments.push({ text: source.slice(match.start, match.end), match: true, current: index === activeIndex });
    cursor = match.end;
  });
  if (cursor < source.length) segments.push({ text: source.slice(cursor), match: false, current: false });
  return segments;
}

function syncEditorScroll(target: HTMLTextAreaElement, gutter: HTMLDivElement | null, highlight: HTMLPreElement | null) {
  if (gutter) gutter.scrollTop = target.scrollTop;
  if (highlight) highlight.style.transform = `translate(${-target.scrollLeft}px, ${-target.scrollTop}px)`;
}

function numberValue(value: string, fallback: number) {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : fallback;
}

function compactNumber(value: number) {
  return Number.isInteger(value) ? String(value) : String(Math.round(value * 1000) / 1000);
}

function imagePath(name: string) {
  return `../image_templates/${name}`;
}

function actionRemark(type: string, label: string) {
  return `${type}: ${label}`;
}

function actionsBounds(source: string) {
  const match = /"actions"\s*:\s*\[/.exec(source);
  if (!match || match.index === undefined) return null;
  const start = match.index + match[0].lastIndexOf("[");
  let depth = 0;
  let quoted = false;
  let escaped = false;
  for (let index = start; index < source.length; index += 1) {
    const character = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") quoted = false;
      continue;
    }
    if (character === "\"") quoted = true;
    else if (character === "[") depth += 1;
    else if (character === "]") {
      depth -= 1;
      if (depth === 0) return { start, end: index };
    }
  }
  return null;
}

type ActionRange = { start: number; end: number };

function actionRanges(source: string): ActionRange[] {
  const bounds = actionsBounds(source);
  if (!bounds) return [];
  const ranges: ActionRange[] = [];
  let objectDepth = 0;
  let arrayDepth = 0;
  let actionStart = -1;
  let quoted = false;
  let escaped = false;
  for (let index = bounds.start + 1; index < bounds.end; index += 1) {
    const character = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") quoted = false;
      continue;
    }
    if (character === "\"") quoted = true;
    else if (character === "{") {
      if (objectDepth === 0 && arrayDepth === 0) actionStart = index;
      objectDepth += 1;
    } else if (character === "}") {
      objectDepth -= 1;
      if (objectDepth === 0 && arrayDepth === 0 && actionStart >= 0) {
        ranges.push({ start: actionStart, end: index + 1 });
        actionStart = -1;
      }
    } else if (character === "[") arrayDepth += 1;
    else if (character === "]") arrayDepth -= 1;
  }
  return ranges;
}

function actionRangeAtCursor(source: string, cursor: number) {
  return actionRanges(source).find((range) => cursor >= range.start && cursor <= range.end) ?? null;
}

function parseActionSnippet(text: string): Record<string, unknown>[] {
  let raw = text.trim().replace(/^[\s,]+/, "").replace(/[\s,]+$/, "");
  if (!raw) throw new Error("选中的内容为空");
  const parseList = (candidate: string) => {
    const parsed = JSON.parse(candidate) as unknown;
    const list = Array.isArray(parsed) ? parsed : [parsed];
    if (!list.length) throw new Error("选中的内容没有动作");
    return list.map((item, index) => {
      if (!item || typeof item !== "object" || Array.isArray(item) || typeof (item as Record<string, unknown>).type !== "string") {
        throw new Error(`第 ${index + 1} 项不是有效的动作对象（缺少 type）`);
      }
      return item as Record<string, unknown>;
    });
  };
  try {
    return parseList(raw.startsWith("[") ? raw : `[${raw}]`);
  } catch (error) {
    // 也允许直接选中 `"actions": [ ... ]` 这一整段。
    if (error instanceof SyntaxError) {
      const actionsMatch = /^"?actions"?\s*:\s*([\s\S]+)$/.exec(raw);
      if (actionsMatch) {
        try {
          return parseList(actionsMatch[1]);
        } catch { /* 使用下面的原始错误 */ }
      }
    }
    throw error;
  }
}

function cursorIsInArray(source: string, cursor: number) {
  const stack: string[] = [];
  let quoted = false;
  let escaped = false;
  for (let index = 0; index < cursor; index += 1) {
    const character = source[index];
    if (quoted) {
      if (escaped) escaped = false;
      else if (character === "\\") escaped = true;
      else if (character === "\"") quoted = false;
      continue;
    }
    if (character === "\"") quoted = true;
    else if (character === "{" || character === "[") stack.push(character);
    else if (character === "}" || character === "]") stack.pop();
  }
  return stack.at(-1) === "[";
}

function insertActionAtCursor(source: string, cursor: number, action: Record<string, unknown>) {
  const bounds = actionsBounds(source);
  if (!bounds || cursor < bounds.start + 1 || cursor > bounds.end || !cursorIsInArray(source, cursor)) return null;
  const before = source.slice(bounds.start + 1, cursor).match(/\S(?=\s*$)/)?.[0] ?? "";
  const after = source.slice(cursor, bounds.end).match(/\S/)?.[0] ?? "";
  const lineStart = source.lastIndexOf("\n", cursor - 1) + 1;
  const indent = source.slice(lineStart, cursor).match(/^[\t ]*/)?.[0] ?? "  ";
  const formattedAction = JSON.stringify(action, null, 2).split("\n").map((line) => `${indent}${line}`).join("\n");
  const prefix = before && before !== "[" && before !== "," ? "," : "";
  const suffix = after && after !== "]" && after !== "," ? "," : "";
  const insertion = `${prefix}\n${formattedAction}${suffix}${after && after !== "]" ? `\n${indent}` : ""}`;
  return { source: `${source.slice(0, cursor)}${insertion}${source.slice(cursor)}`, cursor: cursor + insertion.length };
}

function ScreenshotSelector({
  image,
  mode,
  onClose,
  onSelect,
}: {
  image: string;
  mode: CaptureMode;
  onClose: () => void;
  onSelect: (region: ImageRegion, templateName?: string) => void;
}) {
  const imageRef = useRef<HTMLImageElement>(null);
  const [selection, setSelection] = useState<ImageRegion | null>(null);
  const [templateName, setTemplateName] = useState("captured_template");
  const dragStart = useRef<{ x: number; y: number } | null>(null);
  const toImagePoint = (event: React.MouseEvent<HTMLImageElement>) => {
    const element = imageRef.current;
    if (!element || !element.naturalWidth || !element.naturalHeight) return null;
    const bounds = element.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(element.naturalWidth, Math.round((event.clientX - bounds.left) * element.naturalWidth / bounds.width))),
      y: Math.max(0, Math.min(element.naturalHeight, Math.round((event.clientY - bounds.top) * element.naturalHeight / bounds.height))),
    };
  };
  const updateSelection = (point: { x: number; y: number }) => {
    const start = dragStart.current;
    if (!start) return;
    setSelection({
      x: Math.min(start.x, point.x),
      y: Math.min(start.y, point.y),
      width: Math.abs(point.x - start.x),
      height: Math.abs(point.y - start.y),
    });
  };
  const overlayStyle = () => {
    const element = imageRef.current;
    if (!selection || !element || !element.naturalWidth) return { display: "none" };
    return {
      left: `${selection.x / element.naturalWidth * 100}%`,
      top: `${selection.y / element.naturalHeight * 100}%`,
      width: `${selection.width / element.naturalWidth * 100}%`,
      height: `${selection.height / element.naturalHeight * 100}%`,
    };
  };
  return <div className="capture-modal-backdrop" role="dialog" aria-modal="true" aria-label={mode === "template" ? "框选图像模板" : "框选搜索区域"}>
    <section className="capture-modal">
      <header><div><strong>{mode === "template" ? "框选图像模板" : "框选图像搜索区域"}</strong><span>拖动鼠标框选设备截图中的区域</span></div><button className="icon-button" title="关闭" onClick={onClose}><X size={17} /></button></header>
      <div className="capture-canvas">
        <div className="capture-image-wrap">
          <img ref={imageRef} src={image} alt="设备截图" draggable={false} onMouseDown={(event) => { const point = toImagePoint(event); if (!point) return; dragStart.current = point; setSelection({ x: point.x, y: point.y, width: 0, height: 0 }); }} onMouseMove={(event) => { const point = toImagePoint(event); if (point) updateSelection(point); }} onMouseUp={(event) => { const point = toImagePoint(event); if (point) updateSelection(point); dragStart.current = null; }} />
          <i className="capture-selection" style={overlayStyle()} />
        </div>
      </div>
      <footer><span>{selection && selection.width > 0 && selection.height > 0 ? `x=${selection.x}, y=${selection.y}, ${selection.width} x ${selection.height}` : "尚未选择区域"}</span>{mode === "template" && <input className="capture-name-input" aria-label="模板文件名" value={templateName} onChange={(event) => setTemplateName(event.target.value)} />}<div><button className="button secondary" onClick={onClose}>取消</button><button className="button primary" disabled={!selection || selection.width < 1 || selection.height < 1 || (mode === "template" && !templateName.trim())} onClick={() => selection && onSelect(selection, templateName)}>{mode === "template" ? "裁剪并保存" : "使用此区域"}</button></div></footer>
    </section>
  </div>;
}

export function ScriptsPage(props: SharedProps) {
  const dirty = props.source !== props.savedSource;
  const editorLineCount = Math.max(1, props.source.split("\n").length);
  const [templates, setTemplates] = useState<string[]>([]);
  const [variables, setVariables] = useState<ScriptVariable[]>([]);
  const [quickX, setQuickX] = useState("540");
  const [quickY, setQuickY] = useState("960");
  const [quickSeconds, setQuickSeconds] = useState("1");
  const [quickText, setQuickText] = useState("START");
  const [quickTextLang, setQuickTextLang] = useState("eng");
  const [quickTextTimeout, setQuickTextTimeout] = useState("8");
  const [quickTemplate, setQuickTemplate] = useState("");
  const [quickThreshold, setQuickThreshold] = useState("0.92");
  const [quickImageTimeout, setQuickImageTimeout] = useState("8");
  const [previewOnly, setPreviewOnly] = useState(false);
  const [planDialog, setPlanDialog] = useState<{ mode: "rename" | "copy"; defaultValue: string } | null>(null);
  const [logSource, setLogSource] = useState<"debug" | "picker">("debug");
  const debugTaskId = "editor-debug";
  const logTaskId = logSource === "debug" ? debugTaskId : "click-picker";
  const logText = props.logs[logTaskId] ?? "";
  const [editorDevice, setEditorDevice] = useState(() => {
    try { return window.localStorage.getItem("scripts-editor-device") ?? ""; } catch { return ""; }
  });
  const [captureImage, setCaptureImage] = useState("");
  const [captureMode, setCaptureMode] = useState<CaptureMode | null>(null);
  const [captureSize, setCaptureSize] = useState({ width: 1080, height: 1920 });
  const [region, setRegion] = useState<ImageRegion | null>(null);
  const [wheelCenterX, setWheelCenterX] = useState("540");
  const [wheelBottomInset, setWheelBottomInset] = useState("200");
  const [wheelSeconds, setWheelSeconds] = useState("2");
  const [wheelDistance, setWheelDistance] = useState("180");
  const [wheelAngle, setWheelAngle] = useState("0");
  const [wheelTurns, setWheelTurns] = useState<WheelTurn[]>([]);
  const turnCounter = useRef(0);
  const editorRef = useRef<HTMLTextAreaElement>(null);
  const gutterRef = useRef<HTMLDivElement>(null);
  const highlightRef = useRef<HTMLPreElement>(null);
  const findInputRef = useRef<HTMLInputElement>(null);
  const editorSelection = useRef({ start: 0, end: 0 });
  const [findOpen, setFindOpen] = useState(false);
  const [findQuery, setFindQuery] = useState("");
  const [replaceQuery, setReplaceQuery] = useState("");
  const [findMatchIndex, setFindMatchIndex] = useState(0);
  const [findCaseSensitive, setFindCaseSensitive] = useState(false);
  const [locatedPlan, setLocatedPlan] = useState<string | null>(null);
  const findMatches = findTextMatches(props.source, findQuery, findCaseSensitive);
  const activeFindMatch = findMatches.length ? Math.min(findMatchIndex, findMatches.length - 1) : 0;
  const findHighlightSegments = findOpen && findMatches.length ? buildFindHighlights(props.source, findMatches, activeFindMatch) : [];
  const planScrollRef = useRef<HTMLDivElement>(null);
  const locateTimer = useRef<number | null>(null);
  useEffect(() => { void window.bsManager.templatesList().then(setTemplates); }, []);
  useEffect(() => { if (!editorDevice && props.devices.length === 1) setEditorDevice(props.devices[0]); }, [editorDevice, props.devices]);
  useEffect(() => {
    try { window.localStorage.setItem("scripts-editor-device", editorDevice); } catch { /* 隐私模式或存储不可用时忽略 */ }
  }, [editorDevice]);
  useEffect(() => {
    if (editorDevice && props.devices.length > 0 && !props.devices.includes(editorDevice)) setEditorDevice("");
  }, [editorDevice, props.devices]);
  useEffect(() => { editorSelection.current = { start: 0, end: 0 }; }, [props.activePlan]);
  useEffect(() => {
    window.requestAnimationFrame(() => {
      const editor = editorRef.current;
      if (editor) syncEditorScroll(editor, gutterRef.current, highlightRef.current);
    });
  }, [props.activePlan, props.source]);
  useEffect(() => {
    try {
      const raw = (JSON.parse(props.source) as { variables?: unknown }).variables;
      setVariables(parsePlanVariables(raw));
    } catch { setVariables([]); }
  }, [props.activePlan, props.source]);
  const applyVariables = () => {
    try { props.setSource(updateVariables(props.source, variables.filter((item) => item.name.trim()))); props.setNotice("设置已写入编辑器，请保存计划"); }
    catch { props.setNotice("设置未写入：当前 JSON 无法解析"); }
  };
  const refresh = async () => {
    try { const refreshed = await props.refreshPlans(); if (props.activePlan && refreshed.includes(props.activePlan)) await props.loadPlan(props.activePlan); props.setNotice("计划列表已刷新"); }
    catch (error) { props.setNotice(`刷新失败: ${String(error)}`); }
  };
  const locateActivePlan = () => {
    const container = planScrollRef.current;
    if (!container || !props.activePlan) return props.setNotice("当前没有选中的脚本");
    const selected = container.querySelector<HTMLButtonElement>(".plan-item.selected");
    if (!selected) return props.setNotice("当前脚本不在列表中");
    const containerRect = container.getBoundingClientRect();
    const itemRect = selected.getBoundingClientRect();
    if (itemRect.top < containerRect.top || itemRect.bottom > containerRect.bottom) {
      container.scrollTop += itemRect.top - containerRect.top - (container.clientHeight - itemRect.height) / 2;
    }
    selected.focus({ preventScroll: true });
    setLocatedPlan(props.activePlan);
    if (locateTimer.current !== null) window.clearTimeout(locateTimer.current);
    locateTimer.current = window.setTimeout(() => setLocatedPlan(null), 1100);
  };
  const confirmPlanDialog = async (value: string) => {
    const source = props.activePlan;
    const dialog = planDialog;
    setPlanDialog(null);
    if (!source || !dialog) return;
    try {
      if (dialog.mode === "rename") {
        const renamed = await window.bsManager.plansRename(source, value);
        await props.refreshPlans();
        await props.loadPlan(renamed);
        props.setNotice(`已重命名为 ${renamed}`);
      } else {
        const copied = await window.bsManager.plansCopy(source, value);
        await props.refreshPlans();
        await props.loadPlan(copied);
        props.setNotice(`已复制为 ${copied}`);
      }
    } catch (error) {
      props.setNotice(`${dialog.mode === "rename" ? "重命名" : "复制"}失败: ${String(error)}`);
    }
  };
  const numeric = numberValue;
  const append = (action: Record<string, unknown>) => {
    if (!props.activePlan) return props.setNotice("请先选择计划文件");
    const editor = editorRef.current;
    const scrollTop = editor?.scrollTop ?? 0;
    const scrollLeft = editor?.scrollLeft ?? 0;
    const insertion = insertActionAtCursor(props.source, editorSelection.current.start, action);
    if (!insertion) return props.setNotice("请将光标放在 actions 数组内，再插入动作");
    props.setSource(insertion.source);
    props.setNotice("动作已插入当前光标位置，请保存");
    editorSelection.current = { start: insertion.cursor, end: insertion.cursor };
    window.requestAnimationFrame(() => {
      const target = editorRef.current;
      if (!target) return;
      target.focus({ preventScroll: true });
      target.setSelectionRange(insertion.cursor, insertion.cursor);
      // 保持插入前的可视位置，不跟随光标跳到新插入代码的末尾。
      target.scrollTop = scrollTop;
      target.scrollLeft = scrollLeft;
      syncEditorScroll(target, gutterRef.current, highlightRef.current);
    });
  };
  const imageSearchRegion = region ?? { x: 0, y: 0, width: captureSize.width, height: captureSize.height };
  const insertImage = (kind: "find_image" | "find_image_click" | "if_image") => {
    if (!quickTemplate) return props.setNotice("请先选择图像模板");
    const template = imagePath(quickTemplate);
    const threshold = Math.min(1, Math.max(0.1, numeric(quickThreshold, 0.92)));
    const timeout = Math.max(0.1, numeric(quickImageTimeout, 8));
    if (kind === "if_image") {
      append({ type: kind, template, match_profile: "accurate", threshold, timeout_sec: timeout, interval_sec: 0.6, confirm_attempts: 2, confirm_interval_sec: 0.15, region: imageSearchRegion, remark: actionRemark("if_image", quickTemplate), then_actions: [{ type: "click_match", remark: "点击当前命中的图标" }], else_actions: [{ type: "wait", seconds: 0.5, remark: "未识别到图标后的分支" }] });
      return;
    }
    append({ type: kind, template, threshold, timeout_sec: timeout, interval_sec: 0.6, region: imageSearchRegion, ...(kind === "find_image_click" && previewOnly ? { preview_only: true } : {}), remark: actionRemark(kind, quickTemplate) });
  };
  const capture = async (mode: CaptureMode) => {
    if (!editorDevice) return props.setNotice("请先选择设备");
    try {
      const image = await window.bsManager.screenshot({ adbPath: props.settings.adbPath, hdcPath: props.settings.hdcPath }, editorDevice);
      const dimensions = await new Promise<{ width: number; height: number }>((resolve, reject) => {
        const source = new Image();
        source.onload = () => resolve({ width: source.naturalWidth, height: source.naturalHeight });
        source.onerror = () => reject(new Error("截图加载失败"));
        source.src = image;
      });
      setCaptureImage(image);
      setCaptureSize(dimensions);
      setCaptureMode(mode);
    } catch (error) { props.setNotice(`抓取设备截图失败: ${String(error)}`); }
  };
  const saveTemplate = async (selection: ImageRegion, suggestedName = "captured_template") => {
    try {
      const source = new Image();
      source.src = captureImage;
      await new Promise<void>((resolve, reject) => { source.onload = () => resolve(); source.onerror = () => reject(new Error("截图加载失败")); });
      const suggested = suggestedName.trim();
      if (!suggested) return props.setNotice("请输入模板文件名");
      const canvas = document.createElement("canvas");
      canvas.width = selection.width;
      canvas.height = selection.height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("无法创建图片画布");
      context.drawImage(source, selection.x, selection.y, selection.width, selection.height, 0, 0, selection.width, selection.height);
      const saved = await window.bsManager.templatesSaveCapture(suggested, canvas.toDataURL("image/png"));
      const name = saved.split("/").pop() ?? "";
      setQuickTemplate(name);
      setTemplates(await window.bsManager.templatesList());
      setCaptureMode(null);
      props.setNotice(`已保存模板: ${saved}`);
    } catch (error) { props.setNotice(`保存模板失败: ${String(error)}`); }
  };
  const setSearchRegion = (selection: ImageRegion) => {
    setRegion(selection);
    if (quickThreshold === "0.92") setQuickThreshold("0.88");
    setCaptureMode(null);
    props.setNotice(`已设置图像搜索区域: x=${selection.x}, y=${selection.y}, ${selection.width} x ${selection.height}`);
  };
  const wheelCenterY = Math.max(0, captureSize.height - Math.round(numeric(wheelBottomInset, 200)));
  const wheelTrace = (steps: Array<{ angle: number; seconds: number }>) => {
    const centerX = Math.round(numeric(wheelCenterX, captureSize.width / 2));
    const distance = Math.max(1, Math.round(numeric(wheelDistance, 180)));
    let elapsed = 0;
    const points: Array<{ x: number; y: number; t_ms: number }> = [{ x: centerX, y: wheelCenterY, t_ms: 0 }];
    for (const step of steps) {
      const duration = Math.max(100, Math.round(step.seconds * 1000));
      const radians = step.angle * Math.PI / 180;
      const x = centerX + Math.round(Math.cos(radians) * distance);
      const y = wheelCenterY - Math.round(Math.sin(radians) * distance);
      points.push({ x, y, t_ms: Math.min(elapsed + 100, elapsed + duration) });
      elapsed += duration;
      if (points.at(-1)?.t_ms !== elapsed) points.push({ x, y, t_ms: elapsed });
    }
    const maxSegmentMs = Math.max(1000, ...steps.map((step) => Math.max(100, Math.round(step.seconds * 1000))));
    append({ type: "trace", remark: steps.map((step) => `${compactNumber(step.angle)}度${compactNumber(step.seconds)}秒`).join(" -> "), points, mode: "motion", min_segment_ms: 1, max_segment_ms: maxSegmentMs });
  };
  const insertDirection = (angle: number) => {
    const centerX = Math.round(numeric(wheelCenterX, captureSize.width / 2));
    const distance = Math.max(1, Math.round(numeric(wheelDistance, 180)));
    const seconds = Math.max(0.1, numeric(wheelSeconds, 2));
    append({
      type: "joystick",
      x: centerX,
      y: wheelCenterY,
      angle,
      seconds,
      distance,
      remark: `${compactNumber(angle)}度${compactNumber(seconds)}秒`,
    });
  };
  const addTurn = (angle = numeric(wheelAngle, 0)) => setWheelTurns((current) => [...current, { id: ++turnCounter.current, angle: compactNumber(angle), seconds: compactNumber(Math.max(0.1, numeric(wheelSeconds, 2))) }]);
  const startPicker = () => {
    if (!props.runtime || !editorDevice) return props.setNotice("请先选择设备");
    if (editorDevice.includes("[HarmonyOS/HDC]") || editorDevice.startsWith("hdc:")) {
      return props.setNotice("屏幕取点暂不支持 HDC 设备，请选择该设备的 ADB 连接");
    }
    props.setPickedCoordinates([]);
    void props.startTask("click-picker", [`${props.runtime.root}/record_touch.py`, "--output", `${props.runtime.root}/diagnostics/editor_click_picker.json`, "--adb", props.settings.adbPath, "--device", editorDevice, "--print-clicks-only"]);
  };
  const runSnippet = async () => {
    const runtime = props.runtime;
    if (!runtime || !props.activePlan) return props.setNotice("请先选择计划文件");
    if (props.running[debugTaskId]) return props.setNotice("调试正在运行，请先停止");
    const editor = editorRef.current;
    const start = editor?.selectionStart ?? editorSelection.current.start;
    const end = editor?.selectionEnd ?? editorSelection.current.end;
    let actions: Record<string, unknown>[] = [];
    let scope = "";
    try {
      if (end > start) {
        actions = parseActionSnippet(props.source.slice(start, end));
        scope = `选中的 ${actions.length} 个动作`;
      } else {
        const range = actionRangeAtCursor(props.source, start);
        if (!range) return props.setNotice("请把光标放在 actions 数组中的动作内，或先选中要运行的代码");
        actions = parseActionSnippet(props.source.slice(range.start, range.end));
        scope = `光标所在的 ${actions.length} 个动作`;
      }
    } catch (error) {
      return props.setNotice(`无法运行片段: ${error instanceof Error ? error.message : String(error)}`);
    }
    let base: unknown;
    try { base = JSON.parse(props.source); } catch { return props.setNotice("当前脚本 JSON 无法解析，请先修正语法后再运行片段"); }
    if (!base || typeof base !== "object" || Array.isArray(base)) return props.setNotice("当前脚本根节点必须是 JSON 对象");
    const tempPlan = { ...(base as Record<string, unknown>), actions };
    try {
      await window.bsManager.plansSave(DEBUG_SNIPPET_PLAN, JSON.stringify(tempPlan, null, 2));
      const args = [`${runtime.root}/adb_bot.py`, "--plan", `${runtime.plansDir}/${DEBUG_SNIPPET_PLAN}`, "--adb", props.settings.adbPath, "--hdc", props.settings.hdcPath];
      if (editorDevice) args.push("--device", editorDevice);
      props.setNotice(editorDevice ? `正在 ${editorDevice} 上运行${scope}` : `未指定设备，将自动选择设备运行${scope}`);
      await props.startTask(debugTaskId, args);
    } catch (error) {
      props.setNotice(`片段调试启动失败: ${String(error)}`);
    }
  };
  const selectMatchingBracket = (event: React.MouseEvent<HTMLTextAreaElement>) => {
    const target = event.currentTarget;
    const range = bracketRangeAtSelection(props.source, target.selectionStart, target.selectionEnd);
    if (!range) return;
    event.preventDefault();
    target.setSelectionRange(range.start, range.end);
    editorSelection.current = { start: range.start, end: range.end };
  };
  const scrollFindMatchIntoView = (target: HTMLTextAreaElement, source: string, start: number) => {
    const lineIndex = source.slice(0, start).split("\n").length - 1;
    const style = getComputedStyle(target);
    const lineHeight = parseFloat(style.lineHeight) || 20;
    const paddingTop = parseFloat(style.paddingTop) || 0;
    const lineTop = paddingTop + lineIndex * lineHeight;
    if (lineTop < target.scrollTop || lineTop + lineHeight > target.scrollTop + target.clientHeight - lineHeight) {
      target.scrollTop = Math.max(0, lineTop - target.clientHeight / 2 + lineHeight / 2);
    }
    syncEditorScroll(target, gutterRef.current, highlightRef.current);
  };
  const selectFindRange = (source: string, range: TextRange) => {
    const target = editorRef.current;
    if (!target) return;
    target.setSelectionRange(range.start, range.end);
    editorSelection.current = { start: range.start, end: range.end };
    scrollFindMatchIntoView(target, source, range.start);
  };
  const jumpFind = (delta: number) => {
    if (!findMatches.length) return;
    const next = (activeFindMatch + delta + findMatches.length) % findMatches.length;
    setFindMatchIndex(next);
    selectFindRange(props.source, findMatches[next]);
  };
  const replaceCurrent = () => {
    if (!findMatches.length) return;
    const match = findMatches[activeFindMatch];
    const nextSource = `${props.source.slice(0, match.start)}${replaceQuery}${props.source.slice(match.end)}`;
    const caret = match.start + replaceQuery.length;
    props.setSource(nextSource);
    editorSelection.current = { start: caret, end: caret };
    const nextMatches = findTextMatches(nextSource, findQuery, findCaseSensitive);
    const nextIndex = nextMatches.findIndex((item) => item.start >= caret);
    const targetIndex = nextIndex >= 0 ? nextIndex : 0;
    setFindMatchIndex(targetIndex);
    window.requestAnimationFrame(() => {
      const target = editorRef.current;
      if (!target) return;
      if (nextMatches.length) {
        const nextMatch = nextMatches[targetIndex];
        target.setSelectionRange(nextMatch.start, nextMatch.end);
        editorSelection.current = { start: nextMatch.start, end: nextMatch.end };
        scrollFindMatchIntoView(target, nextSource, nextMatch.start);
      } else {
        target.setSelectionRange(caret, caret);
        scrollFindMatchIntoView(target, nextSource, caret);
      }
    });
  };
  const replaceAll = () => {
    if (!findMatches.length) return;
    let result = "";
    let cursor = 0;
    for (const match of findMatches) {
      result += props.source.slice(cursor, match.start) + replaceQuery;
      cursor = match.end;
    }
    result += props.source.slice(cursor);
    props.setSource(result);
    const caret = Math.min(editorRef.current?.selectionStart ?? 0, result.length);
    editorSelection.current = { start: caret, end: caret };
    setFindMatchIndex(0);
    props.setNotice(`已全部替换 ${findMatches.length} 处`);
    window.requestAnimationFrame(() => editorRef.current?.setSelectionRange(caret, caret));
  };
  const openFind = () => {
    if (!findOpen) {
      const editor = editorRef.current;
      const selected = editor ? props.source.slice(editor.selectionStart, editor.selectionEnd) : "";
      if (selected && !selected.includes("\n")) setFindQuery(selected);
    }
    setFindOpen(true);
    window.requestAnimationFrame(() => {
      findInputRef.current?.focus();
      findInputRef.current?.select();
    });
  };
  const closeFind = () => {
    setFindOpen(false);
    window.requestAnimationFrame(() => editorRef.current?.focus({ preventScroll: true }));
  };
  useEffect(() => {
    const handleFindShortcut = (event: KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "f") return;
      event.preventDefault();
      openFind();
    };
    window.addEventListener("keydown", handleFindShortcut);
    return () => window.removeEventListener("keydown", handleFindShortcut);
  }, [findOpen, props.source]);
  useEffect(() => {
    if (!findOpen) return;
    if (!findMatches.length) {
      setFindMatchIndex(0);
      return;
    }
    const caret = editorRef.current?.selectionStart ?? 0;
    const foundIndex = findMatches.findIndex((match) => match.start >= caret);
    const nextIndex = foundIndex >= 0 ? foundIndex : 0;
    setFindMatchIndex(nextIndex);
    selectFindRange(props.source, findMatches[nextIndex]);
  }, [findOpen, findQuery, findCaseSensitive]);
  useEffect(() => () => {
    if (locateTimer.current !== null) window.clearTimeout(locateTimer.current);
  }, []);
  const applyTabIndent = (event: React.KeyboardEvent<HTMLTextAreaElement>) => {
    event.preventDefault();
    const result = indentText(props.source, event.currentTarget.selectionStart, event.currentTarget.selectionEnd, event.shiftKey);
    if (!result) return;
    props.setSource(result.source);
    editorSelection.current = { start: result.start, end: result.end };
    window.requestAnimationFrame(() => {
      const target = editorRef.current;
      if (!target) return;
      target.focus({ preventScroll: true });
      target.setSelectionRange(result.start, result.end);
    });
  };
  const formatEditor = () => {
    if (!props.activePlan) return props.setNotice("请先选择计划文件");
    const editor = editorRef.current;
    const scrollTop = editor?.scrollTop ?? 0;
    const scrollLeft = editor?.scrollLeft ?? 0;
    let formatted = "";
    try {
      formatted = `${JSON.stringify(JSON.parse(props.source), null, 2)}\n`;
    } catch (error) {
      return props.setNotice(`格式化失败: JSON 格式错误 ${error instanceof Error ? error.message : String(error)}`);
    }
    if (formatted === props.source) return props.setNotice("脚本已经是标准格式");
    props.setSource(formatted);
    // 格式化后原有光标位置已失效，避免快捷插入落到错误位置。
    editorSelection.current = { start: 0, end: 0 };
    props.setNotice("已格式化，请保存");
    window.requestAnimationFrame(() => {
      const target = editorRef.current;
      if (!target) return;
      target.scrollTop = scrollTop;
      target.scrollLeft = scrollLeft;
      syncEditorScroll(target, gutterRef.current, highlightRef.current);
    });
  };
  const debug = () => {
    if (!props.runtime || !props.activePlan) return props.setNotice("请先选择计划文件");
    if (dirty) return props.setNotice("请先保存计划，再进行调试运行");
    const args = [`${props.runtime.root}/adb_bot.py`, "--plan", `${props.runtime.plansDir}/${props.activePlan}`, "--adb", props.settings.adbPath, "--hdc", props.settings.hdcPath];
    if (editorDevice) args.push("--device", editorDevice);
    props.setNotice(editorDevice ? `正在 ${editorDevice} 上调试运行 ${props.activePlan}` : `未指定设备，将自动选择设备调试运行 ${props.activePlan}`);
    void props.startTask(debugTaskId, args);
  };
  return <div className="page scripts-page">
    <PageHeading title="脚本工作区" detail="编辑 JSON 计划，并从设备取点、裁图和生成常用自动化动作。"><button className="button secondary" onClick={props.createPlan}><Plus size={16} />新建</button><button className="button secondary" title="打开脚本保存的 plans 目录" onClick={() => void window.bsManager.plansOpenFolder().catch((error) => props.setNotice(`打开目录失败: ${String(error)}`))}><FolderOpen size={16} />打开目录</button><button className="button secondary" onClick={() => void props.refreshDevices()}><RefreshCw size={16} />刷新设备</button><span className="heading-debug-group"><label className="heading-select" title="调试运行、截图和取点使用的设备"><span>调试设备</span><select aria-label="调试设备" disabled={props.running[debugTaskId]} value={editorDevice} onChange={(event) => setEditorDevice(event.target.value)}><option value="">自动</option>{props.devices.map((device) => <option key={device}>{device}</option>)}</select></label>{props.running[debugTaskId] ? <button className="button danger" onClick={() => void window.bsManager.stopTask(debugTaskId)}><CircleStop size={16} />停止调试</button> : <><button className="button secondary" disabled={!props.activePlan} title="仅运行选中的动作；未选中时运行光标所在的动作。无需保存，支持 Ctrl/Cmd+Enter" onClick={() => void runSnippet()}><PlayCircle size={16} />运行片段</button><button className="button secondary" disabled={!props.activePlan || dirty} title={editorDevice ? `在 ${editorDevice} 上调试运行` : "自动选择第一个可用设备调试运行"} onClick={debug}><Play size={16} />调试运行</button></>}</span><button className="button secondary" onClick={() => document.querySelector(".script-log")?.scrollIntoView({ behavior: "smooth", block: "start" })}><TerminalSquare size={16} />日志</button><button className="button primary" disabled={!props.activePlan || !dirty} onClick={() => void props.savePlan()}><Save size={16} />保存</button></PageHeading>
    <div className="script-layout">
      <section className="plan-list panel"><div className="panel-title"><span>计划文件</span><div className="panel-title-actions"><button className="icon-button" title="刷新" onClick={() => void refresh()}><RefreshCw size={15} /></button><button className="icon-button" title="定位当前脚本" aria-label="定位当前脚本" disabled={!props.activePlan} onClick={locateActivePlan}><LocateFixed size={15} /></button></div></div><div className="plan-scroll" ref={planScrollRef}>{props.plans.map((name) => <button key={name} className={["plan-item", name === props.activePlan ? "selected" : "", name === locatedPlan ? "located" : ""].filter(Boolean).join(" ")} title={name} onClick={() => void props.loadPlan(name)}><FileCode2 size={16} /><span>{planDisplayName(name)}</span></button>)}</div><div className="list-footer plan-list-footer"><button className="button quiet" disabled={!props.activePlan || dirty} title={dirty ? "请先保存当前修改" : "重命名当前脚本"} onClick={() => setPlanDialog({ mode: "rename", defaultValue: planDisplayName(props.activePlan ?? "") })}><Pencil size={14} />重命名</button><button className="button quiet" disabled={!props.activePlan || dirty} title={dirty ? "请先保存当前修改" : "复制当前脚本"} onClick={() => setPlanDialog({ mode: "copy", defaultValue: `${planDisplayName(props.activePlan ?? "")}_copy` })}><Copy size={14} />复制</button><button className="button quiet danger" disabled={!props.activePlan} onClick={() => void props.deletePlan()}><Trash2 size={15} />删除</button></div></section>
      <section className="editor-column"><div className="editor-toolbar"><div><span className="eyebrow">JSON 计划</span><strong title={props.activePlan ?? undefined}>{props.activePlan ? planDisplayName(props.activePlan) : "未选择计划"}</strong>{dirty && <span className="dirty-mark">未保存</span>}</div><div className="editor-toolbar-actions"><button className="button quiet" disabled={!props.activePlan} title="按标准 JSON 格式整理缩进和换行" onClick={formatEditor}><AlignLeft size={15} />格式化</button><button className="button quiet" onClick={() => void window.bsManager.templatesImport().then(async (value) => { if (value) { setTemplates(await window.bsManager.templatesList()); props.setNotice(`模板已导入: ${value}`); } })}><Upload size={15} />导入模板</button></div></div>{findOpen && <div className="editor-find-bar" onKeyDown={(event) => { if (event.key === "Escape") { event.preventDefault(); closeFind(); } }}>
        <div className="editor-find-field">
          <Search size={15} />
          <input ref={findInputRef} className="editor-find-input" aria-label="查找内容" placeholder="查找" value={findQuery} onChange={(event) => { setFindQuery(event.target.value); setFindMatchIndex(0); }} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); jumpFind(event.shiftKey ? -1 : 1); } else if (event.key === "Escape") { event.preventDefault(); closeFind(); } }} />
          <span className="editor-find-count">{findQuery ? (findMatches.length ? `${activeFindMatch + 1}/${findMatches.length}` : "无匹配") : ""}</span>
          <button className="icon-button" title="上一个（Shift+Enter）" disabled={!findMatches.length} onClick={() => jumpFind(-1)}><ChevronUp size={15} /></button>
          <button className="icon-button" title="下一个（Enter）" disabled={!findMatches.length} onClick={() => jumpFind(1)}><ChevronDown size={15} /></button>
          <button className={`button quiet editor-find-case ${findCaseSensitive ? "active" : ""}`} title="区分大小写" onClick={() => { setFindCaseSensitive((value) => !value); setFindMatchIndex(0); }}>Aa</button>
        </div>
        <div className="editor-find-field">
          <input className="editor-find-input" aria-label="替换为" placeholder="替换为" value={replaceQuery} onChange={(event) => setReplaceQuery(event.target.value)} onKeyDown={(event) => { if (event.key === "Enter") { event.preventDefault(); replaceCurrent(); } else if (event.key === "Escape") { event.preventDefault(); closeFind(); } }} />
          <button className="button quiet" disabled={!findMatches.length} onClick={replaceCurrent}>替换</button>
          <button className="button quiet" disabled={!findMatches.length} onClick={replaceAll}>全部替换</button>
          <button className="icon-button" title="关闭查找" aria-label="关闭查找" onClick={closeFind}><X size={15} /></button>
        </div>
      </div>}<div className="code-editor-body"><div ref={gutterRef} className="code-gutter" aria-hidden="true">{Array.from({ length: editorLineCount }, (_, index) => index + 1).join("\n")}</div><div className="code-editor-stage">{findHighlightSegments.length > 0 && <div className="code-highlight-viewport" aria-hidden="true"><pre ref={highlightRef} className="code-highlight">{findHighlightSegments.map((segment, index) => segment.match ? <mark key={index} className={`code-find-highlight${segment.current ? " current" : ""}`}>{segment.text}</mark> : <span key={index}>{segment.text}</span>)}</pre></div>}<textarea ref={editorRef} className="code-editor" aria-label="脚本 JSON 编辑器" spellCheck={false} wrap="off" value={props.source} onScroll={(event) => syncEditorScroll(event.currentTarget, gutterRef.current, highlightRef.current)} onSelect={(event) => { editorSelection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }; }} onBlur={(event) => { editorSelection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }; }} onChange={(event) => { editorSelection.current = { start: event.currentTarget.selectionStart, end: event.currentTarget.selectionEnd }; props.setSource(event.target.value); props.setNotice("正在编辑"); }} onDoubleClick={selectMatchingBracket} onKeyDown={(event) => { if (event.key === "Tab") { applyTabIndent(event); return; } if ((event.metaKey || event.ctrlKey) && event.key === "Enter") { event.preventDefault(); void runSnippet(); } }} /></div></div></section>
      <aside className="inspector">
        <section className="panel script-device-panel"><div className="panel-title"><span>编辑设备</span><span className={`run-state ${props.running[debugTaskId] ? "live" : ""}`}>{props.running[debugTaskId] ? "调试中" : "待命"}</span></div><div><select aria-label="编辑设备" value={editorDevice} onChange={(event) => setEditorDevice(event.target.value)}><option value="">选择设备</option>{props.devices.map((device) => <option key={device}>{device}</option>)}</select><div className="picker-actions">{!props.running["click-picker"] ? <button className="button secondary" onClick={startPicker}><Crosshair size={15} />开始取点</button> : <button className="button danger" onClick={() => void window.bsManager.stopTask("click-picker")}><CircleStop size={15} />停止取点</button>}<button className="button quiet" disabled={!props.pickedCoordinates.length} onClick={() => props.setPickedCoordinates([])}><Trash2 size={14} />清空</button></div>{props.pickedCoordinates.length > 0 && <div className="coordinate-list">{props.pickedCoordinates.map((point, index) => <div key={`${point.capturedAt}-${index}`}><code>x={point.x}, y={point.y}</code><span><button className="icon-button" title="插入点击" onClick={() => append({ type: "click", x: point.x, y: point.y, remark: `点击(${point.x},${point.y})` })}><Plus size={14} /></button><button className="icon-button" title="设为摇杆中心" onClick={() => { setWheelCenterX(String(point.x)); setWheelBottomInset(String(Math.max(0, captureSize.height - point.y))); }}><Crosshair size={14} /></button><button className="icon-button" title="复制坐标" onClick={() => void navigator.clipboard.writeText(`x=${point.x}, y=${point.y}`)}><Copy size={14} /></button></span></div>)}</div>}</div></section>
        <section className="panel"><div className="panel-title"><span>脚本设置</span><button className="icon-button" title="添加设置项" onClick={() => setVariables([...variables, { name: "", value: "", note: "" }])}><Plus size={15} /></button></div><div className="variables">{variables.length === 0 && <p className="empty-note">此脚本暂无设置项。</p>}{variables.map((item, index) => <div className="variable-row" key={`${item.name}-${index}`}><input aria-label="变量名" value={item.name} placeholder="变量名（如 SEED_COUNT）" onChange={(event) => setVariables(variables.map((v, i) => i === index ? { ...v, name: event.target.value } : v))} /><input aria-label="显示名称" value={item.alias ?? ""} placeholder="显示名称（可选）" onChange={(event) => setVariables(variables.map((v, i) => i === index ? { ...v, alias: event.target.value || undefined } : v))} /><VariableValueEditor variable={item} ariaLabel="变量值" onChange={(value) => setVariables(variables.map((v, i) => i === index ? { ...v, value } : v))} />{item.note && <small className="variable-note">{item.note}</small>}<button className="icon-button" title="删除设置项" onClick={() => setVariables(variables.filter((_, i) => i !== index))}><Trash2 size={14} /></button></div>)}</div><button className="button secondary full" onClick={applyVariables}><Save size={15} />应用设置</button></section>
        <section className="panel template-panel"><div className="panel-title"><span>图像模板</span><span className="counter">{templates.length}</span></div><div className="template-list">{templates.slice(0, 12).map((name) => <button key={name} title={name} onClick={() => setQuickTemplate(name)} className={quickTemplate === name ? "selected-template" : ""}><SquareDashedMousePointer size={14} />{name}</button>)}</div></section>
        <section className="panel quick-actions-panel"><div className="panel-title"><span>快捷插入</span></div><label>坐标<div className="quick-grid"><input aria-label="快捷 X" value={quickX} onChange={(event) => setQuickX(event.target.value)} /><input aria-label="快捷 Y" value={quickY} onChange={(event) => setQuickY(event.target.value)} /></div></label><button className="button secondary" onClick={() => append({ type: "click", x: Math.round(numeric(quickX, 540)), y: Math.round(numeric(quickY, 960)), remark: `点击(${quickX},${quickY})` })}>插入 click</button><label>等待秒数<div className="quick-grid"><input aria-label="等待秒数" value={quickSeconds} onChange={(event) => setQuickSeconds(event.target.value)} /><button className="button secondary" onClick={() => append({ type: "wait", seconds: Math.max(0, numeric(quickSeconds, 1)), remark: `等待${quickSeconds}秒` })}>插入 wait</button></div></label><label>文字识别<input aria-label="识别文字" value={quickText} onChange={(event) => setQuickText(event.target.value)} /></label><div className="quick-grid"><input aria-label="识别语言" value={quickTextLang} onChange={(event) => setQuickTextLang(event.target.value)} /><input aria-label="文字识别超时秒数" value={quickTextTimeout} onChange={(event) => setQuickTextTimeout(event.target.value)} /></div><button className="button secondary" onClick={() => append({ type: "find_text_click", text: quickText.trim() || "START", match: "contains", lang: quickTextLang.trim() || "eng", timeout_sec: Math.max(0.1, numeric(quickTextTimeout, 8)), interval_sec: 0.8, remark: `识别文字${quickText.trim() || "START"}并点击` })}><ScanText size={15} />插入 find_text_click</button></section>
        <section className="panel quick-actions-panel"><div className="panel-title"><span>图像识别</span></div><select aria-label="图像模板" value={quickTemplate} onChange={(event) => setQuickTemplate(event.target.value)}><option value="">选择图像模板</option>{templates.map((name) => <option key={name}>{name}</option>)}</select><div className="quick-grid"><button className="button secondary" disabled={!editorDevice} onClick={() => void capture("template")}><ImagePlus size={15} />截图裁图</button><button className="button secondary" disabled={!editorDevice} onClick={() => void capture("region")}><SquareDashedMousePointer size={15} />选择区域</button></div><div className="image-region-summary"><span>区域</span><code>{region ? `x=${region.x}, y=${region.y}, ${region.width} x ${region.height}` : `全屏 ${captureSize.width} x ${captureSize.height}`}</code>{region && <button className="icon-button" title="恢复全屏" onClick={() => setRegion(null)}><X size={14} /></button>}</div><div className="quick-grid"><input aria-label="图像阈值" value={quickThreshold} onChange={(event) => setQuickThreshold(event.target.value)} /><input aria-label="图像超时秒数" value={quickImageTimeout} onChange={(event) => setQuickImageTimeout(event.target.value)} /></div><Toggle label="仅预览不点击" checked={previewOnly} onChange={setPreviewOnly} /><div className="quick-grid"><button className="button secondary" onClick={() => insertImage("find_image")}>插入 find_image</button><button className="button secondary" onClick={() => insertImage("find_image_click")}>插入 find_image_click</button></div><button className="button secondary" onClick={() => insertImage("if_image")}>插入 if_image</button></section>
        <section className="panel quick-actions-panel"><div className="panel-title"><span>摇杆轨迹</span></div><div className="quick-grid"><input aria-label="摇杆中心 X" value={wheelCenterX} onChange={(event) => setWheelCenterX(event.target.value)} /><input aria-label="距离底部" value={wheelBottomInset} onChange={(event) => setWheelBottomInset(event.target.value)} /></div><div className="quick-grid"><input aria-label="拖动秒数" value={wheelSeconds} onChange={(event) => setWheelSeconds(event.target.value)} /><input aria-label="拖动距离" value={wheelDistance} onChange={(event) => setWheelDistance(event.target.value)} /></div><div className="quick-grid"><input aria-label="拖动角度" value={wheelAngle} onChange={(event) => setWheelAngle(event.target.value)} /><button className="button secondary" title="插入 joystick 动作（起点 + 角度 + 时长）" onClick={() => insertDirection(numeric(wheelAngle, 0))}>插入角度拖动</button></div><div className="direction-buttons"><button className="icon-button" title="向左拖动" onClick={() => insertDirection(180)}><ChevronLeft size={18} /></button><button className="icon-button" title="向上拖动" onClick={() => insertDirection(90)}><ChevronUp size={18} /></button><button className="icon-button" title="向下拖动" onClick={() => insertDirection(-90)}><ChevronDown size={18} /></button><button className="icon-button" title="向右拖动" onClick={() => insertDirection(0)}><ChevronRight size={18} /></button><button className="button quiet" onClick={() => addTurn()}>加入多转向</button></div>{wheelTurns.length > 0 && <div className="wheel-turns">{wheelTurns.map((turn) => <div key={turn.id}><input aria-label="多转向角度" value={turn.angle} onChange={(event) => setWheelTurns((current) => current.map((item) => item.id === turn.id ? { ...item, angle: event.target.value } : item))} /><input aria-label="多转向秒数" value={turn.seconds} onChange={(event) => setWheelTurns((current) => current.map((item) => item.id === turn.id ? { ...item, seconds: event.target.value } : item))} /><button className="icon-button" title="删除步骤" onClick={() => setWheelTurns((current) => current.filter((item) => item.id !== turn.id))}><Trash2 size={14} /></button></div>)}<div className="quick-grid"><button className="button secondary" title="多转向使用 trace，保持连续触摸" onClick={() => wheelTrace(wheelTurns.map((turn) => ({ angle: numeric(turn.angle, 0), seconds: Math.max(0.1, numeric(turn.seconds, 2)) })))}>插入多转向</button><button className="button quiet" onClick={() => setWheelTurns([])}>清空步骤</button></div></div>}</section>
      </aside>
    </div>
    <div className="script-log">
      <LogPanel title="脚本日志" text={logText} actions={<>
        <select className="log-source-select" aria-label="日志来源" value={logSource} onChange={(event) => setLogSource(event.target.value as "debug" | "picker")}><option value="debug">调试运行</option><option value="picker">屏幕取点</option></select>
        <button className="icon-button" title="复制日志" aria-label="复制日志" disabled={!logText} onClick={() => void navigator.clipboard.writeText(newestFirstLog(logText))}><Copy size={15} /></button>
        <button className="icon-button" title="清空日志" aria-label="清空日志" disabled={!logText} onClick={() => props.clearTaskLog(logTaskId)}><Trash2 size={15} /></button>
      </>} />
    </div>
    {captureMode && captureImage && <ScreenshotSelector image={captureImage} mode={captureMode} onClose={() => setCaptureMode(null)} onSelect={(selection, templateName) => { if (captureMode === "template") void saveTemplate(selection, templateName); else setSearchRegion(selection); }} />}
    {planDialog && <PromptDialog title={planDialog.mode === "rename" ? "重命名脚本" : "复制脚本"} defaultValue={planDialog.defaultValue} placeholder="脚本名称" confirmLabel={planDialog.mode === "rename" ? "重命名" : "复制"} onConfirm={(value) => void confirmPlanDialog(value)} onClose={() => setPlanDialog(null)} />}
  </div>;
}

export function RunnerPage(props: SharedProps & { runnerId?: string; initialPlan?: string; standalone?: boolean }) {
  const runnerId = props.runnerId ?? "main";
  const taskId = `runner-${runnerId}`;
  const selectionKey = `runner-selection-${runnerId}`;
  const [selection, setSelection] = useState<RunnerSelection>(() => {
    try { const saved = JSON.parse(window.localStorage.getItem(selectionKey) ?? "") as Partial<RunnerSelection>; return { plan: saved.plan ?? props.initialPlan ?? props.activePlan ?? "", device: saved.device ?? "", profitPerCycle: saved.profitPerCycle ?? "0", showRealtimeLogs: saved.showRealtimeLogs ?? false }; }
    catch { return { plan: props.initialPlan ?? props.activePlan ?? "", device: "", profitPerCycle: "0", showRealtimeLogs: false }; }
  });
  const [variables, setVariables] = useState<ScriptVariable[]>([]);
  const running = !!props.running[taskId];
  const rawLog = props.logs[taskId] ?? "";
  const log = selection.showRealtimeLogs ? rawLog : rawLog.split(/\r?\n/).filter((line) => !/if_image \[\d+\/\d+\] template .+ not matched|CMD (?:adb|hdc) shell input tap/.test(line)).join("\n");
  const cycles = (rawLog.match(/Loop start|循环开始|\[loop/gi) ?? []).length;
  const clicks = (rawLog.match(/\bClick \(|点击\s*\(|(?:adb|hdc) shell input tap/g) ?? []).length;
  const errors = (rawLog.match(/\bERROR\b|Traceback|错误/g) ?? []).length;
  const expectedProfit = Number.isFinite(Number(selection.profitPerCycle)) ? new Intl.NumberFormat("zh-CN", { maximumFractionDigits: 2 }).format(Number(selection.profitPerCycle) * cycles) : "0";
  const canMultiRun = props.license?.tier === "pro" && props.license.valid;
  useEffect(() => { window.localStorage.setItem(selectionKey, JSON.stringify(selection)); }, [selection, selectionKey]);
  useEffect(() => { if (props.plans.length) setSelection((current) => props.plans.includes(current.plan) ? current : { ...current, plan: props.initialPlan && props.plans.includes(props.initialPlan) ? props.initialPlan : props.activePlan && props.plans.includes(props.activePlan) ? props.activePlan : props.plans[0] }); }, [props.activePlan, props.initialPlan, props.plans]);
  useEffect(() => {
    if (!selection.plan) return setVariables([]);
    void window.bsManager.plansRead(selection.plan).then((text) => {
      try { const raw = (JSON.parse(text) as { variables?: unknown }).variables; setVariables(parsePlanVariables(raw)); } catch { setVariables([]); }
    }).catch((error) => props.setNotice(`读取变量失败: ${String(error)}`));
  }, [selection.plan]);
  useEffect(() => {
    if (!props.devices.length) return;
    if (selection.device && props.devices.includes(selection.device)) return;
    updateSelection({ device: props.devices[0] ?? "" });
  }, [props.devices, selection.device]);
  const saveVariables = async (nextVariables = variables) => { if (!selection.plan) return; try { const text = await window.bsManager.plansRead(selection.plan); await window.bsManager.plansSave(selection.plan, updateVariables(text, nextVariables.filter((item) => item.name.trim()))); props.setNotice(`变量已保存到 ${selection.plan}`); } catch (error) { props.setNotice(`变量保存失败: ${String(error)}`); } };
  const start = () => { if (!props.runtime) return props.setNotice("运行环境尚未加载完成"); if (!selection.plan) return props.setNotice("请先选择一个计划文件"); const args = [`${props.runtime.root}/adb_bot.py`, "--plan", `${props.runtime.plansDir}/${selection.plan}`, "--adb", props.settings.adbPath, "--hdc", props.settings.hdcPath]; if (selection.device.trim()) args.push("--device", selection.device.trim()); props.setNotice(`${props.standalone ? "运行窗口" : "内置运行器"}正在启动`); void props.startTask(taskId, args); };
  const updateSelection = (next: Partial<RunnerSelection>) => setSelection((current) => ({ ...current, ...next }));
  const updateVariable = (index: number, key: "value" | "note", value: string, save = false) => { const nextVariables = variables.map((variable, variableIndex) => variableIndex === index ? { ...variable, [key]: value } : variable); setVariables(nextVariables); if (save) void saveVariables(nextVariables); };
  return <div className={`page runner-page ${props.standalone ? "runner-page-standalone" : ""}`}>
    <PageHeading title={props.standalone ? "运行窗口" : "运行中心"} detail={props.standalone ? "此窗口的计划、设备、变量和日志均独立运行。" : "当前页面内置一个运行器；专业版可继续打开多个独立运行窗口并行执行。"}><button className="button secondary" onClick={() => void props.refreshDevices()}><RefreshCw size={16} />刷新设备</button>{!props.standalone && <button className="button primary" onClick={() => { if (!canMultiRun) { props.openLicenseActivation(); return; } void window.bsManager.openRunWindow(selection.plan).catch((error) => props.setNotice(`无法打开运行窗口: ${String(error)}`)); }}>{canMultiRun ? <PanelsTopLeft size={16} /> : <LockKeyhole size={16} />}{canMultiRun ? "多开运行" : "专业版多开"}</button>}</PageHeading>
    <div className="device-strip panel"><MonitorSmartphone size={18} /><strong>已发现 {props.devices.length} 个设备</strong><span>{props.devices.join("  ·  ") || "请检查 ADB 路径、模拟器或 USB 调试连接"}</span></div>
    <section className="runner-card panel"><div className="runner-header"><div><span className="eyebrow">自动化进程</span><h2>{props.standalone ? `运行窗口 ${runnerId.slice(-6)}` : "内置运行器"}</h2></div><span className={`run-state ${running ? "live" : ""}`}>{running ? "运行中" : "待命"}</span></div><div className="runner-fields"><label>计划<select value={selection.plan} onChange={(event) => updateSelection({ plan: event.target.value })}>{props.plans.map((name) => <option key={name} value={name}>{planDisplayName(name)}</option>)}</select></label><label>设备<select value={selection.device} onChange={(event) => updateSelection({ device: event.target.value })}><option value="">选择设备</option>{props.devices.map((name) => <option key={name} value={name}>{name}</option>)}</select></label></div><div className="runner-actions">{!running ? <button className="button primary" disabled={!selection.plan} onClick={start}><Play size={16} />启动</button> : <button className="button danger" onClick={() => void window.bsManager.stopTask(taskId)}><CircleStop size={16} />停止</button>}</div><div className="runner-metrics"><span>循环 {cycles || "--"}</span><span>点击 {clicks}</span><span className={errors ? "metric-error" : ""}>错误 {errors}</span><label className="runner-profit">单次收益<input value={selection.profitPerCycle} onChange={(event) => updateSelection({ profitPerCycle: event.target.value })} /></label><span>预期 {expectedProfit}</span></div><section className="runner-variables"><div className="panel-title"><span>脚本设置</span><button className="button quiet" onClick={() => void saveVariables()}><Save size={15} />保存设置</button></div>{variables.length ? <div className="runner-variable-list">{variables.map((variable, index) => { const displayName = variable.alias?.trim() || variable.name; return <div className="runner-variable-card" key={`${variable.name}-${index}`}><div className="runner-variable-meta"><strong title={variable.name}>{displayName}</strong>{variable.alias && variable.alias.trim() && <code className="runner-variable-key">{variable.name}</code>}{variable.note && <small className="runner-variable-note">{variable.note}</small>}</div><div className="runner-variable-control"><VariableValueEditor variable={variable} ariaLabel={`${displayName} 的值`} onChange={(value) => updateVariable(index, "value", value, Boolean(variable.options?.length))} onCommit={() => void saveVariables(variables)} /></div></div>; })}</div> : <p className="empty-note padded-note">此脚本暂无设置项。</p>}</section><section className="runner-log"><div className="panel-title"><span>运行日志</span><LogActions text={rawLog} showRealtimeLogs={selection.showRealtimeLogs} onToggleRealtimeLogs={(showRealtimeLogs) => updateSelection({ showRealtimeLogs })} onClear={() => props.clearTaskLog(taskId)} /></div><pre className="log-output">{newestFirstLog(log) || "等待运行日志..."}</pre></section></section>
  </div>;
}
