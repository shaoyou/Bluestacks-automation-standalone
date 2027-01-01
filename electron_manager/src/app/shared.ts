import type { AppSettings, LicenseStatus, UpdatePolicyState, UpdateState } from "../types";

export type Page = "scripts" | "runner" | "devices" | "queue" | "draw" | "chest" | "recorder" | "calibration" | "diagnostics" | "settings";
export type PickedCoordinate = { x: number; y: number; device: string; capturedAt: string };
export type ScriptVariable = { name: string; alias?: string; value: string; note: string; options?: string[]; multiple?: boolean; icon_dir?: string; };

export function splitOrderedValues(value: string): string[] {
  const text = String(value ?? "").trim();
  let parts: string[] = [];
  if (text.startsWith("[")) {
    try {
      const parsed = JSON.parse(text) as unknown;
      if (Array.isArray(parsed)) parts = parsed.map((item) => String(item));
    } catch {
      parts = [];
    }
  }
  if (parts.length === 0) parts = text.split(/[\n,，、;；|]+/);
  const seen = new Set<string>();
  const result: string[] = [];
  for (const part of parts) {
    const item = part.trim();
    if (!item || seen.has(item)) continue;
    seen.add(item);
    result.push(item);
  }
  return result;
}

export function joinOrderedValues(values: string[]): string {
  return values.join(",");
}

export function parsePlanVariables(raw: unknown): ScriptVariable[] {
  if (Array.isArray(raw)) {
    return raw.map((item) => {
      const record = item && typeof item === "object" ? item as Record<string, unknown> : {};
      const variable: ScriptVariable = {
        name: String(record.name ?? ""),
        value: String(record.value ?? ""),
        note: String(record.note ?? ""),
      };
      if (Array.isArray(record.options)) {
        const options = record.options.map((option) => String(option)).filter((option) => option.trim());
        if (options.length > 0) variable.options = options;
      }
      if (record.multiple === true) variable.multiple = true;
      const alias = record.alias ?? record.alias_name ?? record.label;
      if (typeof alias === "string" && alias.trim()) variable.alias = alias.trim();
      const iconDir = record.icon_dir ?? record.iconDir;
      if (typeof iconDir === "string" && iconDir.trim()) variable.icon_dir = iconDir.trim();
      return variable;
    });
  }
  if (raw && typeof raw === "object") {
    return Object.entries(raw as Record<string, unknown>).map(([name, value]) => ({ name, value: String(value), note: "" }));
  }
  return [];
}
export type RunnerSelection = { plan: string; device: string; profitPerCycle: string; showRealtimeLogs: boolean };

export type SharedProps = {
  settings: AppSettings;
  setSettings: (settings: AppSettings) => void;
  license: LicenseStatus | null;
  activateLicense: (code: string) => Promise<boolean>;
  clearLicense: () => Promise<void>;
  openLicenseActivation: () => void;
  update: UpdateState | null;
  updatePolicy: UpdatePolicyState | null;
  refreshUpdatePolicy: () => Promise<void>;
  checkForUpdates: () => Promise<void>;
  downloadUpdate: () => Promise<void>;
  installUpdate: () => Promise<void>;
  quitApp: () => Promise<void>;
  runtime: { root: string; plansDir: string; internalPlansDir: string; templatesDir: string } | null;
  plans: string[];
  activePlan: string | null;
  source: string;
  setSource: (source: string) => void;
  savedSource: string;
  logs: Record<string, string>;
  running: Record<string, boolean>;
  notice: string;
  setNotice: (notice: string) => void;
  loadPlan: (name: string) => Promise<void>;
  savePlan: () => Promise<void>;
  deletePlan: () => Promise<void>;
  createPlan: () => void;
  refreshPlans: () => Promise<string[]>;
  startTask: (id: string, args: string[]) => Promise<void>;
  pickedCoordinates: PickedCoordinate[];
  setPickedCoordinates: (coordinates: PickedCoordinate[]) => void;
  insertAction: (action: Record<string, unknown>) => void;
  clearTaskLog: (id: string) => void;
  devices: string[];
  refreshDevices: () => Promise<void>;
  forceRefreshDevices: (silent?: boolean) => Promise<string[]>;
  chestTaskId?: string;
  chestUserId?: string;
  chestSourceId?: string;
  chestSourceName?: string;
};

export function newestFirstLog(text: string) {
  if (!text) return "";
  return text.replace(/(\r?\n)+$/, "").split(/\r?\n/).reverse().join("\n");
}

export function updateVariables(source: string, variables: ScriptVariable[]) {
  const plan = JSON.parse(source) as Record<string, unknown>;
  plan.variables = variables;
  return `${JSON.stringify(plan, null, 2)}\n`;
}

export function appendPlanAction(source: string, action: Record<string, unknown>) {
  const plan = JSON.parse(source) as { actions?: unknown };
  const actions = Array.isArray(plan.actions) ? plan.actions : [];
  plan.actions = [...actions, action];
  return `${JSON.stringify(plan, null, 2)}\n`;
}
