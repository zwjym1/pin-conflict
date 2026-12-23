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
import { createCodeDrawer } from './codeDrawer';
import {
  createBenchState,
  mountWorkbench,
  type BenchHost,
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

interface AppState {
  activeConfig: HardwareProjectConfig;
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
}

const DEFAULT_BOM_TEXT =
  'Wi-Fi 智能喂食器：SG90 舵机 GPIO34，OLED 显示，HC-SR04 超声波 GPIO18 GPIO19，土壤传感器 GPIO27，风扇 PWM GPIO16，蜂鸣器 GPIO17';

const initialConfig = payload.presets[0];
const state: AppState = {
  activeConfig: initialConfig,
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
};

const app = document.getElementById('app') as HTMLDivElement;
const benchState = createBenchState();

/** 外部独立 5V 供电拓扑：把 >=150mA 的大电流外设从 3V3_LDO 切到 EXT_5V（与内核迁移阈值一致） */
const EXT_POWER_MIGRATION_MA = 150;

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

function recompute(): void {
  state.result = reroutePins(effectiveConfig(), state.caps);
}

/** 切换数据源时回到默认断电接线状态，但保留终端历史 */
function resetBenchPower(): void {
  benchState.switchOn = false;
  benchState.plugged = false;
  benchState.selectedWire = null;
  benchState.extPower5V = false;
  benchState.lastPhase = 'off';
}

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

function renderLeft(): string {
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
                `<li><span class="mono">${escapeHtml(error.path)}</span>：${escapeHtml(
                  error.message,
                )}</li>`,
            )
            .join('')}</ul>
        </div>`
      : '';

  return `
    <aside class="panel panel-left">
      <h2 class="panel-title">输入</h2>
      <div class="section-label">预设方案</div>
      <div class="preset-list">${presetButtons}</div>

      <div class="section-label">导入自定义硬件清单</div>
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

      <div class="section-label">自然语言硬件清单</div>
      <textarea id="bom-input" class="bom-input" placeholder="描述外设与 GPIO，例如：Wi-Fi 宠物喂食器，SG90 舵机 GPIO34，OLED，土壤传感器 GPIO27">${escapeHtml(
        state.bomText,
      )}</textarea>
      <div class="btn-row">
        <button class="btn btn-primary" type="button" data-action="compile">编译并分析</button>
      </div>
      ${notes}
      ${fallbackLine}
      <div class="meta-line">当前数据源：${escapeHtml(state.sourceLabel)}</div>
    </aside>`;
}

function renderConflictCard(item: PinConflictItem): string {
  return `
    <article class="conflict-card">
      <div class="conflict-head">
        <span class="badge badge-danger">${escapeHtml(SEVERITY_LABELS[item.severity])}</span>
        <span class="conflict-type">${escapeHtml(item.conflictType)}</span>
        <span class="conflict-type-zh">${escapeHtml(CONFLICT_TYPE_LABELS[item.conflictType])}</span>
        <span class="badge badge-neutral">引脚：${escapeHtml(
          item.pins.map(formatPin).join(', '),
        )}</span>
        <span class="badge badge-neutral">信号：${escapeHtml(item.signalIds.join(', '))}</span>
      </div>
      <p class="conflict-message">${escapeHtml(item.message)}</p>
      <p class="conflict-suggestion">建议：${escapeHtml(item.suggestion)}</p>
    </article>`;
}

function renderMiddle(): string {
  const config = state.activeConfig;
  const conflicts = state.result.preConflicts;
  const conflictSignalIds = new Set(conflicts.flatMap((item) => item.signalIds));
  const conflictPins = new Set(conflicts.flatMap((item) => item.pins));

  const rows = config.signals
    .map((signal) => {
      const hitSignals = conflictSignalIds.has(signal.signalId);
      const hitPin = conflictPins.has(signal.assignedPin);
      const rowClass = hitSignals || hitPin ? 'row-conflict' : '';
      const types = conflicts
        .filter(
          (item) =>
            item.signalIds.includes(signal.signalId) || item.pins.includes(signal.assignedPin),
        )
        .map((item) => item.conflictType);
      const uniqueTypes = [...new Set(types)];
      const pwmText =
        signal.mode === 'PWM'
          ? `${signal.pwmFreqHz ?? 0} Hz / T${signal.pwmTimer ?? '-'}`
          : '—';
      return `
        <tr class="${rowClass}">
          <td class="mono">${escapeHtml(signal.signalId)}${
            uniqueTypes.length > 0
              ? `<div>${uniqueTypes
                  .map((type) => `<span class="badge badge-danger">${escapeHtml(type)}</span>`)
                  .join(' ')}</div>`
              : ''
          }</td>
          <td class="mono">${escapeHtml(signal.macroName)}</td>
          <td>${escapeHtml(signal.peripheral)}</td>
          <td class="mono cell-nowrap">${escapeHtml(signal.mode)}</td>
          <td class="pin-cell">${signal.assignedPin}</td>
          <td class="mono cell-nowrap">${escapeHtml(pwmText)}</td>
          <td class="mono cell-nowrap">${signal.logicVoltageV} V</td>
          <td class="mono cell-nowrap">${escapeHtml(signal.powerRail)}</td>
          <td class="mono cell-nowrap">${signal.peakCurrentMa} mA</td>
        </tr>`;
    })
    .join('');

  const table =
    config.signals.length > 0
      ? `<div class="table-wrap"><table>
          <thead>
            <tr>
              <th>信号</th><th>宏名</th><th>外设</th><th>模式</th><th>引脚</th>
              <th>PWM</th><th>电平</th><th>供电轨</th><th>峰值电流</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table></div>`
      : '<div class="empty">当前清单未识别到任何信号</div>';

  const conflictCards =
    conflicts.length > 0
      ? `<div class="conflict-list">${conflicts.map(renderConflictCard).join('')}</div>`
      : '<div class="empty">静态检测未发现冲突</div>';

  return `
    <section class="panel panel-middle">
      <h2 class="panel-title">
        <span>引脚分配与冲突检测</span>
        <span class="badge ${conflicts.length > 0 ? 'badge-danger' : 'badge-ok'}">冲突 ${conflicts.length}</span>
      </h2>
      ${table}
      <div class="section-label">冲突明细（${conflicts.length} 条）</div>
      ${conflictCards}
    </section>`;
}

function renderRight(): string {
  const result = state.result;
  const originalSignals = state.activeConfig.signals;
  const reroutedSignals = result.reroutedConfig.signals;
  const residual = result.postConflicts.length;
  const unsat = result.unsat;
  const isUnsat = unsat !== null;
  const isEmptyInput = originalSignals.length === 0;
  const isClean = !isUnsat && !isEmptyInput && result.solved && residual === 0;

  const rows = reroutedSignals
    .map((signal, index) => {
      const before = originalSignals[index];
      const changed = before && before.assignedPin !== signal.assignedPin;
      const timerText =
        signal.mode === 'PWM' ? `T${signal.pwmTimer ?? '-'} @ ${signal.pwmFreqHz ?? 0} Hz` : '—';
      return `
        <tr>
          <td class="mono">${escapeHtml(signal.signalId)}</td>
          <td class="mono">${before ? before.assignedPin : '—'}</td>
          <td class="pin-cell pin-change">${signal.assignedPin}</td>
          <td class="mono cell-nowrap">${escapeHtml(signal.mode)}</td>
          <td class="mono cell-nowrap">${escapeHtml(timerText)}</td>
          <td class="mono cell-nowrap">${escapeHtml(signal.powerRail)}</td>
          <td class="mono">${
            changed ? '<span class="pin-change">改线</span>' : '<span class="pin-same">保持</span>'
          }</td>
        </tr>`;
    })
    .join('');

  const emptyTableText = isUnsat
    ? '无可行解，未生成重路由引脚分配'
    : isEmptyInput
      ? '未识别到外设信号，未生成引脚分配'
      : '无重路由信号';

  const table =
    reroutedSignals.length > 0
      ? `<div class="table-wrap"><table>
          <thead>
            <tr>
              <th>信号</th><th>原引脚</th><th>新引脚</th><th>模式</th><th>PWM</th><th>供电轨</th><th>变更</th>
            </tr>
          </thead>
          <tbody>${rows}</tbody>
        </table></div>`
      : `<div class="empty">${emptyTableText}</div>`;

  const residualCards =
    residual > 0 && !isUnsat
      ? `<div class="conflict-list">${result.postConflicts.map(renderConflictCard).join('')}</div>`
      : '';

  const unsatBox = unsat
    ? `<div class="unsat-box">
        <div class="section-label">无解约束 / 冲突集</div>
        <div class="unsat-line"><strong>冲突信号（${unsat.signalIds.length}）：</strong><span class="mono">${escapeHtml(
          unsat.signalIds.join(', '),
        )}</span></div>
        <div class="unsat-line"><strong>资源需求：</strong>需要 ${unsat.required}，可用 ${unsat.available}</div>
        <div class="unsat-line"><strong>约束集（${unsat.constraintIds.length} 条）：</strong></div>
        <pre class="unsat-constraints">${escapeHtml(unsat.constraintIds.join('\n'))}</pre>
      </div>`
    : '';

  const fixes: string[] = [];
  if (result.migratedTo5V.length > 0) {
    fixes.push(`迁移至 EXT_5V：${result.migratedTo5V.join(', ')}`);
  }
  for (const fix of result.voltageDividerFixes) {
    fixes.push(
      `${fix.macroName} 分压修正：${fix.fromV}V → ${fix.toV}V（${fix.suggestion}）`,
    );
  }

  const canExport = result.pinsHeader.length > 0 && !isUnsat && !isEmptyInput;
  const codeText = isEmptyInput
    ? '/* 未识别到外设信号，未生成 pins.h */'
    : result.pinsHeader.length > 0
      ? result.pinsHeader
      : '/* 求解失败，未生成 pins.h */';

  const titleBadgeClass = isUnsat
    ? 'badge-danger'
    : isEmptyInput
      ? 'badge-neutral'
      : isClean
        ? 'badge-ok'
        : 'badge-danger';
  const titleBadgeText = isUnsat
    ? '无可行解'
    : isEmptyInput
      ? '未识别信号'
      : `残余冲突 ${residual}`;

  const bannerClass = isUnsat ? 'is-bad' : isEmptyInput ? 'is-empty' : isClean ? 'is-ok' : 'is-bad';
  const bannerTitle = isUnsat
    ? '无可行解 · 约束不可满足'
    : isEmptyInput
      ? '未识别到外设信号'
      : isClean
        ? '无冲突 · 已求解'
        : '仍有残余冲突';
  const bannerSub = isUnsat
    ? unsat.message
    : isEmptyInput
      ? '请检查自然语言清单中的外设名称与 GPIO 引脚'
      : `残余冲突 ${residual} 条 · solved=${String(result.solved)} · 求解 ${result.solveMs.toFixed(3)} ms`;
  const bannerBadgeClass = isUnsat
    ? 'badge-danger'
    : isEmptyInput
      ? 'badge-neutral'
      : isClean
        ? 'badge-ok'
        : 'badge-danger';
  const bannerBadgeText = isUnsat
    ? '无可行解'
    : isEmptyInput
      ? '待补充'
      : isClean
        ? '绿色状态'
        : '需处理';

  return `
    <section class="panel panel-right">
      <h2 class="panel-title">
        <span>重路由结果与 pins.h</span>
        <span class="badge ${titleBadgeClass}">${titleBadgeText}</span>
      </h2>
      <div class="status-banner ${bannerClass}">
        <div>
          <div class="status-title">${bannerTitle}</div>
          <div class="status-sub">${escapeHtml(bannerSub)}</div>
        </div>
        <span class="badge ${bannerBadgeClass}">${bannerBadgeText}</span>
      </div>
      ${unsatBox}

      <div class="stat-grid">
        <div class="stat"><span class="stat-label">重路由前冲突</span><span class="stat-value">${result.preConflicts.length}</span></div>
        <div class="stat"><span class="stat-label">重路由后残余冲突</span><span class="stat-value">${residual}</span></div>
        <div class="stat"><span class="stat-label">CSP 访问节点</span><span class="stat-value">${result.solverStats.nodesVisited}</span></div>
        <div class="stat"><span class="stat-label">回溯 / 裁剪</span><span class="stat-value">${result.solverStats.backtracks} / ${result.solverStats.prunedValues}</span></div>
      </div>

      ${
        fixes.length > 0
          ? `<div class="section-label">供电 / 电平修正（${fixes.length}）</div>
             <ul class="fix-list">${fixes.map((fix) => `<li>${escapeHtml(fix)}</li>`).join('')}</ul>`
          : ''
      }

      <div class="section-label">重路由后引脚分配</div>
      ${table}
      ${residualCards}

      <div class="section-label">pins.h 预览</div>
      <div class="btn-row">
        <button class="btn" type="button" data-action="copy"${canExport ? '' : ' disabled'}>复制</button>
        <button class="btn" type="button" data-action="download"${canExport ? '' : ' disabled'}>下载 pins.h</button>
      </div>
      <pre class="code-block">${escapeHtml(codeText)}</pre>
    </section>`;
}

function render(): void {
  const caps = state.caps;
  const customBadge = state.isCustom
    ? '<span class="badge badge-warn custom-config-badge">自定义配置</span>'
    : '';
  app.innerHTML = `
    <header class="topbar">
      <h1>PinConflict</h1>
      ${customBadge}
      <span class="topbar-meta">${escapeHtml(caps.board)} · LDO ${caps.ldoSafeMa} mA · Wi-Fi TX ${caps.wifiTxPeakMa} mA · GPIO 耐压 ${caps.logicMaxV} V</span>
      <button class="btn topbar-code-btn" type="button" data-action="open-code-drawer">代码体检舱</button>
    </header>
    <div id="workbench-host"></div>
    <div class="layout">
      ${renderLeft()}
      ${renderMiddle()}
      ${renderRight()}
    </div>`;
  const workbenchHost = document.getElementById('workbench-host');
  if (workbenchHost) {
    mountWorkbench(workbenchHost, benchHost, benchState);
  }
}

function selectPreset(presetId: string): void {
  const preset = payload.presets.find((item) => item.presetId === presetId);
  if (!preset) return;
  resetBenchPower();
  state.activeConfig = preset;
  state.caps = builtInCaps;
  recompute();
  state.sourceLabel = `预设 · ${preset.name}`;
  state.activePresetId = preset.presetId;
  state.isCustom = false;
  state.bomNotes = [];
  state.bomFallback = null;
  state.importErrors = [];
  render();
}

async function compileBom(): Promise<void> {
  const compiled = await compileHardwareBom(state.bomText, {
    presetId: 'compiled_bom',
    name: '自然语言硬件清单',
  });
  resetBenchPower();
  state.activeConfig = compiled.config;
  state.caps = builtInCaps;
  recompute();
  state.sourceLabel = '自然语言硬件清单（零 Key 本地编译）';
  state.activePresetId = null;
  state.isCustom = false;
  state.bomNotes = compiled.notes;
  state.bomFallback = compiled.fallbackUsed;
  state.importErrors = [];
  render();
}

function importCustomBom(rawText: string): void {
  const parsed = parseCustomBom(rawText, builtInCaps);
  if (!parsed.ok) {
    // 校验失败：只展示错误，不改变当前配置、结果与数据源
    state.importErrors = parsed.errors;
    render();
    return;
  }
  resetBenchPower();
  state.activeConfig = parsed.config;
  state.caps = parsed.capabilities;
  recompute();
  state.sourceLabel = `自定义配置 · ${parsed.config.name}`;
  state.activePresetId = null;
  state.isCustom = true;
  state.bomNotes = [];
  state.bomFallback = null;
  state.importErrors = [];
  render();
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

async function copyHeader(button: HTMLButtonElement): Promise<void> {
  const text = state.result.pinsHeader;
  if (!text) return;
  let ok = false;
  try {
    await navigator.clipboard.writeText(text);
    ok = true;
  } catch {
    ok = fallbackCopy(text);
  }
  button.textContent = ok ? '已复制' : '复制失败';
  window.setTimeout(() => {
    button.textContent = '复制';
  }, 1500);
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

app.addEventListener('input', (event) => {
  const target = event.target as HTMLElement;
  if (target.id === 'bom-input') {
    state.bomText = (target as HTMLTextAreaElement).value;
  } else if (target.id === 'custom-json-input') {
    state.customJsonText = (target as HTMLTextAreaElement).value;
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
  }
});

const codeDrawer = createCodeDrawer({
  getCaps: () => state.caps,
  applyCodeConfig: (config, label) => {
    resetBenchPower();
    state.activeConfig = config;
    state.caps = builtInCaps;
    recompute();
    state.sourceLabel = label;
    state.activePresetId = null;
    state.isCustom = false;
    state.bomNotes = [];
    state.bomFallback = null;
    state.importErrors = [];
    render();
  },
});

const benchHost: BenchHost = {
  getConfig: () => effectiveConfig(),
  getCaps: () => state.caps,
  getResult: () => state.result,
  refresh: () => render(),
  setWifiEnabled: (on) => {
    state.activeConfig = { ...state.activeConfig, wifiEnabled: on };
    recompute();
    render();
  },
  assignSignalPin: (signalId, pin) => {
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
      render();
      return;
    }
    state.activeConfig = state.result.reroutedConfig;
    recompute();
    render();
  },
  openCodeDrawer: () => {
    codeDrawer.open();
  },
};

app.addEventListener('click', (event) => {
  const target = (event.target as HTMLElement).closest<HTMLElement>('[data-action]');
  if (!target) return;
  const action = target.dataset.action;
  if (action === 'preset') {
    selectPreset(target.dataset.presetId ?? '');
  } else if (action === 'compile') {
    void compileBom();
  } else if (action === 'import-custom') {
    importCustomBom(state.customJsonText);
  } else if (action === 'copy') {
    void copyHeader(target as HTMLButtonElement);
  } else if (action === 'download') {
    downloadHeader();
  } else if (action === 'open-code-drawer') {
    codeDrawer.open();
  }
});

render();
