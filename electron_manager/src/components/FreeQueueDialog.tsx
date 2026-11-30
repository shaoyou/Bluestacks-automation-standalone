import { useState, type DragEvent } from "react";
import { GripVertical, Plus, Trash2, X } from "lucide-react";
import type { QueueGroupItem } from "../types";

type FreePlanMeta = { maxRuntimeSec: number; unbounded: boolean };
type FreeItem = { plan: string; minutesText: string };

function planShortLabel(plan: string) {
  return plan.replace(/\.json$/i, "").replace(/^G_/, "");
}

function formatMinutes(seconds: number) {
  const minutes = seconds / 60;
  return Number.isInteger(minutes) ? String(minutes) : String(Math.round(minutes * 100) / 100);
}

export function FreeQueueDialog({
  title,
  description,
  plans,
  planMeta,
  devices,
  defaultDevice,
  onClose,
  onStart,
}: {
  title: string;
  description: string;
  plans: string[];
  planMeta: Record<string, FreePlanMeta>;
  devices: string[];
  defaultDevice: string;
  onClose: () => void;
  onStart: (items: QueueGroupItem[], device: string) => Promise<string | null>;
}) {
  const [items, setItems] = useState<FreeItem[]>([]);
  const [device, setDevice] = useState(defaultDevice);
  const [error, setError] = useState("");
  const [starting, setStarting] = useState(false);
  const [dragPlan, setDragPlan] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dropSlot, setDropSlot] = useState<number | null>(null);

  const makeItem = (plan: string): FreeItem => {
    const meta = planMeta[plan];
    const planDefault = meta?.maxRuntimeSec ?? 0;
    return { plan, minutesText: meta?.unbounded && planDefault > 0 ? formatMinutes(planDefault) : "" };
  };

  const addPlanAt = (plan: string, slot: number) => {
    setError("");
    setItems((current) => {
      if (current.some((item) => item.plan === plan)) return current;
      const next = [...current];
      next.splice(Math.max(0, Math.min(slot, next.length)), 0, makeItem(plan));
      return next;
    });
  };

  const addPlan = (plan: string) => addPlanAt(plan, Number.MAX_SAFE_INTEGER);

  const removeItem = (index: number) => {
    setError("");
    setItems((current) => current.filter((_, itemIndex) => itemIndex !== index));
  };

  const reorderItem = (from: number, slot: number) => {
    setItems((current) => {
      if (from < 0 || from >= current.length || slot < 0 || slot > current.length) return current;
      const target = from < slot ? slot - 1 : slot;
      if (target === from) return current;
      const next = [...current];
      const [moved] = next.splice(from, 1);
      next.splice(target, 0, moved);
      return next;
    });
  };

  const updateMinutes = (index: number, value: string) => {
    setError("");
    setItems((current) => current.map((item, itemIndex) => (itemIndex === index ? { ...item, minutesText: value } : item)));
  };

  const start = async () => {
    if (items.length === 0) return setError("请先拖动或点击添加脚本");
    if (!device.trim()) return setError("请选择执行设备");
    const payload: QueueGroupItem[] = [];
    for (const [index, item] of items.entries()) {
      const meta = planMeta[item.plan];
      const planDefault = meta?.maxRuntimeSec ?? 0;
      const unbounded = meta?.unbounded ?? false;
      const minutesText = unbounded ? item.minutesText.trim() : "";
      const minutes = Number(minutesText);
      const seconds = unbounded && Number.isFinite(minutes) && minutes > 0 ? Math.round(minutes * 60) : 0;
      const allowedForever = unbounded && index === items.length - 1;
      if (unbounded && seconds <= 0 && !(planDefault > 0) && !allowedForever) {
        return setError(`${planShortLabel(item.plan)} 会无限运行且未设置时长：请填写分钟数，或把它放在最后`);
      }
      payload.push({ plan: item.plan, maxRuntimeSec: seconds, enabled: true, cycleDays: 0 });
    }
    setStarting(true);
    setError("");
    try {
      const message = await onStart(payload, device.trim());
      if (message) {
        setError(message);
        return;
      }
      onClose();
    } finally {
      setStarting(false);
    }
  };

  const handleListDrop = (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault();
    const plan = event.dataTransfer.getData("application/x-free-plan");
    const indexText = event.dataTransfer.getData("application/x-free-index");
    if (plan) addPlanAt(plan, items.length);
    else if (indexText) reorderItem(Number(indexText), items.length);
    setDragPlan(null);
    setDragIndex(null);
    setDropSlot(null);
  };

  return <div className="chest-label-backdrop" role="presentation">
    <section className="chest-label-modal free-start-modal" role="dialog" aria-modal="true" aria-labelledby="free-start-title">
      <header>
        <div><strong id="free-start-title">{title}</strong><span>{description}</span></div>
        <button className="icon-button" title="关闭" onClick={onClose}><X size={16} /></button>
      </header>
      <div className="free-start-body">
        <div className="free-start-column">
          <div className="panel-title"><span>可选脚本</span><span className="counter">{plans.length}</span></div>
          <div className="free-plan-list">
            {plans.map((name) => {
              const added = items.some((item) => item.plan === name);
              const unbounded = planMeta[name]?.unbounded ?? false;
              return <button
                key={name}
                type="button"
                className={`plan-item ${added ? "selected" : ""}`}
                draggable={!added}
                disabled={added}
                onDragStart={(event) => {
                  setDragPlan(name);
                  setDragIndex(null);
                  setDropSlot(null);
                  event.dataTransfer.effectAllowed = "copy";
                  event.dataTransfer.setData("application/x-free-plan", name);
                  event.dataTransfer.setData("text/plain", name);
                }}
                onDragEnd={() => { setDragPlan(null); setDropSlot(null); }}
                onClick={() => addPlan(name)}
              >
                <Plus size={14} /><span>{planShortLabel(name)}</span>{unbounded && <em className="queue-infinite" title="无限循环脚本">∞</em>}
              </button>;
            })}
          </div>
        </div>
        <div className="free-start-column">
          <div className="panel-title"><span>临时队列</span><span className="counter">{items.length}</span></div>
          <div
            className={`free-queue-list ${dragPlan !== null || dragIndex !== null ? "drag-over" : ""}`}
            onDragOver={(event) => {
              if (!event.dataTransfer.types.includes("application/x-free-plan") && !event.dataTransfer.types.includes("application/x-free-index")) return;
              event.preventDefault();
              setDropSlot(items.length);
            }}
            onDrop={handleListDrop}
          >
            {items.length === 0 && <p className="empty-note padded-note">把左侧脚本拖到这里，或点击添加。</p>}
            {items.map((item, index) => {
              const meta = planMeta[item.plan];
              const planDefault = meta?.maxRuntimeSec ?? 0;
              const unbounded = meta?.unbounded ?? false;
              const allowedForever = unbounded && index === items.length - 1;
              const dropBefore = dropSlot === index && (dragPlan !== null || dragIndex !== null);
              const dropAfter = dropSlot === items.length && index === items.length - 1 && (dragPlan !== null || dragIndex !== null);
              return <div
                key={item.plan}
                className={`queue-item-row ${dropBefore ? "queue-item-drop-before" : ""} ${dropAfter ? "queue-item-drop-after" : ""}`}
                onDragOver={(event) => {
                  if (!event.dataTransfer.types.includes("application/x-free-plan") && !event.dataTransfer.types.includes("application/x-free-index")) return;
                  event.preventDefault();
                  event.stopPropagation();
                  const rect = event.currentTarget.getBoundingClientRect();
                  setDropSlot(index + (event.clientY >= rect.top + rect.height / 2 ? 1 : 0));
                }}
                onDrop={(event) => {
                  event.preventDefault();
                  event.stopPropagation();
                  const plan = event.dataTransfer.getData("application/x-free-plan");
                  const indexText = event.dataTransfer.getData("application/x-free-index");
                  const rect = event.currentTarget.getBoundingClientRect();
                  const slot = index + (event.clientY >= rect.top + rect.height / 2 ? 1 : 0);
                  if (plan) addPlanAt(plan, slot);
                  else if (indexText) reorderItem(Number(indexText), slot);
                  setDragPlan(null);
                  setDragIndex(null);
                  setDropSlot(null);
                }}
              >
                <span
                  className="queue-drag-handle"
                  draggable
                  title="拖动调整顺序"
                  aria-label={`拖动调整 ${planShortLabel(item.plan)} 的顺序`}
                  onDragStart={(event) => {
                    setDragIndex(index);
                    setDragPlan(null);
                    setDropSlot(null);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("application/x-free-index", String(index));
                  }}
                  onDragEnd={() => { setDragIndex(null); setDropSlot(null); }}
                >
                  <GripVertical size={14} />
                </span>
                <span className="queue-order">{index + 1}</span>
                <strong title={item.plan}>{planShortLabel(item.plan)}</strong>
                {unbounded && <>
                  <input
                    className="queue-minutes"
                    title="无限循环脚本单次最多运行多久；留空则使用脚本自带时长，没有则必须填写"
                    aria-label={`${planShortLabel(item.plan)} 的运行时长（分钟）`}
                    value={item.minutesText}
                    placeholder={planDefault > 0 ? `默认 ${formatMinutes(planDefault)}` : allowedForever ? "可留空" : "必填"}
                    onChange={(event) => updateMinutes(index, event.target.value)}
                  />
                  <span className="queue-minutes-unit">分钟</span>
                </>}
                <button className="icon-button" type="button" title="移除" aria-label={`移除 ${planShortLabel(item.plan)}`} onClick={() => removeItem(index)}><Trash2 size={14} /></button>
              </div>;
            })}
          </div>
        </div>
      </div>
      <div className="free-start-footer-wrap">
        {error && <p className="queue-editor-error free-start-error" role="alert">{error}</p>}
        <footer>
          <label>设备<select value={device} onChange={(event) => setDevice(event.target.value)}><option value="">选择设备</option>{devices.map((name) => <option key={name} value={name}>{name}</option>)}</select></label>
          <span className="free-start-spacer" />
          <button className="button secondary" type="button" onClick={onClose}>取消</button>
          <button className="button primary" type="button" disabled={starting || items.length === 0} onClick={() => void start()}>{starting ? "启动中…" : "开始运行"}</button>
        </footer>
      </div>
    </section>
  </div>;
}
