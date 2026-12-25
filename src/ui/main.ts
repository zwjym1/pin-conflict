import './styles.css';
import payloadJson from '../../data/pin_conflict_presets_payload.json';
import { compileHardwareBom } from '../ai/bomCompiler';
import { parseCustomBom, type CustomBomValidationError } from '../core/customBomImport';
import { reroutePins } from '../core/pinRerouter';
import type {
  BoardCapabilities,
  ConflictType,
  HardwareProjectConfig,
  PinConflictItem,
  PinConflictPresetPayload,
  PinRerouteResult,
} from '../types/pinConflict';
import { isMuted, playPlug, playSwitch, setMuted, unlockAudio } from './audio';
import {
  CODE_SAMPLES,
  analyzeGeneratedCode,
  buildCodePatch,
  buildFixedCode,
  buildGuardrailPrompt,
  type CodePatchResult,
  type CodeScanResult,
} from './codeAnalyzer';
import {
  PIN_COLORS,
  appendTerminal,
  createBenchState,
  mountWorkbench,
  type BenchHost,
  type RerouteAnimItem,
} from './workbench';

const payload = payloadJson as unknown as PinConflictPresetPayload;
const builtInCaps = payload.boardCapabilities;

const CONFLICT_TYPE_LABELS: Record<ConflictType, string> = {
  FLASH_PIN_FORBIDDEN: 'Flash SPI 禁区',
  INPUT_ONLY_OUTPUT: '只读输入引脚被输出占用',
  STRAPPING_PIN: 'Strapping 启动引脚',
  WIFI_ADC2_CONFLICT: 'Wi-Fi 与 ADC2 冲突',
  VOLTAGE_5V_BURN: '5V 逻辑倒灌烧板',
  PIN_DUPLICATE: '引脚重复占用',
  PWM_TIMER_FREQ_COLLISION: 'PWM Timer 频率冲突',
  LDO_OVERCURRENT: '3.3V LDO 过流',
};

const SEVERITY_LABELS: Record<PinConflictItem['severity'], string> = {
  critical: '严重',
  error: '错误',
  warning: '警告',
};

type FocusTab = 'code' | 'diag' | 'export';

interface AppState {
  activeConfig: HardwareProjectConfig;
  baseConfig: HardwareProjectConfig;
  caps: BoardCapabilities;
  result: PinRerouteResult;
  sourceLabel: string;
  activePresetId: string | null;
  isCustom: boolean;
  bomText: string;
  bomNotes: string[];
  bomFallback: boolean | null;
  customJsonText: string;
  importErrors: CustomBomValidationError[];
  history: HardwareProjectConfig[];
  activeTab: FocusTab;
  codeText: string;
  codeFileName: string | null;
  codeScan: CodeScanResult | null;
  codePatch: CodePatchResult | null;
  codeCulpritLine: number | null;
  foldSource: boolean;
  foldCsp: boolean;
  foldPatch: boolean;
}

const DEFAULT_BOM_TEXT =
  'Wi-Fi 智能喂食器：SG90 舵机 GPIO34，OLED 显示，HC-SR04 超声波 GPIO18 GPIO19，土壤传感器 GPIO27，风扇 PWM GPIO16，蜂鸣器 GPIO17';

const initialConfig = payload.presets[0];
const state: AppState = {
  activeConfig: initialConfig,
  baseConfig: initialConfig,
  caps: builtInCaps,
  result: reroutePins(initialConfig, builtInCaps),
  sourceLabel: `预设 · ${initialConfig.name}`,
  activePresetId: initialConfig.presetId,
  isCustom: false,
  bomText: DEFAULT_BOM_TEXT,
  bomNotes: [],
  bomFallback: null,
  customJsonText: '',
  importErrors: [],
  history: [],
  activeTab: 'code',
  codeText: CODE_SAMPLES[0].code,
  codeFileName: null,
  codeScan: null,
  codePatch: null,
  codeCulpritLine: null,
  foldSource: false,
  foldCsp: false,
  foldPatch: false,
};

const app = document.getElementById('app') as HTMLDivElement;
const benchState = createBenchState();

/** 外部独立 5V 供电拓扑：把 >=150mA 的大电流外设从 3V3_LDO 切到 EXT_5V（与内核迁移阈值一致） */
const EXT_POWER_MIGRATION_MA = 150;

function escapeHtml(value: string | number): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function formatPin(pin: number): string {
  return `GPIO ${pin}`;
}

function effectiveConfig(): HardwareProjectConfig {
  if (!benchState.extPower5V) return state.activeConfig;
  return {
    ...state.activeConfig,
    signals: state.activeConfig.signals.map((signal) =>
      signal.powerRail === '3V3_LDO' && signal.peakCurrentMa >= EXT_POWER_MIGRATION_MA
        ? { ...signal, powerRail: 'EXT_5V' as const }
        : signal,
    ),
  };
}

function exportable(): boolean {
  const r = state.result;
  return !!(state.activeConfig.signals.length && r.solved && !r.unsat && !r.postConflicts.length && r.pinsHeader);
}

function recompute(): void {
  benchState.rerouteAnim = null;
  state.result = reroutePins(effectiveConfig(), state.caps);
  const scan = state.codeScan;
  if (scan && scan.config === state.baseConfig) {
    scan.reroute = state.result;
    state.codePatch = exportable() ? buildCodePatch(scan.source, scan) : null;
  } else {
    state.codeScan = null;
    state.codePatch = null;
    state.codeCulpritLine = null;
  }
}

function resetBenchPower(): void {
  benchState.switchOn = false;
  benchState.plugged = false;
  benchState.selectedWire = null;
  benchState.extPower5V = false;
  benchState.lastPhase = 'off';
  benchState.rerouteAnim = null;
}

function pushHistory(): void {
  state.history.push(state.activeConfig);
  if (state.history.length > 30) state.history.shift();
}

let toastTimer: number | null = null;
function showToast(text: string): void {
  let el = document.querySelector<HTMLDivElement>('.toast');
  if (!el) {
    el = document.createElement('div');
    el.className = 'toast';
    document.body.appendChild(el);
  }
  el.textContent = text;
  el.classList.add('is-visible');
  if (toastTimer !== null) window.clearTimeout(toastTimer);
  toastTimer = window.setTimeout(() => {
    el?.classList.remove('is-visible');
  }, 2600);
}

// ---------------------------------------------------------------------------
// 首次使用引导：3 步聚光灯引导条（localStorage 记忆，? 教程 可重看）
// ---------------------------------------------------------------------------

const TOUR_STORAGE_KEY = 'pinconflict.onboarding.v1';

interface TourStep {
  title: string;
  desc: string;
  target: string;
}

const TOUR_STEPS: TourStep[] = [
  {
    title: '上电看烧板',
    desc: '点击 USB-C 插上电源，再拨下 POWER 开关：冲突接线会立刻触发电弧、冒烟与 POST 自检失败。',
    target: '[data-bench-action="power-switch"]',
  },
  {
    title: '点一键避坑重连',
    desc: '点击顶栏「一键避坑重连」，内核按 CSP 合法解错峰拔起并重新落针，冲突清零、绿灯平稳。',
    target: '.topbar [data-action="reroute"]',
  },
  {
    title: '体验 X-Ray 与复制修复代码',
    desc: '打开顶栏「X-Ray 透视」查看内部 Flash、ADC2 总线与热成像；再到右侧「AI 代码体检」复制修复代码与 AI 护栏 Prompt。',
    target: '.topbar [data-action="xray"]',
  },
];

let tourStep: number | null = null;
let tourRoot: HTMLDivElement | null = null;
let tourTimer: number | null = null;

function hasSeenTour(): boolean {
  try {
    return window.localStorage.getItem(TOUR_STORAGE_KEY) === '1';
  } catch {
    return false;
  }
}

function markTourSeen(): void {
  try {
    window.localStorage.setItem(TOUR_STORAGE_KEY, '1');
  } catch {
    // 忽略隐私模式等存储限制
  }
}

function positionTourSpotlight(): void {
  if (!tourRoot || tourStep === null) return;
  const spot = tourRoot.querySelector<HTMLDivElement>('.tour-spotlight');
  if (!spot) return;
  const step = TOUR_STEPS[tourStep];
  const target = document.querySelector<HTMLElement>(step.target);
  if (!target) {
    spot.classList.remove('is-visible');
    return;
  }
  const rect = target.getBoundingClientRect();
  if (rect.width < 2 || rect.height < 2) {
    spot.classList.remove('is-visible');
    return;
  }
  const pad = 6;
  spot.style.left = `${Math.max(2, rect.left - pad)}px`;
  spot.style.top = `${Math.max(2, rect.top - pad)}px`;
  spot.style.width = `${rect.width + pad * 2}px`;
  spot.style.height = `${rect.height + pad * 2}px`;
  spot.classList.add('is-visible');
}

function closeTour(): void {
  tourStep = null;
  if (tourTimer !== null) {
    window.clearInterval(tourTimer);
    tourTimer = null;
  }
  document.body.classList.remove('has-tour');
  tourRoot?.remove();
  tourRoot = null;
}

function renderTour(): void {
  if (tourStep === null) {
    closeTour();
    return;
  }
  const step = TOUR_STEPS[tourStep];
  if (!tourRoot) {
    tourRoot = document.createElement('div');
    tourRoot.className = 'tour-root';
    tourRoot.innerHTML = '<div class="tour-spotlight" aria-hidden="true"></div><div class="tour-bar" role="dialog" aria-label="首次使用引导"></div>';
    document.body.appendChild(tourRoot);
    tourRoot.addEventListener('click', (event) => {
      const btn = (event.target as Element | null)?.closest<HTMLElement>('[data-tour-action]');
      if (!btn) return;
      const tourAction = btn.dataset.tourAction;
      if (tourAction === 'skip' || tourAction === 'finish') {
        markTourSeen();
        closeTour();
        if (tourAction === 'finish') showToast('引导完成，可随时点右上角「? 教程」重看');
        return;
      }
      if (tourAction === 'next' && tourStep !== null) {
        tourStep = Math.min(TOUR_STEPS.length - 1, tourStep + 1);
        renderTour();
        return;
      }
      if (tourAction === 'prev' && tourStep !== null) {
        tourStep = Math.max(0, tourStep - 1);
        renderTour();
      }
    });
  }
  const bar = tourRoot.querySelector<HTMLDivElement>('.tour-bar');
  if (!bar) return;
  bar.dataset.tourStep = String(tourStep + 1);
  bar.innerHTML = `
    <div class="tour-progress">
      <span class="tour-step-count">${tourStep + 1} / ${TOUR_STEPS.length}</span>
      <span class="tour-dots">${TOUR_STEPS.map(
        (_, index) => `<i class="${index === tourStep ? 'is-on' : ''}"></i>`,
      ).join('')}</span>
    </div>
    <div class="tour-copy">
      <div class="tour-title">${escapeHtml(step.title)}</div>
      <div class="tour-desc">${escapeHtml(step.desc)}</div>
    </div>
    <div class="tour-actions">
      ${
        tourStep > 0
          ? '<button class="btn tour-btn" type="button" data-tour-action="prev">上一步</button>'
          : ''
      }
      <button class="btn tour-btn" type="button" data-tour-action="skip">跳过</button>
      <button class="btn btn-primary tour-btn" type="button" data-tour-action="${
        tourStep === TOUR_STEPS.length - 1 ? 'finish' : 'next'
      }">${tourStep === TOUR_STEPS.length - 1 ? '完成' : '下一步'}</button>
    </div>`;
  document.body.classList.add('has-tour');
  positionTourSpotlight();
  if (tourTimer === null) {
    tourTimer = window.setInterval(positionTourSpotlight, 120);
  }
}

function openTour(): void {
  tourStep = 0;
  renderTour();
}

function applyXrayUi(): void {
  const bench = document.querySelector<HTMLElement>('.workbench');
  if (bench) {
    bench.classList.toggle('xray-on', benchState.xray);
    bench.dataset.xray = benchState.xray ? 'on' : 'off';
  }
  const btn = document.querySelector<HTMLElement>('.topbar [data-action="xray"]');
  if (btn) {
    btn.classList.toggle('is-on', benchState.xray);
    btn.setAttribute('aria-pressed', benchState.xray ? 'true' : 'false');
  }
}

function fallbackCopy(text: string): boolean {
  const textarea = document.createElement('textarea');
  textarea.value = text;
  textarea.style.position = 'fixed';
  textarea.style.opacity = '0';
  document.body.appendChild(textarea);
  textarea.select();
  let ok = false;
  try {
    ok = document.execCommand('copy');
  } catch {
    ok = false;
  }
  document.body.removeChild(textarea);
  return ok;
}

async function copyToClipboard(text: string): Promise<boolean> {
  if (!text) return false;
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    return fallbackCopy(text);
  }
}

function flashCopyButton(button: HTMLButtonElement, ok: boolean): void {
  const original = button.dataset.label ?? button.textContent ?? '复制';
  button.dataset.label = original;
  button.textContent = ok ? '已复制' : '复制失败';
  button.classList.toggle('is-copied', ok);
  window.setTimeout(() => {
    if (button.isConnected) {
      button.textContent = original;
      button.classList.remove('is-copied');
    }
  }, 1500);
}

// ---------------------------------------------------------------------------
// 顶栏
// ---------------------------------------------------------------------------

function renderTopbar(): string {
  const muted = isMuted();
  const canUndo = state.history.length > 0;
  const hasSolution = !state.result.unsat && state.result.reroutedConfig.signals.length > 0;
  const customBadge = state.isCustom
    ? '<span class="badge badge-warn custom-config-badge">自定义配置</span>'
    : '';
  const sceneOptions =
    payload.presets
      .map(
        (preset) =>
          `<option value="${escapeHtml(preset.presetId)}"${
            state.activePresetId === preset.presetId ? ' selected' : ''
          }>${escapeHtml(preset.name)}</option>`,
      )
      .join('') +
    (state.activePresetId === null
      ? `<option value="" selected>${escapeHtml(state.sourceLabel)}</option>`
      : '');

  return `
    <header class="topbar">
      <div class="brand">
        <span class="brand-mark" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="20" height="20">
            <rect x="3" y="3" width="18" height="18" rx="4" fill="none" stroke="currentColor" stroke-width="1.6"/>
            <path d="M8 7v3M12 7v3M16 7v3M8 17v-3M12 17v-3M16 17v-3M7 8h3M14 8h3M7 16h3M14 16h3" stroke="currentColor" stroke-width="1.4" stroke-linecap="round"/>
            <rect x="9" y="9" width="6" height="6" rx="1.5" fill="currentColor"/>
          </svg>
        </span>
        <h1>PinConflict</h1>
      </div>
      <span class="scene-capsule" title="当前场景（点击切换预设）">
        <span class="scene-led"></span>
        <select id="scene-select" aria-label="当前场景">${sceneOptions}</select>
      </span>
      ${customBadge}
      <div class="topbar-actions">
        <button class="btn tb-btn" type="button" data-action="undo" title="撤销 Ctrl+Z"${
          canUndo ? '' : ' disabled'
        }>撤销</button>
        <button class="btn tb-btn" type="button" data-action="reset" title="回到当前数据源的原始接线">重置</button>
        <button class="btn tb-btn tb-btn-accent" type="button" data-action="reroute" title="按 CSP 合法解一键重连所有杜邦线"${
          hasSolution ? '' : ' disabled'
        }>一键避坑重连</button>
        <button class="btn tb-btn tb-toggle${benchState.xray ? ' is-on' : ''}" type="button" data-action="xray"
          aria-pressed="${benchState.xray ? 'true' : 'false'}">X-Ray 透视</button>
        <button class="btn tb-btn tb-toggle${muted ? ' is-on' : ''}" type="button" data-action="mute"
          aria-pressed="${muted ? 'true' : 'false'}">${muted ? '静音' : '音效'}</button>
        <button class="btn tb-btn tb-help" type="button" data-action="tutorial" title="使用引导">? 教程</button>
      </div>
    </header>`;
}

// ---------------------------------------------------------------------------
// 右侧聚焦面板：Tab 1 AI 代码体检
// ---------------------------------------------------------------------------

function renderCodeDiagItems(scan: CodeScanResult): string {
  if (scan.diagnostics.length === 0) {
    return '<li class="code-diag sev-ok"><div class="code-diag-head"><span class="badge badge-ok">未检出冲突</span></div><p class="code-diag-message">代码映射到内核后未发现引脚冲突，已自动摆到实验台。</p></li>';
  }
  return scan.diagnostics
    .map((diag) => {
      const gpio = diag.pin !== null ? `GPIO ${diag.pin}` : '未定位引脚';
      const culprit = state.codeCulpritLine === diag.line ? ' is-culprit' : '';
      return `
        <li class="code-diag sev-${diag.severity}${culprit}" data-diag-line="${diag.line}" data-line-pin="${
          diag.pin ?? ''
        }" tabindex="0">
          <div class="code-diag-head">
            <span class="code-line-pill">第 ${diag.line} 行</span>
            <span class="code-arrow">→</span>
            <span class="code-gpio-pill">${escapeHtml(gpio)}</span>
            ${
              diag.conflictType
                ? `<span class="badge badge-danger">${escapeHtml(diag.conflictType)}</span>`
                : '<span class="badge badge-warn">解析提示</span>'
            }
          </div>
          ${diag.snippet ? `<code class="code-snippet">${escapeHtml(diag.snippet)}</code>` : ''}
          <p class="code-diag-message">${escapeHtml(diag.message)}</p>
        </li>`;
    })
    .join('');
}

function codeExportIssue(): string {
  const scan = state.codeScan;
  if (!scan || !scan.signals.length) return '请先扫描包含 GPIO 调用的源码。';
  if (state.codeText !== scan.source) return '源码已修改，请重新扫描后再复制或导出补丁。';
  if (!state.result.solved || state.result.unsat || state.result.postConflicts.length) return '当前接线没有通过校验的解，请先处理冲突。';
  if (scan.reroute.reroutedConfig.signals.some(signal => state.result.reroutedConfig.signals.find(current => current.signalId === signal.signalId)?.assignedPin !== signal.assignedPin)) return '接线已变化，请重新扫描源码后再复制。';
  if (!state.codePatch || state.codePatch.empty) return '无法确认全部引脚，请将动态参数改为明确的 GPIO 编号或常量后重新扫描。';
  return '';
}

function renderCodeView(scan: CodeScanResult): string {
  const lines = scan.source.split(/\r?\n/);
  const diagPinByLine = new Map<number, number>();
  for (const diag of scan.diagnostics) {
    if (diag.pin !== null) diagPinByLine.set(diag.line, diag.pin);
  }
  const mapPinByLine = new Map<number, number>();
  for (const mapping of scan.signals) {
    mapPinByLine.set(mapping.line, mapping.assignedPin);
    if (mapping.defineLine !== null) mapPinByLine.set(mapping.defineLine, mapping.assignedPin);
  }
  const diagLines = new Set(scan.diagnostics.filter((diag) => diag.conflictType !== null).map((diag) => diag.line));
  for (const mapping of scan.signals) {
    if (mapping.defineLine !== null) diagLines.add(mapping.defineLine);
  }
  return `
    <div class="code-view" data-code-view>
      ${lines
        .map((line, index) => {
          const no = index + 1;
          const pin = diagPinByLine.get(no) ?? mapPinByLine.get(no);
          const hasDiag = diagLines.has(no);
          return `<div class="code-line${hasDiag ? ' has-diag' : ''}${
            state.codeCulpritLine === no ? ' is-culprit' : ''
          }" data-code-line="${no}"${pin !== undefined ? ` data-line-pin="${pin}"` : ''}>
            <span class="cl-no">${no}</span><span class="cl-text">${escapeHtml(line)}</span>
          </div>`;
        })
        .join('')}
    </div>`;
}

function renderCodeResult(): string {
  const scan = state.codeScan;
  if (!scan) {
    return '<div class="code-empty">粘贴任意 AI 生成的 Arduino C++ 或 MicroPython 代码，或直接把 .ino / .cpp / .py 文件拖到这里，松手即解析。</div>';
  }
  const issue = codeExportIssue();
  if (state.codeText !== scan.source) return `<div class="code-empty" role="status">${issue}</div>`;
  const patch = state.codePatch;
  const notes = scan.notes.map((note) => `<span class="code-note-pill">${escapeHtml(note)}</span>`).join('');
  const reroutedSignals = scan.reroute.unsat ? [] : scan.reroute.reroutedConfig.signals;
  const changedLines = new Set<number>();
  for (const mapping of scan.signals) {
    const next = reroutedSignals.find((signal) => signal.signalId === mapping.signalId);
    if (next && next.assignedPin !== mapping.assignedPin) changedLines.add(mapping.line);
  }

  const mapRows =
    scan.signals.length > 0
      ? scan.signals
          .map((signal) => {
            const newPin = reroutedSignals.find((item) => item.signalId === signal.signalId)?.assignedPin ?? null;
            const changed = newPin !== null && newPin !== signal.assignedPin;
            return `
              <div class="code-map-row${changed ? ' is-changed' : ''}" data-line-pin="${signal.assignedPin}">
                <span class="map-line">L${signal.line}</span>
                <span class="map-signal mono">${escapeHtml(signal.signalId)}</span>
                <span class="map-periph">${escapeHtml(signal.peripheral)}</span>
                <span class="map-pin mono">GPIO ${signal.assignedPin}${
                  newPin === null
                    ? ''
                    : changed
                      ? ` → <strong class="pin-change">GPIO ${newPin}</strong>`
                      : ' · 保持'
                }</span>
              </div>`;
          })
          .join('')
      : '<div class="code-empty">未提取到任何 GPIO 语句。</div>';

  const patchBlock = patch
    ? `<details class="fold" data-fold="patch"${state.foldPatch ? ' open' : ''}>
        <summary>代码 Patch 预览（<span class="diff-del-legend">红 - 原危险引脚</span> / <span class="diff-add-legend">绿 + 安全引脚</span>）</summary>
        <div class="code-patch-meta">${
          patch.changedLines > 0 ? `改写 ${patch.changedLines} 行` : '无需改写业务代码'
        } · 含 pins 映射</div>
        <pre class="code-patch" data-patch-preview>${patch.lines
          .map((line) => `<span class="diff-line diff-${line.type}">${escapeHtml(line.content)}</span>`)
          .join('')}</pre>
      </details>`
    : '';

  const changedCount = scan.signals.filter((signal) => changedLines.has(signal.line)).length;
  const hasAnySignal = scan.config.signals.length > 0;

  return `
    <div class="code-summary">
      <div class="code-notes">${notes}</div>
      <div class="code-stats">
        <span class="code-stat"><strong>${scan.signals.length}</strong> 条信号</span>
        <span class="code-stat"><strong>${scan.conflicts.length}</strong> 项冲突</span>
        <span class="code-stat"><strong>${changedCount}</strong> 处改线</span>
        <span class="code-stat"><strong>${scan.reroute.unsat ? '无解' : scan.reroute.postConflicts.length}</strong> 条残余</span>
      </div>
    </div>
    ${issue ? `<div class="code-empty" role="status">${issue}</div>` : ''}
    <div class="export-row">
      <button class="btn btn-primary" type="button" data-action="copy-fixed-code"${
        issue ? ' disabled' : ''
      }>一键复制修复后完整代码</button>
      <button class="btn" type="button" data-action="copy-ai-prompt"${
        hasAnySignal || scan.reroute.unsat ? '' : ' disabled'
      }>复制给 AI 的硬件护栏 Prompt</button>
      <button class="btn" type="button" data-action="export-patch"${
        patch && !patch.empty ? '' : ' disabled'
      }>导出代码 Patch</button>
    </div>
    <div class="code-section-title">逐行定位：代码第几行 → 板子哪个引脚（悬停同步脉冲，点击定位代码）</div>
    <ul class="code-diag-list">${renderCodeDiagItems(scan)}</ul>
    <div class="code-section-title">代码行（点击或悬停联动开发板）</div>
    ${renderCodeView(scan)}
    <div class="code-section-title">提取语句与引脚映射</div>
    <div class="code-map-list">${mapRows}</div>
    ${patchBlock}`;
}

function renderCodeTab(): string {
  return `
    <div class="tab-pane" data-pane="code">
      <div class="code-drop" data-code-drop>
        <div class="code-drop-head">
          <span>AI 生成代码输入 · .ino / .cpp / .py 直接拖入松手即解析</span>
          <span class="code-file-name">${escapeHtml(state.codeFileName ?? '粘贴或拖入文件')}</span>
        </div>
        <textarea id="code-bench-input" class="code-input" spellcheck="false"
          placeholder="在这里粘贴 AI 生成的 Arduino C++ 或 MicroPython 代码，例如 #define SERVO_PIN 34 / analogRead(27) / ledcSetup(0, 2000, 8) / Wire.begin(21, 22) / WiFi.begin(...)">${escapeHtml(
            state.codeText,
          )}</textarea>
        <div class="code-drop-mask"><span>松手即解析 · 直接映射到实验台</span></div>
      </div>
      <div class="code-actions">
        <button class="btn btn-primary" type="button" data-action="scan-code">扫描并映射到实验台</button>
        <button class="btn" type="button" data-action="sample-arduino">加载 Arduino 示例</button>
        <button class="btn" type="button" data-action="sample-micropython">加载 MicroPython 示例</button>
        <label class="btn file-btn">选择本地文件
          <input id="code-file-input" class="file-input-hidden" type="file" accept=".ino,.cpp,.cc,.c,.h,.hpp,.py,.txt" />
        </label>
      </div>
      <div id="code-bench-result" class="code-result">${renderCodeResult()}</div>
    </div>`;
}

// ---------------------------------------------------------------------------
// 右侧聚焦面板：Tab 2 诊断与拆弹
// ---------------------------------------------------------------------------

function renderConflictCard(item: PinConflictItem): string {
  return `
    <article class="conflict-card" data-conflict-pins="${item.pins.join(',')}" title="点击脉冲高亮对应引脚">
      <div class="conflict-head">
        <span class="badge badge-danger">${escapeHtml(SEVERITY_LABELS[item.severity])}</span>
        <span class="conflict-type">${escapeHtml(item.conflictType)}</span>
        <span class="conflict-type-zh">${escapeHtml(CONFLICT_TYPE_LABELS[item.conflictType])}</span>
      </div>
      <div class="conflict-pins">
        <span class="mono">${escapeHtml(item.pins.map(formatPin).join(', '))}</span>
        <span class="conflict-signals">${escapeHtml(item.signalIds.join(', '))}</span>
      </div>
      <p class="conflict-message">${escapeHtml(item.message)}</p>
      <p class="conflict-suggestion">建议：${escapeHtml(item.suggestion)}</p>
    </article>`;
}

function renderStatusBanner(): string {
  const result = state.result;
  const residual = result.postConflicts.length;
  const unsat = result.unsat;
  const isEmptyInput = state.activeConfig.signals.length === 0;
  const isClean = !unsat && !isEmptyInput && result.solved && residual === 0;
  const bannerClass = unsat ? 'is-bad' : isEmptyInput ? 'is-empty' : isClean ? 'is-ok' : 'is-bad';
  const title = unsat
    ? '无可行解 · 约束不可满足'
    : isEmptyInput
      ? '未识别到外设信号'
      : isClean
        ? '无冲突 · 已求解'
        : '仍有残余冲突';
  const sub = unsat
    ? unsat.message
    : isEmptyInput
      ? '请检查自然语言清单中的外设名称与 GPIO 引脚'
      : `残余冲突 ${residual} 条 · solved=${String(result.solved)} · 求解 ${result.solveMs.toFixed(3)} ms`;
  const badgeClass = unsat ? 'badge-danger' : isEmptyInput ? 'badge-neutral' : isClean ? 'badge-ok' : 'badge-danger';
  const badgeText = unsat ? '无可行解' : isEmptyInput ? '待补充' : isClean ? '绿色状态' : '需处理';
  return `
    <div class="status-banner ${bannerClass}">
      <div>
        <div class="status-title">${title}</div>
        <div class="status-sub">${escapeHtml(sub)}</div>
      </div>
      <span class="badge ${badgeClass}">${badgeText}</span>
    </div>`;
}

function renderUnsatBox(): string {
  const unsat = state.result.unsat;
  if (!unsat) return '';
  return `
    <div class="unsat-box">
      <div class="section-label">无解约束 / 冲突集</div>
      <div class="unsat-line"><strong>冲突信号（${unsat.signalIds.length}）：</strong><span class="mono">${escapeHtml(
        unsat.signalIds.join(', '),
      )}</span></div>
      <div class="unsat-line"><strong>资源需求：</strong>需要 ${unsat.required}，可用 ${unsat.available}</div>
      <div class="unsat-line"><strong>约束集（${unsat.constraintIds.length} 条）：</strong></div>
      <pre class="unsat-constraints">${escapeHtml(unsat.constraintIds.join('\n'))}</pre>
    </div>`;
}

function renderDiffList(): string {
  const result = state.result;
  const unsat = result.unsat;
  const reroutedSignals = unsat ? [] : result.reroutedConfig.signals;
  const beforeSignals = state.baseConfig.signals;
  if (reroutedSignals.length === 0) {
    const text = unsat
      ? '无可行解，未生成重路由引脚分配'
      : state.activeConfig.signals.length === 0
        ? '未识别到外设信号，未生成引脚分配'
        : '无重路由信号';
    return `<div class="empty">${text}</div>`;
  }
  return `
    <div class="diff-list">
      ${reroutedSignals
        .map((signal, index) => {
          const before = beforeSignals.find((item) => item.signalId === signal.signalId) ?? beforeSignals[index];
          const oldPin = before ? before.assignedPin : null;
          const changed = oldPin !== null && oldPin !== signal.assignedPin;
          const pwmText =
            signal.mode === 'PWM' ? `T${signal.pwmTimer ?? '-'} @ ${signal.pwmFreqHz ?? 0}Hz` : '—';
          return `
            <div class="diff-row${changed ? ' is-changed' : ''}" data-line-pin="${signal.assignedPin}">
              <div class="diff-row-top">
                <span class="diff-signal mono">${escapeHtml(signal.signalId)}</span>
                <span class="diff-macro mono">${escapeHtml(signal.macroName)}</span>
                <span class="diff-pin mono">${
                  oldPin === null ? '—' : `GPIO ${oldPin}`
                } <span class="diff-arrow">→</span> <strong class="pin-change">GPIO ${signal.assignedPin}</strong></span>
                <span class="${changed ? 'badge badge-warn' : 'badge badge-neutral'}">${changed ? '改线' : '保持'}</span>
              </div>
              <div class="diff-row-sub">
                <span>${escapeHtml(signal.peripheral)}</span>
                <span>${escapeHtml(signal.mode)}</span>
                <span>${escapeHtml(pwmText)}</span>
                <span>${escapeHtml(signal.powerRail)}</span>
              </div>
            </div>`;
        })
        .join('')}
    </div>`;
}

function renderFixes(): string {
  const result = state.result;
  const fixes: string[] = [];
  if (result.migratedTo5V.length > 0) {
    fixes.push(`迁移至 EXT_5V：${result.migratedTo5V.join(', ')}`);
  }
  for (const fix of result.voltageDividerFixes) {
    fixes.push(`${fix.macroName} 分压修正：${fix.fromV}V → ${fix.toV}V（${fix.suggestion}）`);
  }
  if (fixes.length === 0) return '';
  return `<ul class="fix-list">${fixes.map((fix) => `<li>${escapeHtml(fix)}</li>`).join('')}</ul>`;
}

function renderSourceFold(): string {
  const presetButtons = payload.presets
    .map((preset) => {
      const active = state.activePresetId === preset.presetId;
      return `
        <button class="preset-btn${active ? ' is-active' : ''}" type="button"
          data-action="preset" data-preset-id="${escapeHtml(preset.presetId)}">
          <span class="preset-name">${escapeHtml(preset.name)}</span>
          <span class="preset-sub">${escapeHtml(preset.presetId)} · ${preset.signals.length} 信号 · ${
            preset.wifiEnabled ? 'Wi-Fi 开' : 'Wi-Fi 关'
          }</span>
        </button>`;
    })
    .join('');
  const notes =
    state.bomNotes.length > 0
      ? `<ul class="notes">${state.bomNotes.map((note) => `<li>${escapeHtml(note)}</li>`).join('')}</ul>`
      : '';
  const fallbackLine =
    state.bomFallback === null
      ? ''
      : `<div class="meta-line">编译方式：${
          state.bomFallback ? '零 Key 正则词典降级（compileHardwareBomLocal）' : '远程 LLM'
        }</div>`;
  const importErrorBlock =
    state.importErrors.length > 0
      ? `<div class="import-errors" role="alert">
          <div class="import-errors-title">导入失败（${state.importErrors.length} 项校验未通过），当前配置未变更：</div>
          <ul>${state.importErrors
            .map(
              (error) =>
                `<li><span class="mono">${escapeHtml(error.path)}</span>：${escapeHtml(error.message)}</li>`,
            )
            .join('')}</ul>
        </div>`
      : '';

  return `
    <details class="fold" data-fold="source"${state.foldSource ? ' open' : ''}>
      <summary>数据源与硬件清单（预设 / 自然语言 / 自定义 JSON）</summary>
      <div class="fold-body">
        <div class="section-label">预设方案</div>
        <div class="preset-list">${presetButtons}</div>
        <div class="meta-line">当前数据源：${escapeHtml(state.sourceLabel)}</div>

        <div class="section-label">自然语言硬件清单</div>
        <textarea id="bom-input" class="bom-input" placeholder="描述外设与 GPIO，例如：Wi-Fi 宠物喂食器，SG90 舵机 GPIO34，OLED，土壤传感器 GPIO27">${escapeHtml(
          state.bomText,
        )}</textarea>
        <div class="btn-row">
          <button class="btn btn-primary" type="button" data-action="compile">编译并分析</button>
        </div>
        ${notes}
        ${fallbackLine}

        <div class="section-label">导入自定义硬件清单 JSON</div>
        <div class="import-box">
          <input id="custom-json-file" class="file-input" type="file" accept=".json,application/json" />
          <textarea id="custom-json-input" class="bom-input json-input" placeholder="粘贴单个预设 JSON（含 signals，可选 boardCapabilities 覆盖）">${escapeHtml(
            state.customJsonText,
          )}</textarea>
          <div class="btn-row">
            <button class="btn btn-primary" type="button" data-action="import-custom">导入自定义配置</button>
          </div>
          ${importErrorBlock}
        </div>
      </div>
    </details>`;
}

function renderCspFold(): string {
  const result = state.result;
  return `
    <details class="fold" data-fold="csp"${state.foldCsp ? ' open' : ''}>
      <summary>CSP 节点 / 回溯统计明细</summary>
      <div class="fold-body">
        <div class="stat-grid">
          <div class="stat"><span class="stat-label">重路由前冲突</span><span class="stat-value">${result.preConflicts.length}</span></div>
          <div class="stat"><span class="stat-label">重路由后残余冲突</span><span class="stat-value">${result.postConflicts.length}</span></div>
          <div class="stat"><span class="stat-label">CSP 访问节点</span><span class="stat-value">${result.solverStats.nodesVisited}</span></div>
          <div class="stat"><span class="stat-label">回溯 / 裁剪</span><span class="stat-value">${result.solverStats.backtracks} / ${result.solverStats.prunedValues}</span></div>
          <div class="stat"><span class="stat-label">求解耗时</span><span class="stat-value">${result.solveMs.toFixed(3)} ms</span></div>
          <div class="stat"><span class="stat-label">求解状态</span><span class="stat-value">${result.solved ? 'SAT' : 'UNSAT'}</span></div>
        </div>
        <div class="meta-line">约束模型：全引脚 all-different + 异频 PWM LEDC Timer 隔离（Timer 0..3）+ 3.3V LDO 电流迁移阈值 ${EXT_POWER_MIGRATION_MA} mA。</div>
        ${
          result.musConstraintIds.length > 0
            ? `<div class="meta-line">最小不可满足约束集（${result.musConstraintIds.length} 条）：<span class="mono">${escapeHtml(
                result.musConstraintIds.slice(0, 12).join(', '),
              )}${result.musConstraintIds.length > 12 ? ' …' : ''}</span></div>`
            : ''
        }
      </div>
    </details>`;
}

function renderDiagTab(): string {
  const result = state.result;
  const conflicts = result.preConflicts;
  const conflictCards =
    conflicts.length > 0
      ? `<div class="conflict-list">${conflicts.map(renderConflictCard).join('')}</div>`
      : '<div class="empty ok-empty">当前接线未检出冲突；可切到「AI 代码体检」继续检查代码。</div>';

  return `
    <div class="tab-pane" data-pane="diag">
      ${renderStatusBanner()}
      ${renderUnsatBox()}
      <div class="diag-summary">
        <span class="diag-chip">冲突 <strong>${conflicts.length}</strong> 条</span>
        <span class="diag-chip">残余 <strong>${result.postConflicts.length}</strong> 条</span>
        <span class="diag-chip">求解 <strong>${result.solveMs.toFixed(2)}</strong> ms</span>
      </div>
      <div class="section-label">冲突诊断卡（${conflicts.length} 条 · 点击脉冲引脚）</div>
      ${conflictCards}
      <div class="section-label">旧引脚 → 新引脚 Diff 列表</div>
      ${renderDiffList()}
      ${renderFixes()}
      ${renderSourceFold()}
      ${renderCspFold()}
    </div>`;
}

// ---------------------------------------------------------------------------
// 右侧聚焦面板：Tab 3 导出与接实物
// ---------------------------------------------------------------------------

function renderExportChecklist(): string {
  const result = state.result;
  const signals = result.unsat ? [] : result.reroutedConfig.signals;
  const extSignals = signals.filter((signal) => signal.powerRail === 'EXT_5V');
  const pwmTimers = result.pwmTimers;
  const items: Array<{ title: string; body: string; tone: 'ok' | 'warn' | 'info' }> = [];

  if (extSignals.length > 0) {
    items.push({
      title: '外接供电 + 共地 GND',
      tone: result.migratedTo5V.length > 0 ? 'warn' : 'info',
      body: extSignals
        .map((signal) => `${signal.macroName}（GPIO ${signal.assignedPin}）→ EXT_5V`)
        .join('；'),
    });
  } else {
    items.push({ title: '供电轨', tone: 'ok', body: '全部外设由板载 3.3V LDO 供电，无需外接 5V 模块。' });
  }
  if (result.voltageDividerFixes.length > 0) {
    items.push({
      title: '5V 逻辑分压',
      tone: 'warn',
      body: result.voltageDividerFixes
        .map((fix) => `${fix.macroName}：${fix.fromV}V → ${fix.toV}V（${fix.suggestion}）`)
        .join('；'),
    });
  } else {
    items.push({ title: '逻辑电平', tone: 'ok', body: '没有超过 3.3V 的逻辑信号，无需电阻分压。' });
  }
  if (pwmTimers.length > 0) {
    items.push({
      title: 'PWM / LEDC Timer',
      tone: 'info',
      body: pwmTimers
        .map((timer) => `${timer.macroName} → Timer ${timer.pwmTimer} @ ${timer.pwmFreqHz} Hz`)
        .join('；'),
    });
  } else {
    items.push({ title: 'PWM / LEDC Timer', tone: 'ok', body: '当前无 PWM 输出信号。' });
  }
  items.push({
    title: '上电前自检',
    tone: 'info',
    body: '插 USB-C → 拨下 POWER 开关 → 观察终端 POST；绿灯平稳后再执行 FLASH 烧录。',
  });

  return `
    <div class="check-list">
      ${items
        .map(
          (item) => `
            <div class="check-item tone-${item.tone}">
              <div class="check-title">${escapeHtml(item.title)}</div>
              <div class="check-body">${escapeHtml(item.body)}</div>
            </div>`,
        )
        .join('')}
    </div>`;
}

function renderExportTab(): string {
  const result = state.result;
  const isEmptyInput = state.activeConfig.signals.length === 0;
  const isUnsat = result.unsat !== null;
  const canExport = result.pinsHeader.length > 0 && !isUnsat && !isEmptyInput;
  const codeText = isEmptyInput
    ? '/* 未识别到外设信号，未生成 pins.h */'
    : result.pinsHeader.length > 0
      ? result.pinsHeader
      : '/* 求解失败，未生成 pins.h */';
  const canPrompt = result.solved || isUnsat;
  const caps = state.caps;

  return `
    <div class="tab-pane" data-pane="export">
      ${renderStatusBanner()}
      <div class="section-label">pins.h 预览（内核确定性输出）</div>
      <div class="btn-row">
        <button class="btn btn-primary" type="button" data-action="copy"${canExport ? '' : ' disabled'}>复制 pins.h</button>
        <button class="btn" type="button" data-action="download"${canExport ? '' : ' disabled'}>下载 pins.h</button>
      </div>
      <pre class="code-block">${escapeHtml(codeText)}</pre>

      <div class="section-label">最后半米：代码与 AI 护栏</div>
      ${codeExportIssue() ? `<div class="code-empty" role="status">${codeExportIssue()}</div>` : ''}
      <div class="export-grid">
        <button class="btn" type="button" data-action="copy-fixed-code"${
          codeExportIssue() ? ' disabled' : ''
        }>一键复制修复后完整代码</button>
        <button class="btn" type="button" data-action="copy-ai-prompt"${canPrompt ? '' : ' disabled'}>复制给 AI 的硬件护栏 Prompt</button>
        <button class="btn" type="button" data-action="export-patch"${
          codeExportIssue() ? ' disabled' : ''
        }>导出代码 Patch</button>
      </div>

      <div class="section-label">接实物清单</div>
      ${renderExportChecklist()}

      <div class="section-label">当前能力矩阵</div>
      <div class="caps-grid">
        <div class="caps-row"><span>开发板</span><strong class="mono">${escapeHtml(caps.board)}</strong></div>
        <div class="caps-row"><span>LDO 安全上限</span><strong class="mono">${caps.ldoSafeMa} mA</strong></div>
        <div class="caps-row"><span>Wi-Fi TX 峰值</span><strong class="mono">${caps.wifiTxPeakMa} mA</strong></div>
        <div class="caps-row"><span>GPIO 耐压</span><strong class="mono">${caps.logicMaxV} V</strong></div>
        <div class="caps-row"><span>Flash 禁区</span><strong class="mono">${caps.flashForbiddenPins.join(', ')}</strong></div>
        <div class="caps-row"><span>Strapping</span><strong class="mono">${Object.keys(caps.strappingPins).join(', ')}</strong></div>
        <div class="caps-row"><span>只读输入</span><strong class="mono">${caps.inputOnlyPins.join(', ')}</strong></div>
        <div class="caps-row"><span>ADC1 / ADC2</span><strong class="mono">${caps.adc1Pins.join(',')} / ${caps.adc2Pins.join(',')}</strong></div>
        <div class="caps-row"><span>安全输出</span><strong class="mono">${caps.safeOutputPins.join(', ')}</strong></div>
      </div>
    </div>`;
}

function renderFocusPanel(): string {
  const tab = state.activeTab;
  const scan = state.codeScan;
  const conflictCount = state.result.preConflicts.length;
  const codeBadge = scan ? `<span class="tab-badge ${scan.conflicts.length > 0 ? 'is-danger' : 'is-ok'}">${scan.conflicts.length}</span>` : '';
  const diagBadge = `<span class="tab-badge ${conflictCount > 0 ? 'is-danger' : 'is-ok'}">${conflictCount}</span>`;
  return `
    <aside class="focus-panel">
      <div class="focus-tabs" role="tablist" aria-label="聚焦任务">
        <button class="focus-tab${tab === 'code' ? ' is-active' : ''}" type="button" role="tab"
          aria-selected="${tab === 'code' ? 'true' : 'false'}" data-action="tab" data-tab="code">
          <span class="tab-index">01</span><span class="tab-label">AI 代码体检</span>${codeBadge}
        </button>
        <button class="focus-tab${tab === 'diag' ? ' is-active' : ''}" type="button" role="tab"
          aria-selected="${tab === 'diag' ? 'true' : 'false'}" data-action="tab" data-tab="diag">
          <span class="tab-index">02</span><span class="tab-label">诊断与拆弹</span>${diagBadge}
        </button>
        <button class="focus-tab${tab === 'export' ? ' is-active' : ''}" type="button" role="tab"
          aria-selected="${tab === 'export' ? 'true' : 'false'}" data-action="tab" data-tab="export">
          <span class="tab-index">03</span><span class="tab-label">导出与接实物</span>
        </button>
      </div>
      <div class="focus-body">
        ${tab === 'code' ? renderCodeTab() : tab === 'diag' ? renderDiagTab() : renderExportTab()}
      </div>
    </aside>`;
}

function render(): void {
  app.innerHTML = `
    ${renderTopbar()}
    <main class="workspace">
      <section class="stage">
        <div id="workbench-host"></div>
      </section>
      ${renderFocusPanel()}
    </main>`;
  const workbenchHost = document.getElementById('workbench-host');
  if (workbenchHost) {
    mountWorkbench(workbenchHost, benchHost, benchState);
  }
}

// ---------------------------------------------------------------------------
// 场景切换 / 导入 / 代码体检
// ---------------------------------------------------------------------------

function selectPreset(presetId: string): void {
  const preset = payload.presets.find((item) => item.presetId === presetId);
  if (!preset) return;
  resetBenchPower();
  state.activeConfig = preset;
  state.baseConfig = preset;
  state.caps = builtInCaps;
  recompute();
  state.sourceLabel = `预设 · ${preset.name}`;
  state.activePresetId = preset.presetId;
  state.isCustom = false;
  state.bomNotes = [];
  state.bomFallback = null;
  state.importErrors = [];
  state.history = [];
  render();
}

async function compileBom(): Promise<void> {
  const compiled = await compileHardwareBom(state.bomText, {
    presetId: 'compiled_bom',
    name: '自然语言硬件清单',
  });
  resetBenchPower();
  state.activeConfig = compiled.config;
  state.baseConfig = compiled.config;
  state.caps = builtInCaps;
  recompute();
  state.sourceLabel = '自然语言硬件清单（零 Key 本地编译）';
  state.activePresetId = null;
  state.isCustom = false;
  state.bomNotes = compiled.notes;
  state.bomFallback = compiled.fallbackUsed;
  state.importErrors = [];
  state.history = [];
  render();
}

function importCustomBom(rawText: string): void {
  const parsed = parseCustomBom(rawText, builtInCaps);
  if (!parsed.ok) {
    state.importErrors = parsed.errors;
    render();
    return;
  }
  resetBenchPower();
  state.activeConfig = parsed.config;
  state.baseConfig = parsed.config;
  state.caps = parsed.capabilities;
  recompute();
  state.sourceLabel = `自定义配置 · ${parsed.config.name}`;
  state.activePresetId = null;
  state.isCustom = true;
  state.bomNotes = [];
  state.bomFallback = null;
  state.importErrors = [];
  state.history = [];
  render();
}

function scanCode(sourceLabel?: string): void {
  const text = state.codeText;
  if (!text.trim()) {
    state.codeScan = null;
    state.codePatch = null;
    render();
    showToast('请先粘贴代码或拖入 .ino / .cpp / .py 文件');
    return;
  }
  const scan = analyzeGeneratedCode(text, builtInCaps);
  state.codeScan = scan;
  state.codePatch = null;
  state.codeCulpritLine = null;
  if (scan.signals.length > 0) {
    resetBenchPower();
    state.caps = builtInCaps;
    state.activeConfig = scan.config;
    state.baseConfig = scan.config;
    recompute();
    state.sourceLabel = sourceLabel ?? `代码体检 · ${state.codeFileName ?? 'AI 生成代码'}`;
    state.activePresetId = null;
    state.isCustom = false;
    state.bomNotes = [];
    state.bomFallback = null;
    state.importErrors = [];
    state.history = [];
  }
  render();
}

function handleCodeFile(file: File): void {
  if (!/\.(ino|cpp|cc|c|h|hpp|py|txt)$/i.test(file.name)) {
    showToast('仅支持拖入 .ino / .cpp / .py 等代码文本文件');
    return;
  }
  void file.text().then((text) => {
    state.codeText = text;
    state.codeFileName = file.name;
    scanCode(`代码体检 · ${file.name}`);
    showToast(`已解析 ${file.name}`);
  });
}

function undo(): void {
  const prev = state.history.pop();
  if (!prev) {
    showToast('没有可撤销的操作');
    return;
  }
  state.activeConfig = prev;
  benchState.rerouteAnim = null;
  recompute();
  playPlug(false);
  appendTerminal(benchState, 'info', '撤销（Ctrl+Z）：恢复上一步接线配置');
  render();
}

function resetToBase(): void {
  pushHistory();
  state.activeConfig = state.baseConfig;
  benchState.rerouteAnim = null;
  recompute();
  playSwitch(false);
  appendTerminal(benchState, 'info', '重置：回到当前数据源的原始引脚配置');
  render();
}

// ---------------------------------------------------------------------------
// 双向高亮锚定：代码行 ↔ SVG 引脚
// ---------------------------------------------------------------------------

const pulseTimers = new Map<number, number>();

function pulsePin(pin: number, durationMs = 1500): void {
  const nodes = document.querySelectorAll<SVGElement>(`.workbench .pin[data-pin="${pin}"]`);
  if (nodes.length === 0) return;
  nodes.forEach((node) => {
    node.classList.remove('is-pulse');
    void node.getBoundingClientRect();
    node.classList.add('is-pulse');
  });
  const prev = pulseTimers.get(pin);
  if (prev) window.clearTimeout(prev);
  pulseTimers.set(
    pin,
    window.setTimeout(() => {
      document
        .querySelectorAll(`.workbench .pin[data-pin="${pin}"]`)
        .forEach((node) => node.classList.remove('is-pulse'));
      pulseTimers.delete(pin);
    }, durationMs),
  );
}

function selectCodeLine(line: number): void {
  const ta = document.querySelector<HTMLTextAreaElement>('#code-bench-input');
  if (!ta) return;
  const lines = ta.value.split(/\r?\n/);
  const target = Math.max(1, Math.min(lines.length, line));
  let start = 0;
  for (let i = 0; i < target - 1; i++) start += lines[i].length + 1;
  const end = start + (lines[target - 1]?.length ?? 0);
  ta.focus({ preventScroll: true });
  ta.setSelectionRange(start, end);
  const lineHeight = parseFloat(getComputedStyle(ta).lineHeight) || 17;
  ta.scrollTop = Math.max(0, (target - 4) * lineHeight);
  const viewLine = document.querySelector<HTMLElement>(`.code-view [data-code-line="${target}"]`);
  if (viewLine) viewLine.scrollIntoView({ block: 'center', behavior: 'smooth' });
}

function applyCulpritDom(line: number, pin: number | null): void {
  document.querySelectorAll('.is-culprit').forEach((node) => node.classList.remove('is-culprit'));
  document
    .querySelectorAll(`[data-diag-line="${line}"], .code-view [data-code-line="${line}"]`)
    .forEach((node) => node.classList.add('is-culprit'));
  state.codeCulpritLine = line;
  if (pin !== null) pulsePin(pin);
  selectCodeLine(line);
}

function codeLineForPin(pin: number): number | null {
  const scan = state.codeScan;
  if (!scan) return null;
  const diag =
    scan.diagnostics.find((item) => item.pin === pin && item.conflictType !== null) ??
    scan.diagnostics.find((item) => item.pin === pin);
  if (diag) return diag.line;
  return scan.signals.find((item) => item.assignedPin === pin)?.line ?? null;
}

function setPinHoverLink(pin: number | null): void {
  document.querySelectorAll('.is-pin-linked').forEach((node) => node.classList.remove('is-pin-linked'));
  if (pin === null) return;
  const line = codeLineForPin(pin);
  if (line === null) return;
  document
    .querySelectorAll(`[data-diag-line="${line}"], .code-view [data-code-line="${line}"]`)
    .forEach((node) => node.classList.add('is-pin-linked'));
  document
    .querySelectorAll(`.code-map-row[data-line-pin="${pin}"], .diff-row[data-line-pin="${pin}"]`)
    .forEach((node) => node.classList.add('is-pin-linked'));
}

function focusCodeForPin(pin: number): void {
  const line = codeLineForPin(pin);
  if (line === null) {
    pulsePin(pin);
    return;
  }
  const targetLine = line;
  state.codeCulpritLine = targetLine;
  if (state.activeTab !== 'code') state.activeTab = 'code';
  render();
  window.requestAnimationFrame(() => {
    applyCulpritDom(targetLine, pin);
    const codeTab = document.querySelector<HTMLElement>('.code-line.is-culprit');
    if (codeTab) codeTab.scrollIntoView({ block: 'center', behavior: 'smooth' });
  });
}

function downloadPatch(): void {
  if (codeExportIssue() || !state.codePatch) return;
  const blob = new Blob([state.codePatch.text], { type: 'text/x-diff;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'pin-conflict-fix.patch';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function downloadHeader(): void {
  const text = state.result.pinsHeader;
  if (!text) return;
  const blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'pins.h';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

const benchHost: BenchHost = {
  getConfig: () => effectiveConfig(),
  getCaps: () => state.caps,
  getResult: () => state.result,
  refresh: () => render(),
  setWifiEnabled: (on) => {
    pushHistory();
    state.activeConfig = { ...state.activeConfig, wifiEnabled: on };
    recompute();
    render();
  },
  assignSignalPin: (signalId, pin) => {
    pushHistory();
    state.activeConfig = {
      ...state.activeConfig,
      signals: state.activeConfig.signals.map((signal) =>
        signal.signalId === signalId ? { ...signal, assignedPin: pin } : signal,
      ),
    };
    recompute();
    render();
  },
  setExtPower: (on) => {
    benchState.extPower5V = on;
    recompute();
    render();
  },
  applyReroute: () => {
    if (state.result.unsat || !state.result.solved) {
      appendTerminal(benchState, 'err', '一键避坑重连中止：当前约束无可行解，未改动任何接线');
      showToast('当前约束无可行解，无法重连');
      render();
      return;
    }
    const oldSignals = state.activeConfig.signals;
    const reroutedSignals = state.result.reroutedConfig.signals;
    const items: RerouteAnimItem[] = [];
    reroutedSignals.forEach((signal, index) => {
      const old = oldSignals.find((item) => item.signalId === signal.signalId) ?? oldSignals[index];
      if (old && old.assignedPin !== signal.assignedPin) {
        items.push({
          signalId: signal.signalId,
          fromPin: old.assignedPin,
          toPin: signal.assignedPin,
          color: PIN_COLORS[index % PIN_COLORS.length],
          delay: items.length * 85,
        });
      }
    });
    pushHistory();
    state.activeConfig = state.result.reroutedConfig;
    recompute();
    if (items.length > 0) {
      unlockAudio();
      benchState.rerouteAnim = { items, landed: 0, at: Number(document.timeline.currentTime) };
      appendTerminal(benchState, 'cmd', `> 一键避坑重连：按 CSP 求解结果依次重连 ${items.length} 根杜邦线 ...`);
    } else {
      appendTerminal(benchState, 'info', '一键避坑重连：当前接线已是最优解，无需改线');
    }
    render();
  },
  pinClicked: (pin) => {
    focusCodeForPin(pin);
  },
};

// ---------------------------------------------------------------------------
// 事件
// ---------------------------------------------------------------------------

app.addEventListener('input', (event) => {
  const target = event.target as HTMLElement;
  if (target.id === 'bom-input') {
    state.bomText = (target as HTMLTextAreaElement).value;
  } else if (target.id === 'custom-json-input') {
    state.customJsonText = (target as HTMLTextAreaElement).value;
  } else if (target.id === 'code-bench-input') {
    const wasScanned = state.codeText === state.codeScan?.source;
    state.codeText = (target as HTMLTextAreaElement).value;
    if (wasScanned !== (state.codeText === state.codeScan?.source)) {
      document.getElementById('code-bench-result')!.innerHTML = renderCodeResult();
    }
  }
});

app.addEventListener('change', (event) => {
  const target = event.target as HTMLElement;
  if (target.id === 'custom-json-file') {
    const file = (target as HTMLInputElement).files?.[0];
    if (!file) return;
    void file.text().then((text) => {
      state.customJsonText = text;
      importCustomBom(text);
    });
  } else if (target.id === 'code-file-input') {
    const file = (target as HTMLInputElement).files?.[0];
    if (file) handleCodeFile(file);
  } else if (target.id === 'scene-select') {
    const value = (target as HTMLSelectElement).value;
    if (value) selectPreset(value);
  }
});

app.addEventListener('toggle', (event) => {
  const el = event.target;
  if (!(el instanceof HTMLDetailsElement)) return;
  const fold = el.dataset.fold;
  if (fold === 'source') state.foldSource = el.open;
  else if (fold === 'csp') state.foldCsp = el.open;
  else if (fold === 'patch') state.foldPatch = el.open;
}, true);

// 拖拽本地代码文件到代码区，松手即解析
app.addEventListener('dragenter', (event) => {
  const zone = (event.target as Element | null)?.closest('.code-drop');
  if (!zone) return;
  event.preventDefault();
  zone.classList.add('is-dragover');
});
app.addEventListener('dragover', (event) => {
  const zone = (event.target as Element | null)?.closest('.code-drop');
  if (!zone) return;
  event.preventDefault();
  if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
});
app.addEventListener('dragleave', (event) => {
  const zone = (event.target as Element | null)?.closest('.code-drop');
  if (!zone) return;
  const related = event.relatedTarget as Node | null;
  if (related && zone.contains(related)) return;
  zone.classList.remove('is-dragover');
});
app.addEventListener('drop', (event) => {
  const zone = (event.target as Element | null)?.closest('.code-drop');
  if (!zone) return;
  event.preventDefault();
  zone.classList.remove('is-dragover');
  const file = event.dataTransfer?.files?.[0];
  if (file) handleCodeFile(file);
});

// 悬停报错代码行 / 诊断 / Diff 行时，同步脉冲开发板对应引脚；悬停开发板引脚时反向高亮代码行
app.addEventListener('pointerover', (event) => {
  const target = event.target as Element | null;
  const pinEl = target?.closest<HTMLElement>('.workbench .pin[data-pin]');
  if (pinEl) {
    const related = event.relatedTarget as Node | null;
    if (!related || !pinEl.contains(related)) {
      const pin = Number(pinEl.dataset.pin);
      if (Number.isInteger(pin)) setPinHoverLink(pin);
    }
  }
  const item = target?.closest<HTMLElement>('[data-line-pin]');
  if (!item) return;
  const related = event.relatedTarget as Node | null;
  if (related && item.contains(related)) return;
  const pin = Number(item.dataset.linePin);
  if (Number.isInteger(pin)) pulsePin(pin);
});
app.addEventListener('pointerout', (event) => {
  const pinEl = (event.target as Element | null)?.closest<HTMLElement>('.workbench .pin[data-pin]');
  if (!pinEl) return;
  const related = event.relatedTarget as Node | null;
  if (related && pinEl.contains(related)) return;
  setPinHoverLink(null);
});

app.addEventListener('click', (event) => {
  const target = event.target as HTMLElement;
  const actionEl = target.closest<HTMLElement>('[data-action]');
  const action = actionEl?.dataset.action;

  if (!action) {
    // 点击板上引脚已在 workbench 内转交 host.pinClicked；这里处理代码行 / 诊断点击
    const lineEl = target.closest<HTMLElement>('[data-diag-line], .code-line[data-code-line]');
    if (lineEl) {
      const line = Number(lineEl.dataset.diagLine ?? lineEl.dataset.codeLine);
      const pinRaw = lineEl.dataset.linePin ?? '';
      const pin = pinRaw === '' ? null : Number(pinRaw);
      if (Number.isInteger(line)) applyCulpritDom(line, pin !== null && Number.isInteger(pin) ? pin : null);
      return;
    }
    const conflictEl = target.closest<HTMLElement>('[data-conflict-pins]');
    if (conflictEl) {
      const pins = (conflictEl.dataset.conflictPins ?? '')
        .split(',')
        .map((part) => Number(part))
        .filter((pin) => Number.isInteger(pin));
      pins.forEach((pin) => pulsePin(pin));
    }
    return;
  }

  if (action === 'tab') {
    const tab = actionEl.dataset.tab as FocusTab | undefined;
    if (tab) {
      state.activeTab = tab;
      render();
    }
    return;
  }
  if (action === 'undo') {
    undo();
    return;
  }
  if (action === 'reset') {
    resetToBase();
    return;
  }
  if (action === 'reroute') {
    benchHost.applyReroute();
    return;
  }
  if (action === 'xray') {
    benchState.xray = !benchState.xray;
    unlockAudio();
    playSwitch(benchState.xray);
    applyXrayUi();
    return;
  }
  if (action === 'mute') {
    unlockAudio();
    setMuted(!isMuted());
    render();
    return;
  }
  if (action === 'tutorial') {
    openTour();
    return;
  }
  if (action === 'preset') {
    selectPreset(actionEl.dataset.presetId ?? '');
    return;
  }
  if (action === 'compile') {
    void compileBom();
    return;
  }
  if (action === 'import-custom') {
    importCustomBom(state.customJsonText);
    return;
  }
  if (action === 'scan-code') {
    unlockAudio();
    scanCode();
    return;
  }
  if (action === 'sample-arduino' || action === 'sample-micropython') {
    const sample = CODE_SAMPLES.find((item) =>
      action === 'sample-arduino' ? item.id === 'arduino' : item.id === 'micropython',
    );
    if (!sample) return;
    state.codeText = sample.code;
    state.codeFileName = sample.label;
    scanCode(`代码体检 · ${sample.label}`);
    return;
  }
  if (action === 'pick-code-file') {
    document.querySelector<HTMLInputElement>('#code-file-input')?.click();
    return;
  }
  if (action === 'copy') {
    const button = actionEl as HTMLButtonElement;
    void copyToClipboard(state.result.pinsHeader).then((ok) => flashCopyButton(button, ok));
    return;
  }
  if (action === 'download') {
    downloadHeader();
    return;
  }
  if (action === 'copy-fixed-code') {
    const button = actionEl as HTMLButtonElement;
    const issue = codeExportIssue();
    const text = !issue && state.codeScan ? buildFixedCode(state.codeText, state.codeScan) : '';
    if (!text) {
      showToast(issue || '无法安全改写全部引脚，未复制代码。');
      flashCopyButton(button, false);
      return;
    }
    void copyToClipboard(text).then((ok) => {
      flashCopyButton(button, ok);
      showToast(ok ? '已复制完整代码，请按文件头说明核对接线和供电。' : '剪贴板写入失败，请检查浏览器权限。');
    });
    return;
  }
  if (action === 'copy-ai-prompt') {
    const button = actionEl as HTMLButtonElement;
    const prompt = buildGuardrailPrompt(state.result, state.caps);
    void copyToClipboard(prompt).then((ok) => {
      flashCopyButton(button, ok);
      if (ok) showToast('已复制给 AI 的硬件护栏 Prompt');
    });
    return;
  }
  if (action === 'export-patch') {
    downloadPatch();
  }
});

window.addEventListener('keydown', (event) => {
  if ((event.ctrlKey || event.metaKey) && event.key.toLowerCase() === 'z' && !event.shiftKey) {
    const target = event.target as HTMLElement | null;
    if (
      target &&
      (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT' || target.isContentEditable)
    ) {
      return;
    }
    event.preventDefault();
    undo();
  }
});

render();
if (!hasSeenTour()) {
  openTour();
}
