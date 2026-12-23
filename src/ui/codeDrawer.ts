import type { BoardCapabilities, HardwareProjectConfig } from '../types/pinConflict';
import {
  CODE_SAMPLES,
  analyzeGeneratedCode,
  buildCodePatch,
  type CodePatchResult,
  type CodeScanResult,
} from './codeAnalyzer';

export interface CodeDrawerHost {
  getCaps(): BoardCapabilities;
  applyCodeConfig(config: HardwareProjectConfig, label: string): void;
}

function escapeHtml(value: string | number): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

const MODE_LABELS: Record<string, string> = {
  PWM: 'PWM',
  OUTPUT: '数字输出',
  INPUT: '数字输入',
  ADC: 'ADC 模拟',
  I2C_SDA: 'I2C SDA',
  I2C_SCL: 'I2C SCL',
};

let root: HTMLDivElement | null = null;
let hostRef: CodeDrawerHost | null = null;
let lastScan: CodeScanResult | null = null;
let lastPatch: CodePatchResult | null = null;
let lastCode = '';
let isOpen = false;

function renderResult(): void {
  if (!root) return;
  const resultEl = root.querySelector<HTMLElement>('#code-bench-result');
  if (!resultEl) return;
  if (!lastScan) {
    resultEl.innerHTML =
      '<div class="code-empty">粘贴任意 AI 生成的 Arduino C++ 或 MicroPython 代码，点击「扫描并映射到实验台」开始本地体检。</div>';
    return;
  }
  const scan = lastScan;
  const patch = lastPatch;

  const notes = scan.notes.map((note) => `<span class="code-note-pill">${escapeHtml(note)}</span>`).join('');

  const diagItems =
    scan.diagnostics.length > 0
      ? scan.diagnostics
          .map((diag) => {
            const gpio = diag.pin !== null ? `GPIO ${diag.pin}` : '未定位引脚';
            return `
              <li class="code-diag sev-${diag.severity}" data-diag-line="${diag.line}">
                <div class="code-diag-head">
                  <span class="code-line-pill">代码第 ${diag.line} 行</span>
                  <span class="code-arrow">→</span>
                  <span class="code-gpio-pill">板子 ${escapeHtml(gpio)}</span>
                  ${diag.conflictType ? `<span class="badge badge-danger">${escapeHtml(diag.conflictType)}</span>` : '<span class="badge badge-warn">解析提示</span>'}
                </div>
                ${diag.snippet ? `<code class="code-snippet">${escapeHtml(diag.snippet)}</code>` : ''}
                <p class="code-diag-message">${escapeHtml(diag.message)}</p>
              </li>`;
          })
          .join('')
      : '<li class="code-diag sev-ok"><div class="code-diag-head"><span class="badge badge-ok">未检出冲突</span></div><p class="code-diag-message">代码映射到内核后未发现引脚冲突，已自动摆到实验台。</p></li>';

  const signalRows = scan.signals
    .map((signal) => {
      const newPin = scan.reroute.unsat
        ? null
        : scan.reroute.reroutedConfig.signals.find((item) => item.signalId === signal.signalId)
            ?.assignedPin ?? null;
      const changed = newPin !== null && newPin !== signal.assignedPin;
      return `
        <tr class="${changed ? 'code-row-changed' : ''}">
          <td class="mono">第 ${signal.line} 行${signal.defineLine !== null && signal.defineLine !== signal.line ? `（定义第 ${signal.defineLine} 行）` : ''}</td>
          <td class="mono">${escapeHtml(signal.origin)}</td>
          <td class="mono">${escapeHtml(signal.signalId)}</td>
          <td>${escapeHtml(signal.peripheral)}</td>
          <td class="mono">${escapeHtml(MODE_LABELS[signal.mode] ?? signal.mode)}</td>
          <td class="mono">GPIO ${signal.assignedPin}</td>
          <td class="mono">${newPin === null ? '—' : changed ? `<span class="pin-change">GPIO ${newPin}</span>` : `GPIO ${newPin}`}</td>
        </tr>`;
    })
    .join('');

  const extractBlock =
    scan.signals.length > 0
      ? `<div class="code-table-wrap"><table class="code-table">
          <thead><tr><th>代码行</th><th>语句</th><th>信号</th><th>外设</th><th>模式</th><th>原引脚</th><th>内核重路由</th></tr></thead>
          <tbody>${signalRows}</tbody>
        </table></div>`
      : '<div class="code-empty">未提取到任何 GPIO 语句。</div>';

  const patchBlock = patch
    ? `<div class="code-patch-head">
         <span>代码 Patch 预览（<span class="diff-del-legend">红 - 原危险引脚</span> / <span class="diff-add-legend">绿 + 重路由安全引脚</span>）</span>
         <span class="code-patch-meta">${patch.changedLines > 0 ? `改写 ${patch.changedLines} 行` : '无需改写业务代码'} · 含 pins 映射</span>
       </div>
       <pre class="code-patch" data-patch-preview>${patch.lines
         .map((line) => `<span class="diff-line diff-${line.type}">${escapeHtml(line.content)}</span>`)
         .join('')}</pre>`
    : '';

  resultEl.innerHTML = `
    <div class="code-summary">
      <div class="code-notes">${notes}</div>
      <div class="code-stats">
        <span class="code-stat"><strong>${scan.signals.length}</strong> 条信号映射</span>
        <span class="code-stat"><strong>${scan.conflicts.length}</strong> 项内核冲突</span>
        <span class="code-stat"><strong>${scan.diagnostics.filter((d) => d.conflictType !== null).length}</strong> 条行号定位</span>
        <span class="code-stat"><strong>${scan.reroute.unsat ? '无解' : scan.reroute.postConflicts.length}</strong> 条重路由残余</span>
      </div>
    </div>
    <div class="code-section-title">逐行定位：代码第几行 → 板子哪个引脚</div>
    <ul class="code-diag-list">${diagItems}</ul>
    <div class="code-section-title">提取语句与引脚映射</div>
    ${extractBlock}
    ${patchBlock}`;
}

function handleScan(): void {
  if (!root || !hostRef) return;
  const textarea = root.querySelector<HTMLTextAreaElement>('#code-bench-input');
  if (!textarea) return;
  lastCode = textarea.value;
  lastScan = analyzeGeneratedCode(lastCode, hostRef.getCaps());
  lastPatch = buildCodePatch(lastCode, lastScan);
  renderResult();
  if (lastScan.signals.length > 0) {
    hostRef.applyCodeConfig(lastScan.config, '代码体检舱 · AI 生成代码');
  }
  const exportBtn = root.querySelector<HTMLButtonElement>('[data-code-action="export"]');
  if (exportBtn) exportBtn.disabled = !lastPatch || lastPatch.empty;
}

function handleExport(): void {
  if (!lastPatch) return;
  const blob = new Blob([lastPatch.text], { type: 'text/x-diff;charset=utf-8' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = 'pin-conflict-fix.patch';
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

function loadSample(id: string): void {
  if (!root) return;
  const sample = CODE_SAMPLES.find((item) => item.id === id);
  if (!sample) return;
  const textarea = root.querySelector<HTMLTextAreaElement>('#code-bench-input');
  if (!textarea) return;
  textarea.value = sample.code;
  handleScan();
}

function ensureMounted(): void {
  if (root) return;
  root = document.createElement('div');
  root.id = 'code-drawer-root';
  root.innerHTML = `
    <div class="code-drawer-backdrop" data-code-action="close"></div>
    <aside class="code-drawer" role="dialog" aria-label="零 Key 代码体检舱">
      <header class="code-drawer-head">
        <div>
          <div class="code-drawer-title">零 Key 代码体检舱</div>
          <div class="code-drawer-sub">纯本地正则 / 词法扫描 · 不联网 · 不调用任何 LLM · 直接把 AI 代码映射成内核输入</div>
        </div>
        <button class="btn code-drawer-close" type="button" data-code-action="close" aria-label="关闭代码体检舱">关闭</button>
      </header>
      <div class="code-drawer-body">
        <textarea id="code-bench-input" class="code-input" spellcheck="false"
          placeholder="在这里粘贴 AI 生成的 Arduino C++ 或 MicroPython 代码，例如 #define SERVO_PIN 34 / analogRead(27) / ledcSetup(0, 2000, 8) / Wire.begin(21, 22) / WiFi.begin(...)"></textarea>
        <div class="code-actions">
          <button class="btn btn-primary" type="button" data-code-action="scan">扫描并映射到实验台</button>
          <button class="btn" type="button" data-code-action="sample-arduino">加载 Arduino 示例</button>
          <button class="btn" type="button" data-code-action="sample-micropython">加载 MicroPython 示例</button>
          <button class="btn" type="button" data-code-action="export" disabled>导出代码 Patch</button>
        </div>
        <div id="code-bench-result" class="code-result">
          <div class="code-empty">粘贴任意 AI 生成的 Arduino C++ 或 MicroPython 代码，点击「扫描并映射到实验台」开始本地体检。</div>
        </div>
      </div>
    </aside>`;

  root.addEventListener('click', (event) => {
    const target = (event.target as Element | null)?.closest<HTMLElement>('[data-code-action]');
    if (!target) return;
    const action = target.dataset.codeAction;
    if (action === 'close') {
      closeDrawer();
    } else if (action === 'scan') {
      handleScan();
    } else if (action === 'export') {
      handleExport();
    } else if (action === 'sample-arduino') {
      loadSample('arduino');
    } else if (action === 'sample-micropython') {
      loadSample('micropython');
    }
  });
  document.body.appendChild(root);
}

function openDrawer(): void {
  ensureMounted();
  if (!root) return;
  isOpen = true;
  root.classList.add('is-open');
  const textarea = root.querySelector<HTMLTextAreaElement>('#code-bench-input');
  if (textarea && textarea.value.length === 0) {
    const sample = CODE_SAMPLES[0];
    if (sample) textarea.value = sample.code;
  }
  textarea?.focus();
}

function closeDrawer(): void {
  if (!root) return;
  isOpen = false;
  root.classList.remove('is-open');
}

export function createCodeDrawer(host: CodeDrawerHost): { open(): void; close(): void } {
  hostRef = host;
  ensureMounted();
  return {
    open: openDrawer,
    close: closeDrawer,
  };
}

export function isCodeDrawerOpen(): boolean {
  return isOpen;
}
