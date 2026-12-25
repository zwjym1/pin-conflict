import { computeLdoPeakMa } from '../core/esp32Analyzer';
import type {
  BoardCapabilities,
  HardwareProjectConfig,
  PinRerouteResult,
} from '../types/pinConflict';
import {
  isMuted,
  playArc,
  playPlug,
  playReroute,
  playSwitch,
  setMuted,
} from './audio';

export type PinGrade = 'green' | 'amber' | 'red';
export type PowerPhase = 'off' | 'ok' | 'failed';
export type TerminalKind = 'cmd' | 'ok' | 'err' | 'info';

export interface TerminalLine {
  kind: TerminalKind;
  text: string;
}

export interface RerouteAnimItem {
  signalId: string;
  fromPin: number;
  toPin: number;
  color: string;
  delay: number;
}

export interface BenchState {
  plugged: boolean;
  switchOn: boolean;
  extPower5V: boolean;
  selectedWire: string | null;
  lastPhase: PowerPhase;
  forceArc: boolean;
  terminal: TerminalLine[];
  xray: boolean;
  rerouteAnim: { at: number; items: RerouteAnimItem[]; landed: number } | null;
}

export interface BenchHost {
  getConfig(): HardwareProjectConfig;
  getCaps(): BoardCapabilities;
  getResult(): PinRerouteResult;
  refresh(): void;
  setWifiEnabled(on: boolean): void;
  assignSignalPin(signalId: string, pin: number): void;
  setExtPower(on: boolean): void;
  applyReroute(): void;
  pinClicked(pin: number): void;
}

export function createBenchState(): BenchState {
  return {
    plugged: false,
    switchOn: false,
    extPower5V: false,
    selectedWire: null,
    lastPhase: 'off',
    forceArc: false,
    xray: false,
    rerouteAnim: null,
    terminal: [
      { kind: 'info', text: 'PinConflict ESP32 Terminal · 等待接线与上电...' },
      { kind: 'info', text: '提示：插入 USB-C 并拨下 POWER 开关后执行上电自检（POST）' },
    ],
  };
}

export const PIN_COLORS = [
  '#ff6b6b',
  '#f5a524',
  '#34d399',
  '#4da3ff',
  '#b388ff',
  '#ff7ab8',
  '#2dd4bf',
  '#ff9f5a',
];

const LEFT_HEADER: Array<{ label: string; gpio: number | null }> = [
  { label: '3V3', gpio: null },
  { label: 'EN', gpio: null },
  { label: '36', gpio: 36 },
  { label: '39', gpio: 39 },
  { label: '34', gpio: 34 },
  { label: '35', gpio: 35 },
  { label: '32', gpio: 32 },
  { label: '33', gpio: 33 },
  { label: '25', gpio: 25 },
  { label: '26', gpio: 26 },
  { label: '27', gpio: 27 },
  { label: '14', gpio: 14 },
  { label: '12', gpio: 12 },
  { label: '13', gpio: 13 },
  { label: 'GND', gpio: null },
  { label: '5V', gpio: null },
];

const RIGHT_HEADER: Array<{ label: string; gpio: number | null }> = [
  { label: 'GND', gpio: null },
  { label: '23', gpio: 23 },
  { label: '22', gpio: 22 },
  { label: '1', gpio: 1 },
  { label: '3', gpio: 3 },
  { label: '21', gpio: 21 },
  { label: '19', gpio: 19 },
  { label: '18', gpio: 18 },
  { label: '5', gpio: 5 },
  { label: '17', gpio: 17 },
  { label: '16', gpio: 16 },
  { label: '4', gpio: 4 },
  { label: '0', gpio: 0 },
  { label: '2', gpio: 2 },
  { label: '15', gpio: 15 },
  { label: '3V3', gpio: null },
];

const FLASH_PINS = [6, 7, 8, 9, 10, 11];
const FLASH_PAD_X = [466, 495, 524, 553, 582, 611];
const FLASH_PAD_Y = 246;
const PIN_Y_START = 68;
const PIN_PITCH = 23;
const LEFT_PIN_X = 398;
const RIGHT_PIN_X = 682;

export interface PinCoord {
  x: number;
  y: number;
  side: 'left' | 'right';
}

const PIN_COORDS = buildPinCoordMap();

function buildPinCoordMap(): Map<number, PinCoord> {
  const map = new Map<number, PinCoord>();
  LEFT_HEADER.forEach((pin, index) => {
    if (pin.gpio !== null) {
      map.set(pin.gpio, { x: LEFT_PIN_X, y: PIN_Y_START + index * PIN_PITCH, side: 'left' });
    }
  });
  RIGHT_HEADER.forEach((pin, index) => {
    if (pin.gpio !== null) {
      map.set(pin.gpio, { x: RIGHT_PIN_X, y: PIN_Y_START + index * PIN_PITCH, side: 'right' });
    }
  });
  FLASH_PINS.forEach((pin, index) => {
    map.set(pin, { x: FLASH_PAD_X[index], y: FLASH_PAD_Y, side: 'right' });
  });
  return map;
}

export function pinCoordOf(pin: number): PinCoord | undefined {
  return PIN_COORDS.get(pin);
}

export function gradePin(pin: number, caps: BoardCapabilities): PinGrade {
  if (caps.flashForbiddenPins.includes(pin)) return 'red';
  const strapping = new Set(Object.keys(caps.strappingPins).map((key) => Number(key)));
  if (strapping.has(pin) || caps.inputOnlyPins.includes(pin)) return 'amber';
  if (caps.safeOutputPins.includes(pin)) return 'green';
  return 'amber';
}

function escapeHtml(value: string | number): string {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function logLine(state: BenchState, kind: TerminalKind, text: string): void {
  state.terminal.push({ kind, text });
  if (state.terminal.length > 80) {
    state.terminal.splice(0, state.terminal.length - 80);
  }
}

export function appendTerminal(state: BenchState, kind: TerminalKind, text: string): void {
  logLine(state, kind, text);
}

function computePhase(state: BenchState, result: PinRerouteResult): PowerPhase {
  if (!state.plugged || !state.switchOn) return 'off';
  return result.preConflicts.length > 0 ? 'failed' : 'ok';
}

function sensorBase(signalId: string): number {
  let hash = 0;
  for (let i = 0; i < signalId.length; i++) {
    hash = (hash * 31 + signalId.charCodeAt(i)) % 997;
  }
  return 38 + (hash % 32);
}

function pinTagSvg(
  x: number,
  y: number,
  text: string,
  className: string,
  anchor: 'start' | 'middle' | 'end',
): string {
  return `<text x="${x}" y="${y}" class="${className}" text-anchor="${anchor}">${escapeHtml(text)}</text>`;
}

function renderPinGroup(
  gpio: number,
  x: number,
  y: number,
  side: 'left' | 'right',
  caps: BoardCapabilities,
  wifiOn: boolean,
  adcConflictPins: Set<number>,
  conflictPins: Set<number>,
): string {
  const grade = gradePin(gpio, caps);
  const isAdc2 = caps.adc2Pins.includes(gpio);
  const classes = ['pin', `grade-${grade}`];
  if (wifiOn && isAdc2) classes.push('adc2-blocked');
  if (adcConflictPins.has(gpio)) classes.push('adc2-conflict');
  if (conflictPins.has(gpio)) classes.push('conflict-pin');
  if (FLASH_PINS.includes(gpio)) classes.push('pin-flash');
  const labelX = side === 'left' ? x + 14 : x - 14;
  const anchor = side === 'left' ? 'start' : 'end';
  return `
    <g class="${classes.join(' ')}" data-pin="${gpio}" data-grade="${grade}" data-conflict="${
      conflictPins.has(gpio) ? '1' : '0'
    }" aria-label="GPIO ${gpio}">
      <circle cx="${x}" cy="${y}" r="14" class="pin-hit"/>
      <circle cx="${x}" cy="${y}" r="11" class="pin-magnet"/>
      <circle cx="${x}" cy="${y}" r="6.5" class="pin-hole"/>
      <circle cx="${x}" cy="${y}" r="2.8" class="pin-core"/>
      ${pinTagSvg(labelX, y + 3, String(gpio), 'pin-label', anchor)}
      ${wifiOn && isAdc2 ? pinTagSvg(side === 'left' ? x + 14 : x - 14, y + 13, 'ADC2', 'pin-adc2-tag', anchor) : ''}
    </g>`;
}

function renderXrayLayer(
  caps: BoardCapabilities,
  wifiOn: boolean,
  ldoCurrent: number,
): string {
  const strapping = new Set(Object.keys(caps.strappingPins).map((key) => Number(key)));
  const tags = new Map<number, string[]>();
  const push = (pin: number, tag: string) => {
    const list = tags.get(pin) ?? [];
    if (!list.includes(tag)) list.push(tag);
    tags.set(pin, list);
  };
  for (const pin of caps.safeOutputPins) push(pin, 'OUT');
  for (const pin of caps.inputOnlyPins) push(pin, 'IN');
  for (const pin of strapping) push(pin, 'STRAP');
  for (const pin of caps.adc1Pins) push(pin, 'ADC1');
  for (const pin of caps.adc2Pins) push(pin, 'ADC2');
  for (const pin of caps.flashForbiddenPins) push(pin, 'FLASH');

  const traces: string[] = [];
  const labels: string[] = [];
  for (const [gpio, coord] of PIN_COORDS.entries()) {
    const ctrlX = coord.side === 'left' ? coord.x - 110 : coord.x + 110;
    const d = `M 540 170 C ${ctrlX} 170, ${ctrlX} ${coord.y}, ${coord.x} ${coord.y}`;
    traces.push(`<path d="${d}" class="xray-trace"/>`);
    const list = tags.get(gpio) ?? [];
    if (list.length > 0 && !FLASH_PINS.includes(gpio)) {
      const tx = coord.side === 'left' ? coord.x - 26 : coord.x + 26;
      const anchor = coord.side === 'left' ? 'end' : 'start';
      labels.push(
        `<text x="${tx}" y="${coord.y + 2.5}" class="xray-tag" text-anchor="${anchor}">${list.join('·')}</text>`,
      );
    }
  }
  for (let i = 0; i < FLASH_PINS.length; i++) {
    labels.push(
      `<text x="${FLASH_PAD_X[i]}" y="${FLASH_PAD_Y - 12}" class="xray-tag xray-tag-flash" text-anchor="middle">FLASH</text>`,
    );
  }

  // ① GPIO 6–11 内部 SPI Flash 斜纹警戒带 + 暗红走线
  const flashTraces = FLASH_PINS.map((_, index) => {
    const padX = FLASH_PAD_X[index];
    const shieldX = 500 + index * 16;
    return `<path d="M ${padX} ${FLASH_PAD_Y} C ${padX} 228, ${shieldX} 216, ${shieldX} 202" class="xray-flash-trace"/>`;
  }).join('');
  const flashLayer = `
    <g class="xray-flash-layer">
      <rect x="432" y="208" width="216" height="76" rx="8" fill="url(#xrayHatch)" class="xray-flash-band"/>
      <rect x="432" y="208" width="216" height="76" rx="8" class="xray-flash-frame"/>
      ${flashTraces}
      <text x="540" y="224" class="xray-flash-title" text-anchor="middle">INTERNAL SPI FLASH · GPIO 6–11</text>
    </g>`;

  // ② 屏蔽罩射频区 → 全部 ADC2 引脚的共享虚线总线
  const rfHub = { x: 540, y: 198 };
  const rfBranches = caps.adc2Pins
    .map((pin) => {
      const coord = PIN_COORDS.get(pin);
      if (!coord) return '';
      const ctrlX = coord.side === 'left' ? coord.x - 120 : coord.x + 120;
      const d = `M ${rfHub.x} ${rfHub.y} C ${ctrlX} ${rfHub.y}, ${ctrlX} ${coord.y}, ${coord.x} ${coord.y}`;
      return `<path d="${d}" class="xray-rf-branch"/><circle cx="${coord.x}" cy="${coord.y}" r="4.2" class="xray-rf-node"/>`;
    })
    .join('');
  const rfBusLayer = `
    <g class="xray-rf-bus${wifiOn ? ' is-hot' : ''}">
      <path d="M 540 156 L ${rfHub.x} ${rfHub.y}" class="xray-rf-trunk"/>
      ${rfBranches}
      <circle cx="${rfHub.x}" cy="${rfHub.y}" r="4.6" class="xray-rf-hub"/>
      <text x="552" y="188" class="xray-rf-label">RF → ADC2 BUS${wifiOn ? ' · 抢占中' : ''}</text>
    </g>`;

  // ③ AMS1117 动态热成像光斑（安全 / 预警 / 过载）
  const ldoSafe = Math.max(1, caps.ldoSafeMa);
  const ratio = ldoCurrent / ldoSafe;
  const thermalTier = ratio > 1 ? 'overload' : ratio > 0.8 ? 'warn' : 'safe';
  const thermalLabel = thermalTier === 'overload' ? '过载' : thermalTier === 'warn' ? '预警' : '安全';
  const thermalLayer = `
    <g class="xray-thermal tier-${thermalTier}" data-thermal-tier="${thermalTier}">
      <circle cx="492" cy="316" r="38" class="thermal-halo"/>
      <circle cx="492" cy="316" r="24" class="thermal-ring"/>
      <circle cx="492" cy="316" r="14" class="thermal-core"/>
      <rect x="424" y="352" width="136" height="18" rx="4" class="xray-thermal-badge"/>
      <text x="492" y="364.5" class="xray-thermal-label" text-anchor="middle">${thermalLabel} ${Math.round(
        ldoCurrent,
      )} mA / ${caps.ldoSafeMa} mA</text>
    </g>`;

  return `<g class="xray-layer" aria-hidden="true">
    ${traces.join('')}${labels.join('')}
    ${flashLayer}
    ${rfBusLayer}
    ${thermalLayer}
  </g>`;
}

function renderBoardSvg(
  config: HardwareProjectConfig,
  caps: BoardCapabilities,
  result: PinRerouteResult,
  state: BenchState,
  phase: PowerPhase,
): string {
  const wifiOn = config.wifiEnabled;
  const conflicts = result.preConflicts;
  const conflictPins = new Set(conflicts.flatMap((item) => item.pins));
  const adcConflictPins = new Set(
    conflicts
      .filter((item) => item.conflictType === 'WIFI_ADC2_CONFLICT')
      .flatMap((item) => item.pins),
  );
  const ldoCurrent = computeLdoPeakMa(config, caps);
  const ldoHot = ldoCurrent > caps.ldoSafeMa;
  const extOn = state.extPower5V;

  const leftFixed = LEFT_HEADER.map((pin, index) => {
    if (pin.gpio !== null) return '';
    const y = PIN_Y_START + index * PIN_PITCH;
    return `<g class="pin pin-fixed"><circle cx="${LEFT_PIN_X}" cy="${y}" r="6.5" class="pin-hole"/><circle cx="${LEFT_PIN_X}" cy="${y}" r="2.8" class="pin-core"/>${pinTagSvg(
      LEFT_PIN_X + 14,
      y + 3,
      pin.label,
      'pin-label pin-label-fixed',
      'start',
    )}</g>`;
  }).join('');

  const rightFixed = RIGHT_HEADER.map((pin, index) => {
    if (pin.gpio !== null) return '';
    const y = PIN_Y_START + index * PIN_PITCH;
    return `<g class="pin pin-fixed"><circle cx="${RIGHT_PIN_X}" cy="${y}" r="6.5" class="pin-hole"/><circle cx="${RIGHT_PIN_X}" cy="${y}" r="2.8" class="pin-core"/>${pinTagSvg(
      RIGHT_PIN_X - 14,
      y + 3,
      pin.label,
      'pin-label pin-label-fixed',
      'end',
    )}</g>`;
  }).join('');

  const leftGpio = LEFT_HEADER.map((pin, index) =>
    pin.gpio === null
      ? ''
      : renderPinGroup(
          pin.gpio,
          LEFT_PIN_X,
          PIN_Y_START + index * PIN_PITCH,
          'left',
          caps,
          wifiOn,
          adcConflictPins,
          conflictPins,
        ),
  ).join('');

  const rightGpio = RIGHT_HEADER.map((pin, index) =>
    pin.gpio === null
      ? ''
      : renderPinGroup(
          pin.gpio,
          RIGHT_PIN_X,
          PIN_Y_START + index * PIN_PITCH,
          'right',
          caps,
          wifiOn,
          adcConflictPins,
          conflictPins,
        ),
  ).join('');

  const flashPads = FLASH_PINS.map((pin, index) =>
    renderPinGroup(
      pin,
      FLASH_PAD_X[index],
      FLASH_PAD_Y,
      'right',
      caps,
      wifiOn,
      adcConflictPins,
      conflictPins,
    ),
  ).join('');

  const batch = state.rerouteAnim;
  // 切换面板或静音会重建 SVG，用文档动画时钟续播当前批次。
  const elapsed = batch ? Number(document.timeline.currentTime) - batch.at : 0;
  const animItems = batch?.items.map(item => ({ ...item, delay: item.delay - elapsed })) ?? [];

  // 杜邦线：根据信号分配引脚画对应颜色硅胶线缆，汇聚到左右两侧插头
  const sideSignals: Record<
    'left' | 'right',
    Array<{ signalId: string; peripheral: string; pin: number; color: string }>
  > = {
    left: [],
    right: [],
  };
  config.signals.forEach((signal, index) => {
    const coord = PIN_COORDS.get(signal.assignedPin);
    if (!coord) return;
    sideSignals[coord.side].push({
      signalId: signal.signalId,
      peripheral: signal.peripheral,
      pin: signal.assignedPin,
      color: PIN_COLORS[index % PIN_COLORS.length],
    });
  });

  const wireSvgParts: string[] = [];
  for (const side of ['left', 'right'] as const) {
    const list = sideSignals[side];
    const spacing = list.length > 1 ? Math.min(46, 250 / (list.length - 1)) : 0;
    const startY = list.length > 1 ? 150 - ((list.length - 1) * spacing) / 2 : 150;
    list.forEach((item, index) => {
      const coord = PIN_COORDS.get(item.pin);
      if (!coord) return;
      const plugX = side === 'left' ? 312 : 764;
      const plugY = startY + index * spacing + 40;
      const ctrlOffset = side === 'left' ? -82 : 82;
      const wirePath = (x: number, y: number) =>
        `M ${x} ${y} C ${x + ctrlOffset} ${y}, ${plugX - ctrlOffset} ${plugY}, ${plugX} ${plugY}`;
      const d = wirePath(coord.x, coord.y);
      const selected = state.selectedWire === item.signalId;
      const anim = animItems.find((entry) => entry.signalId === item.signalId);
      let styleAttr = '';
      if (anim) {
        const from = PIN_COORDS.get(anim.fromPin) ?? coord;
        const liftY = Math.min(from.y, coord.y) - 78;
        const midX = (from.x + coord.x) / 2;
        const midY = (from.y + 2 * liftY + coord.y) / 4;
        styleAttr = ` style="--wire-delay:${anim.delay}ms;
          --start-path:path('${wirePath(from.x, from.y)}'); --mid-path:path('${wirePath(midX, midY)}');
          --start-offset:translate(${from.x - coord.x}px,${from.y - coord.y}px);
          --mid-offset:translate(${midX - coord.x}px,${midY - coord.y}px)"`;
      }
      wireSvgParts.push(`
        <g class="wire-group${selected ? ' is-selected' : ''}${anim ? ' is-rerouting' : ''}" data-wire-signal="${escapeHtml(
          item.signalId,
        )}"${styleAttr}>
          <path d="${d}" class="wire-shadow"/>
          <path d="${d}" class="wire-line" stroke="${item.color}"/>
          <path d="${d}" class="wire-glint" stroke="${item.color}"/>
          <circle cx="${coord.x}" cy="${coord.y}" r="4.6" class="wire-pin-cap" fill="${item.color}"/>
          <rect x="${plugX - 9}" y="${plugY - 6}" width="18" height="12" rx="3" class="wire-plug" fill="${item.color}"/>
          ${pinTagSvg(plugX, plugY - 11, item.signalId, 'wire-label', 'middle')}
          <title>${escapeHtml(item.signalId)} · ${escapeHtml(item.peripheral)} · GPIO ${item.pin}</title>
        </g>`);
    });
  }
  const wiresSvg = wireSvgParts.join('');

  const animSvg = animItems
    .map((item) => {
      const to = PIN_COORDS.get(item.toPin);
      if (!to) return '';
      const from = PIN_COORDS.get(item.fromPin) ?? to;
      const arcY = Math.min(from.y, to.y) - 78;
      const midX = (from.x + to.x) / 2;
      const d = `M ${from.x} ${from.y} Q ${midX} ${arcY} ${to.x} ${to.y}`;
      return `
        <g class="reroute-anim" style="--wire-delay:${item.delay}ms">
          <circle cx="${from.x}" cy="${from.y}" r="12" class="unplug-ring" stroke="${item.color}"/>
          <path d="${d}" class="reroute-arc" stroke="${item.color}"/>
          <circle cx="${to.x}" cy="${to.y}" r="16" class="land-pulse"/>
        </g>`;
    })
    .join('');

  const arcSvg = [...conflictPins]
    .map((pin) => {
      const coord = PIN_COORDS.get(pin);
      if (!coord) return '';
      return `
        <g class="pin-arc" transform="translate(${coord.x}, ${coord.y})">
          <circle r="17" class="arc-ring"/>
          <circle r="14" class="arc-glow"/>
          <path d="M0 -3 L-6 -15 L0 -14 L-4 -27 L6 -16 L1 -17 L7 -3" class="arc-bolt"/>
          <path d="M2 2 L11 12 L5 12 L13 24 L2 16 L7 15 L0 4" class="arc-bolt arc-bolt-b"/>
        </g>`;
    })
    .join('');

  const smokeSvg =
    phase === 'failed'
      ? `<g class="smoke-layer">
          ${[0, 1, 2, 3, 4]
            .map(
              (i) =>
                `<circle cx="${468 + i * 28}" cy="112" r="${12 + (i % 3) * 4}" class="smoke-puff" style="animation-delay:${
                  i * 0.24
                }s"/>`,
            )
            .join('')}
        </g>`
      : '';

  const rfSvg = wifiOn
    ? `<g class="rf-ripples">
        <circle cx="540" cy="56" r="24" class="rf-ring"/>
        <circle cx="540" cy="56" r="24" class="rf-ring rf-ring-2"/>
        <circle cx="540" cy="56" r="24" class="rf-ring rf-ring-3"/>
      </g>`
    : '';

  const ledClass = phase === 'ok' ? 'led-ok' : phase === 'failed' ? 'led-fail' : 'led-off';
  const regClass = ldoHot && !extOn ? 'reg-heat is-hot' : extOn ? 'reg-heat is-cool' : 'reg-heat';

  const ticks: string[] = [];
  for (let i = 0; i <= 54; i++) {
    const x = 30 + i * 19;
    const major = i % 5 === 0;
    ticks.push(`<line x1="${x}" y1="${major ? 522 : 528}" x2="${x}" y2="536" class="${major ? 'ruler-major' : ''}"/>`);
  }
  for (let i = 0; i <= 25; i++) {
    const y = 18 + i * 20;
    const major = i % 5 === 0;
    ticks.push(`<line x1="${major ? 4 : 10}" y1="${y}" x2="16" y2="${y}" class="${major ? 'ruler-major' : ''}"/>`);
  }

  return `
    <svg class="bench-svg" viewBox="0 0 1080 540" role="img" aria-label="ESP32 开发板与桌面控制盒">
      <defs>
        <linearGradient id="pcbGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#2b2f37"/>
          <stop offset="0.55" stop-color="#1e2127"/>
          <stop offset="1" stop-color="#181a1f"/>
        </linearGradient>
        <linearGradient id="pcbEdge" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#4a505b"/>
          <stop offset="1" stop-color="#0c0e12"/>
        </linearGradient>
        <linearGradient id="goldGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#F8D978"/>
          <stop offset="0.5" stop-color="#e2b646"/>
          <stop offset="1" stop-color="#C5911E"/>
        </linearGradient>
        <linearGradient id="metalGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#f1f4f7"/>
          <stop offset="0.28" stop-color="#b9c2cb"/>
          <stop offset="0.5" stop-color="#e6ebf0"/>
          <stop offset="0.74" stop-color="#98a3ae"/>
          <stop offset="1" stop-color="#cfd6dd"/>
        </linearGradient>
        <linearGradient id="deckBody" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#23282d"/>
          <stop offset="1" stop-color="#12161a"/>
        </linearGradient>
        <linearGradient id="deckInner" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#171c20"/>
          <stop offset="1" stop-color="#0e1215"/>
        </linearGradient>
        <radialGradient id="lampGrad" cx="0.5" cy="0.32" r="0.75">
          <stop offset="0" stop-color="#2a4a3f" stop-opacity="0.5"/>
          <stop offset="0.55" stop-color="#16261f" stop-opacity="0.25"/>
          <stop offset="1" stop-color="#060c0a" stop-opacity="0.72"/>
        </radialGradient>
        <radialGradient id="hotGrad">
          <stop offset="0" stop-color="#ffb347" stop-opacity="0.95"/>
          <stop offset="0.5" stop-color="#ff5a1f" stop-opacity="0.65"/>
          <stop offset="1" stop-color="#ff5a1f" stop-opacity="0"/>
        </radialGradient>
        <radialGradient id="xrayBlueGrad" cx="0.5" cy="0.45" r="0.72">
          <stop offset="0" stop-color="#123c78" stop-opacity="0.95"/>
          <stop offset="0.6" stop-color="#0a2348" stop-opacity="0.95"/>
          <stop offset="1" stop-color="#051124" stop-opacity="0.98"/>
        </radialGradient>
        <pattern id="xrayHatch" width="10" height="10" patternUnits="userSpaceOnUse" patternTransform="rotate(45)">
          <rect width="10" height="10" fill="#7f1d1d" fill-opacity="0.34"/>
          <line x1="0" y1="0" x2="0" y2="10" stroke="#ff4d4d" stroke-opacity="0.68" stroke-width="3.2"/>
        </pattern>
        <pattern id="brushPattern" width="6" height="3" patternUnits="userSpaceOnUse">
          <line x1="0" y1="0.5" x2="6" y2="0.5" stroke="#ffffff" stroke-opacity="0.16" stroke-width="0.6"/>
          <line x1="0" y1="2.2" x2="6" y2="2.2" stroke="#000000" stroke-opacity="0.12" stroke-width="0.5"/>
        </pattern>
        <filter id="boardShadow" x="-30%" y="-30%" width="160%" height="170%">
          <feDropShadow dx="0" dy="16" stdDeviation="10" flood-color="#000000" flood-opacity="0.6"/>
          <feDropShadow dx="0" dy="4" stdDeviation="2" flood-color="#000000" flood-opacity="0.5"/>
        </filter>
        <filter id="deckShadow" x="-30%" y="-30%" width="160%" height="170%">
          <feDropShadow dx="0" dy="12" stdDeviation="8" flood-color="#000000" flood-opacity="0.55"/>
        </filter>
        <filter id="shieldShadow" x="-30%" y="-30%" width="160%" height="170%">
          <feDropShadow dx="0" dy="5" stdDeviation="3.5" flood-color="#000000" flood-opacity="0.55"/>
        </filter>
        <filter id="softGlow" x="-80%" y="-80%" width="260%" height="260%">
          <feGaussianBlur stdDeviation="3" result="blur"/>
          <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
        </filter>
      </defs>

      <rect x="0" y="0" width="1080" height="540" fill="url(#lampGrad)"/>
      <g class="mat-rulers">${ticks.join('')}</g>

      <!-- 桌面拟物控制盒 -->
      <g class="control-deck">
        <rect x="26" y="30" width="268" height="436" rx="16" class="deck-body" filter="url(#deckShadow)"/>
        <rect x="34" y="38" width="252" height="420" rx="12" class="deck-inner"/>
        <circle cx="48" cy="52" r="3" class="deck-screw"/><circle cx="272" cy="52" r="3" class="deck-screw"/>
        <circle cx="48" cy="444" r="3" class="deck-screw"/><circle cx="272" cy="444" r="3" class="deck-screw"/>
        <text x="160" y="59" class="deck-title" text-anchor="middle">CONTROL DECK</text>
        <text x="160" y="73" class="deck-sublabel" text-anchor="middle">POWER · RF · FLASH · 5V</text>

        <!-- POWER 船型开关 -->
        <g class="power-rocker ${state.switchOn ? 'is-on' : 'is-off'}" data-bench-action="power-switch" role="button" aria-label="船型电源开关">
          <rect x="48" y="94" width="86" height="132" rx="9" class="rocker-housing"/>
          <rect x="58" y="104" width="66" height="112" rx="5" class="rocker-well"/>
          <polygon points="64,110 118,110 118,156 64,164" class="rocker-half rocker-top"/>
          <polygon points="64,164 118,156 118,206 64,206" class="rocker-half rocker-bottom"/>
          <text x="91" y="140" class="rocker-symbol" text-anchor="middle">I</text>
          <text x="91" y="192" class="rocker-symbol" text-anchor="middle">O</text>
          <circle cx="91" cy="175" r="4" class="rocker-indicator"/>
          <text x="91" y="246" class="deck-label" text-anchor="middle">POWER 电源</text>
          <text x="91" y="260" class="deck-sublabel" text-anchor="middle">${state.switchOn ? 'ON · 已上电' : 'OFF · 断电接线'}</text>
        </g>

        <!-- Wi-Fi RF 拨码开关 -->
        <g class="rf-switch ${wifiOn ? 'is-on' : ''}" data-bench-action="wifi" role="button" aria-label="Wi-Fi RF 开关" aria-pressed="${wifiOn ? 'true' : 'false'}">
          <rect x="148" y="94" width="124" height="64" rx="8" class="deck-module"/>
          <text x="160" y="112" class="deck-label">Wi-Fi RF</text>
          <text x="260" y="112" class="deck-sublabel" text-anchor="end">2.4GHz</text>
          <rect x="160" y="126" width="40" height="18" rx="9" class="toggle-track-svg"/>
          <circle cx="${wifiOn ? 190 : 170}" cy="135" r="7" class="toggle-thumb-svg"/>
          <text x="260" y="142" class="deck-sublabel ${wifiOn ? 'txt-on' : ''}" text-anchor="end">${wifiOn ? 'ON' : 'OFF'}</text>
        </g>

        <!-- 模拟烧录按钮 -->
        <g class="flash-btn" data-bench-action="flash" role="button" aria-label="模拟烧录固件">
          <rect x="148" y="170" width="124" height="56" rx="8" class="deck-module flash-module"/>
          <circle cx="167" cy="198" r="5.5" class="flash-led"/>
          <text x="182" y="194" class="deck-label">FLASH 烧录</text>
          <text x="182" y="208" class="deck-sublabel">esptool 模拟</text>
        </g>

        <!-- 外接 5V 模块 -->
        <g class="ext-module ${extOn ? 'is-on' : ''}" data-bench-action="ext5v" role="button" aria-label="切换外接 5V 供电">
          <rect x="48" y="300" width="224" height="132" rx="10" class="ext-housing"/>
          <text x="160" y="322" class="deck-label" text-anchor="middle">外接独立 5V 模块</text>
          <text x="160" y="337" class="deck-sublabel" text-anchor="middle">${extOn ? 'ON · 独立供电 + 共地 GND' : 'OFF · 板载 USB 5V 供电'}</text>
          <circle cx="92" cy="376" r="11" class="ext-term"/>
          <text x="92" y="400" class="ext-term-label" text-anchor="middle">5V+</text>
          <circle cx="132" cy="376" r="11" class="ext-term"/>
          <text x="132" y="400" class="ext-term-label" text-anchor="middle">GND</text>
          <rect x="176" y="362" width="72" height="30" rx="5" class="ext-switch"/>
          <text x="212" y="382" class="rocker-symbol ext-switch-text" text-anchor="middle">${extOn ? 'I' : 'O'}</text>
          <text x="160" y="420" class="deck-sublabel" text-anchor="middle">点击模块或下方按钮切换供电路由</text>
        </g>
      </g>

      <!-- X-Ray 深蓝红外底色（常态透明，透视态 300ms 淡入） -->
      <rect x="358" y="8" width="364" height="448" rx="20" fill="url(#xrayBlueGrad)" class="xray-ir-bg"/>

      <!-- 开发板：哑光炭黑 PCB -->
      <rect x="370" y="20" width="340" height="424" rx="14" class="pcb-board"/>
      <rect x="373" y="23" width="334" height="418" rx="12" class="pcb-inner"/>
      <rect x="378" y="28" width="324" height="408" rx="10" class="pcb-silk"/>
      <circle cx="386" cy="36" r="3.4" class="pcb-mount"/><circle cx="694" cy="36" r="3.4" class="pcb-mount"/>
      <circle cx="386" cy="428" r="3.4" class="pcb-mount"/><circle cx="694" cy="428" r="3.4" class="pcb-mount"/>

      <!-- 板内沉金走线 -->
      <g class="pcb-traces">
        <path d="M 500 200 C 470 220, 430 190, 398 160"/>
        <path d="M 580 200 C 620 220, 660 190, 682 160"/>
        <path d="M 500 350 C 460 370, 420 330, 398 320"/>
        <path d="M 580 350 C 630 380, 660 350, 682 340"/>
        <path d="M 430 60 H 460 V 100 H 500"/>
        <path d="M 650 60 H 620 V 100 H 580"/>
      </g>

      <!-- PCB 天线 -->
      <g class="pcb-antenna">
        <rect x="432" y="34" width="216" height="52" rx="4" class="antenna-bg"/>
        <path d="M444 42 H636 M444 50 H636 M444 58 H636 M444 66 H636 M444 74 H636" class="antenna-trace"/>
        <path d="M444 42 V74 M462 42 V74 M480 42 V74 M498 42 V74 M516 42 V74 M534 42 V74 M552 42 V74 M570 42 V74 M588 42 V74 M606 42 V74 M624 42 V74" class="antenna-trace"/>
      </g>

      <!-- ESP-WROOM-32 拉丝金属屏蔽罩 -->
      <g class="shield-group" filter="url(#shieldShadow)">
        <rect x="458" y="98" width="164" height="104" rx="8" fill="url(#metalGrad)" class="shield"/>
        <rect x="458" y="98" width="164" height="104" rx="8" fill="url(#brushPattern)" class="shield-brush"/>
        <rect x="462" y="102" width="156" height="4" rx="2" class="shield-highlight"/>
        <circle cx="468" cy="108" r="2.4" class="shield-screw"/><circle cx="612" cy="108" r="2.4" class="shield-screw"/>
        <circle cx="468" cy="192" r="2.4" class="shield-screw"/><circle cx="612" cy="192" r="2.4" class="shield-screw"/>
        <text x="540" y="143" class="shield-title" text-anchor="middle">ESP-WROOM-32</text>
        <text x="540" y="160" class="shield-sub" text-anchor="middle">Wi-Fi + BT · 2.4GHz</text>
        <text x="540" y="176" class="shield-sub" text-anchor="middle">ESP32-D0WD-V3</text>
      </g>

      <!-- 特殊引脚标注 -->
      <g class="special-pins">
        <text x="424" y="88" class="board-note note-amber" text-anchor="middle">EN</text>
        <text x="654" y="88" class="board-note note-amber" text-anchor="middle">BOOT</text>
      </g>

      <!-- Flash SPI 禁区 6-11 -->
      <g class="flash-zone">
        <rect x="448" y="222" width="178" height="48" rx="6" class="flash-zone-bg"/>
        <text x="537" y="216" class="flash-zone-label" text-anchor="middle">FLASH SPI 禁区 · GPIO 6–11</text>
        ${flashPads}
      </g>

      <!-- 板载元件 -->
      <g class="board-parts">
        <rect x="462" y="300" width="60" height="32" rx="4" class="chip-ldo"/>
        <text x="492" y="320" class="chip-label" text-anchor="middle">AMS1117</text>
        <text x="492" y="346" class="chip-sub" text-anchor="middle">3.3V LDO</text>
        <circle cx="492" cy="316" r="22" class="${regClass}"/>

        <rect x="548" y="300" width="60" height="32" rx="4" class="chip-cp"/>
        <text x="578" y="320" class="chip-label" text-anchor="middle">CP2102</text>
        <text x="578" y="346" class="chip-sub" text-anchor="middle">USB-UART</text>

        <rect x="462" y="366" width="34" height="22" rx="3" class="chip-btn"/>
        <text x="479" y="381" class="chip-label" text-anchor="middle">EN</text>
        <rect x="510" y="366" width="40" height="22" rx="3" class="chip-btn"/>
        <text x="530" y="381" class="chip-label" text-anchor="middle">BOOT</text>
        <text x="460" y="404" class="series-text">ESP32-DevKitC</text>

        <circle cx="632" cy="316" r="10" class="led-halo ${ledClass}"/>
        <circle cx="632" cy="316" r="5.5" class="board-led ${ledClass}"/>
        <text x="632" y="336" class="chip-sub" text-anchor="middle">D2</text>
      </g>

      <!-- 排针 -->
      <g class="headers">
        <rect x="${LEFT_PIN_X - 10}" y="${PIN_Y_START - 14}" width="20" height="${15 * PIN_PITCH + 28}" rx="3" class="header-plastic"/>
        <rect x="${RIGHT_PIN_X - 10}" y="${PIN_Y_START - 14}" width="20" height="${15 * PIN_PITCH + 28}" rx="3" class="header-plastic"/>
        ${leftFixed}${rightFixed}${leftGpio}${rightGpio}
      </g>

      ${renderXrayLayer(caps, wifiOn, ldoCurrent)}

      <!-- 板载 RF 与电源 -->
      <g class="rf-layer">${rfSvg}</g>

      <!-- USB-C 插头（可点击插拔） -->
      <g class="usb-group ${state.plugged ? 'is-plugged' : 'is-unplugged'}" data-bench-action="usb-plug"
         transform="${state.plugged ? 'translate(0,0)' : 'translate(108, 46)'}">
        <rect x="478" y="414" width="124" height="78" fill="transparent" class="hit-area"/>
        <rect x="505" y="438" width="70" height="30" rx="7" class="usb-body"/>
        <rect x="516" y="432" width="48" height="8" rx="3" class="usb-metal"/>
        <rect x="520" y="447" width="40" height="5" rx="2" class="usb-slot"/>
        <path d="M575 453 C 660 463, 760 508, 900 508 L 1010 508" class="usb-cable"/>
        <path d="M575 451 C 660 461, 760 505, 900 505 L 1010 505" class="usb-cable-glint"/>
        <text x="540" y="488" class="usb-label" text-anchor="middle">${state.plugged ? 'USB-C 已插入' : 'USB-C 拔出（点击插入）'}</text>
      </g>

      <!-- 杜邦线 -->
      <g class="wires-layer">${wiresSvg}</g>
      <g class="reroute-anim-layer">${animSvg}</g>

      <!-- 电弧 / 烟雾 -->
      <g class="arc-layer">${arcSvg}</g>
      ${smokeSvg}

      ${
        extOn
          ? `<path d="M 132 376 C 220 444, 320 430, 398 390" class="ground-wire"/>
             <text x="268" y="446" class="ground-wire-label" text-anchor="middle">共地 GND</text>`
          : ''
      }
    </svg>`;
}

function renderTerminal(state: BenchState): string {
  return state.terminal
    .map((line) => `<span class="term-line term-${line.kind}">${escapeHtml(line.text)}</span>`)
    .join('\n');
}

function renderSensors(config: HardwareProjectConfig, caps: BoardCapabilities): string {
  const adcSignals = config.signals.filter((signal) => signal.mode === 'ADC');
  if (adcSignals.length === 0) {
    return '<div class="bench-empty">当前配置没有 ADC 传感器。</div>';
  }
  return adcSignals
    .map((signal) => {
      const isAdc2 = caps.adc2Pins.includes(signal.assignedPin);
      const dead = config.wifiEnabled && isAdc2;
      const base = sensorBase(signal.signalId);
      return `
        <div class="sensor-row${dead ? ' is-dead' : ''}" data-sensor="${escapeHtml(signal.signalId)}"
             data-adc2="${isAdc2 ? '1' : '0'}" data-dead="${dead ? '1' : '0'}" data-base="${base}">
          <div class="sensor-top">
            <span class="sensor-name">${escapeHtml(signal.signalId)} · ${escapeHtml(signal.peripheral)}</span>
            <span class="sensor-pin">GPIO ${signal.assignedPin} · ${isAdc2 ? 'ADC2' : 'ADC1'}</span>
            <span class="sensor-value" data-sensor-value>${dead ? '0.00' : base.toFixed(2)}</span>
            <span class="sensor-unit">${dead ? '断流' : '%'}</span>
          </div>
          <div class="sensor-bar"><i data-sensor-bar style="width:${dead ? 0 : base}%"></i></div>
          ${dead ? '<div class="sensor-dead-note">Wi-Fi 射频抢占 ADC2，采样归零断流</div>' : ''}
        </div>`;
    })
    .join('');
}

function renderBenchHtml(
  config: HardwareProjectConfig,
  caps: BoardCapabilities,
  result: PinRerouteResult,
  state: BenchState,
  phase: PowerPhase,
): string {
  const wifiOn = config.wifiEnabled;
  const conflicts = result.preConflicts;
  const ldoCurrent = computeLdoPeakMa(config, caps);
  const ldoHot = ldoCurrent > caps.ldoSafeMa;
  const ldoOver = conflicts.some((item) => item.conflictType === 'LDO_OVERCURRENT');
  const extOn = state.extPower5V;
  const muted = isMuted();
  const phaseLabel =
    phase === 'ok'
      ? '自检通过 · 绿灯平稳'
      : phase === 'failed'
        ? `自检失败 · 检出 ${conflicts.length} 项冲突`
        : '断电 · 接线中';
  const temp = extOn
    ? 38
    : ldoHot
      ? Math.min(108, Math.round(64 + (ldoCurrent - caps.ldoSafeMa) * 0.16))
      : Math.round(41 + (ldoCurrent / Math.max(1, caps.ldoSafeMa)) * 6);

  const wireItems = config.signals
    .map((signal, index) => {
      const color = PIN_COLORS[index % PIN_COLORS.length];
      const selected = state.selectedWire === signal.signalId;
      return `
        <button class="wire-item${selected ? ' is-selected' : ''}" type="button"
          data-wire-id="${escapeHtml(signal.signalId)}"
          style="--wire-color:${color}"
          title="先点外设针脚，再点板子排针（也可直接拖拽）：${escapeHtml(signal.peripheral)} · ${escapeHtml(
            signal.macroName,
          )}">
          <span class="wire-swatch"></span>
          <span class="wire-item-name">${escapeHtml(signal.signalId)}</span>
          <span class="wire-item-pin">GPIO ${signal.assignedPin}</span>
        </button>`;
    })
    .join('');

  const tray =
    config.signals.length > 0
      ? `<div class="wire-list">${wireItems}</div>`
      : '<div class="bench-empty">当前配置无外设信号；到右侧「AI 代码体检」扫描代码或导入硬件清单后再接线。</div>';

  return `
    <section class="workbench${state.selectedWire ? ' grading-on' : ''}${state.xray ? ' xray-on' : ''}"
      data-power-state="${phase}" data-wifi="${wifiOn ? 'on' : 'off'}"
      data-ext-power="${extOn ? 'on' : 'off'}" data-muted="${muted ? 'on' : 'off'}" data-xray="${state.xray ? 'on' : 'off'}">
      <div class="bench-head">
        <div class="bench-title">
          <span class="bench-title-main">ESP32 HARDWARE BENCH</span>
          <span class="bench-title-sub">切割垫工作台 · 2D 矢量拟物 · 内核驱动状态机</span>
        </div>
        <div class="bench-head-right">
          <span class="bench-legend">
            <span class="legend-item"><i class="legend-dot grade-green"></i>安全输出</span>
            <span class="legend-item"><i class="legend-dot grade-amber"></i>受限/启动敏感</span>
            <span class="legend-item"><i class="legend-dot grade-red"></i>绝对禁区</span>
          </span>
          <span class="bench-phase-badge phase-${phase}">${escapeHtml(phaseLabel)}</span>
        </div>
      </div>
      <div class="bench-svg-wrap">${renderBoardSvg(config, caps, result, state, phase)}</div>
      <div class="stage-bottom">
        <div class="wire-tray">
          <div class="wire-tray-head">
            <span>外设杜邦线束</span>
            <span class="wire-tray-hint">两步点击：先点外设针脚 → 再点排针（或直接拖拽）；悬停任意 GPIO 查看人话避坑提示</span>
          </div>
          ${tray}
        </div>
        <div class="stage-console">
          <div class="bench-meter${ldoHot && !extOn ? ' is-hot' : extOn ? ' is-cool' : ''}" data-ldo-meter>
            <div class="meter-head">
              <span>3.3V LDO 供电拓扑</span>
              <span class="meter-tag">${extOn ? '外部独立 5V + 共地' : ldoHot ? '过流告警' : '板载 LDO'}</span>
            </div>
            <div class="meter-row">
              <span>峰值电流</span>
              <strong data-ldo-current>${ldoCurrent.toFixed(0)} / ${caps.ldoSafeMa} mA</strong>
            </div>
            <div class="meter-bar"><i style="width:${Math.min(100, (ldoCurrent / Math.max(1, caps.ldoSafeMa)) * 100).toFixed(1)}%"></i></div>
            <div class="meter-row">
              <span>AMS1117 温度</span>
              <strong data-reg-temp>${temp}°C</strong>
            </div>
            ${
              ldoOver && !extOn
                ? '<div class="meter-alert">LDO 过流（LDO_OVERCURRENT），继续供电将热击穿。</div>'
                : extOn
                  ? '<div class="meter-ok">外部 5V 独立供电 + 共地已完成，热斑降温。</div>'
                  : ''
            }
            <button class="btn bench-btn bench-btn-small" type="button" data-bench-action="ext5v">
              ${extOn ? '恢复板载 3.3V LDO 供电' : '切到外部独立供电 + 共地'}
            </button>
          </div>

          <div class="bench-sensors">
            <div class="meters-label">传感器实时读数（ADC）</div>
            ${renderSensors(config, caps)}
          </div>

          <div class="bench-terminal">
            <div class="terminal-bar">
              <span class="terminal-led"></span>
              <span>ESP32 TERMINAL · COM3 · 115200 8N1</span>
            </div>
            <pre class="terminal-body" data-terminal>${renderTerminal(state)}</pre>
          </div>
        </div>
      </div>
    </section>`;
}

let sensorTimer: number | null = null;
let activeCleanup: (() => void) | null = null;

function clearActiveListeners(): void {
  if (activeCleanup) {
    activeCleanup();
    activeCleanup = null;
  }
}

function startSensorTimer(
  root: HTMLElement,
  config: HardwareProjectConfig,
  caps: BoardCapabilities,
): void {
  if (sensorTimer !== null) {
    window.clearInterval(sensorTimer);
    sensorTimer = null;
  }
  const rows = [...root.querySelectorAll<HTMLElement>('[data-sensor]')];
  if (rows.length === 0) return;
  let tick = 0;
  sensorTimer = window.setInterval(() => {
    tick += 1;
    for (const row of rows) {
      const signalId = row.dataset.sensor ?? '';
      const signal = config.signals.find((item) => item.signalId === signalId);
      if (!signal) continue;
      const dead = config.wifiEnabled && caps.adc2Pins.includes(signal.assignedPin);
      const valueEl = row.querySelector<HTMLElement>('[data-sensor-value]');
      const barEl = row.querySelector<HTMLElement>('[data-sensor-bar]');
      if (dead) {
        if (valueEl) valueEl.textContent = '0.00';
        if (barEl) barEl.style.width = '0%';
        continue;
      }
      const base = Number(row.dataset.base ?? '50');
      const value = Math.max(5, Math.min(95, base + Math.sin(tick * 0.6 + base) * 1.4));
      if (valueEl) valueEl.textContent = value.toFixed(2);
      if (barEl) barEl.style.width = `${value.toFixed(1)}%`;
    }
  }, 520);
}

function runSelfTestLog(host: BenchHost, state: BenchState): void {
  const conflicts = host.getResult().preConflicts;
  logLine(state, 'cmd', '> 上电自检 POST：读取 3.3V LDO / 启动模式 / GPIO 能力矩阵 ...');
  if (conflicts.length === 0) {
    logLine(state, 'ok', 'POST OK · 3.3V LDO 正常 · Strapping 启动电平正常 · 绿灯平稳');
  } else {
    const types = [...new Set(conflicts.map((item) => item.conflictType))].join(', ');
    logLine(state, 'err', `POST FAIL · 内核检出 ${conflicts.length} 项引脚冲突：${types}`);
    logLine(
      state,
      'err',
      `受影响引脚：${[...new Set(conflicts.flatMap((item) => item.pins.map((pin) => `GPIO ${pin}`)))].join(
        ', ',
      )} · 电弧 / 冒烟`,
    );
  }
}

function handleFlash(host: BenchHost, state: BenchState): void {
  const result = host.getResult();
  logLine(state, 'cmd', '> esptool.py --chip esp32 --port COM3 write_flash 0x10000 firmware.bin');
  if (!state.plugged || !state.switchOn) {
    logLine(state, 'err', 'esptool: 未检测到串口供电，请先插入 USB-C 并拨下 POWER 开关');
    host.refresh();
    return;
  }
  const strapping = result.preConflicts.find((item) => item.conflictType === 'STRAPPING_PIN');
  if (strapping) {
    logLine(state, 'info', 'Connecting........_____....._____....._____');
    logLine(state, 'err', 'A fatal error occurred: Failed to connect to ESP32: Wrong boot mode detected');
    logLine(
      state,
      'err',
      `GPIO ${strapping.pins.join('/')} 被外设拉死（${strapping.signalIds.join(', ')}），Strapping 启动模式异常，无法进入下载模式`,
    );
  } else {
    logLine(state, 'info', 'Connecting.....');
    logLine(state, 'ok', 'Chip is ESP32-D0WD-V3 (revision 3) · Crystal is 40MHz');
    logLine(state, 'ok', 'Writing at 0x00010000... (100%)');
    logLine(state, 'ok', 'Hard resetting via RTS pin...');
  }
  host.refresh();
}

interface PinHint {
  grade: PinGrade;
  gradeLabel: string;
  tags: string[];
  risk: string;
}

const STRAP_HUMAN: Record<number, string> = {
  0: 'BOOT 按键脚：上电被拉低会直接进入下载模式，无法正常启动。',
  2: '烧录 strapping 脚：下载时必须悬空/低电平，接外设容易导致烧录失败。',
  12: 'MTDI strapping：上电拉高会把 Flash 电压切到 1.8V，直接启动失败。',
  15: 'MTDO 启动日志脚：上电电平异常会导致启动日志乱码或反复重启。',
};

export function describePin(pin: number, caps: BoardCapabilities): PinHint {
  const grade = gradePin(pin, caps);
  const strapping = new Set(Object.keys(caps.strappingPins).map((key) => Number(key)));
  const tags: string[] = [];
  const isFlash = caps.flashForbiddenPins.includes(pin);
  const isInputOnly = caps.inputOnlyPins.includes(pin);
  const isStrap = strapping.has(pin);
  const isAdc1 = caps.adc1Pins.includes(pin);
  const isAdc2 = caps.adc2Pins.includes(pin);
  const isSafe = caps.safeOutputPins.includes(pin);
  if (isFlash) tags.push('FLASH 禁区');
  if (isInputOnly) tags.push('只读输入');
  if (isStrap) tags.push('STRAPPING');
  if (isAdc1) tags.push('ADC1');
  if (isAdc2) tags.push('ADC2');
  if (isSafe) tags.push('推荐输出');
  if (isSafe && !isInputOnly && !isStrap && !isFlash) tags.push('PWM');

  let risk: string;
  if (isFlash) {
    risk = 'Flash SPI 专用脚：接外设上电直接无法启动，严重时烧毁 Flash。';
  } else if (isStrap) {
    risk = STRAP_HUMAN[pin] ?? caps.strappingPins[String(pin)] ?? '启动敏感脚，上电电平会改变启动模式。';
  } else if (isInputOnly) {
    risk = '只读输入脚：没有输出驱动，接舵机/继电器不会动作；只能做 ADC1 或数字输入。';
  } else if (isAdc2) {
    risk = 'ADC2 通道：开启 Wi-Fi 后采样被射频抢占，读数会归零断流。';
  } else if (isSafe) {
    risk = isAdc1
      ? '推荐安全脚：PWM / I2C / 数字输出都稳妥，也可作 ADC1 模拟输入。'
      : '推荐安全脚：PWM / I2C / 数字输出都稳妥，可放心接线。';
  } else {
    risk = '可用但需核对复用功能与启动电平，避免与板载外设冲突。';
  }
  const gradeLabel = grade === 'green' ? '安全' : grade === 'amber' ? '受限' : '禁区';
  return { grade, gradeLabel, tags, risk };
}

export function mountWorkbench(root: HTMLElement, host: BenchHost, state: BenchState): void {
  clearActiveListeners();
  if (sensorTimer !== null) {
    window.clearInterval(sensorTimer);
    sensorTimer = null;
  }
  const config = host.getConfig();
  const caps = host.getCaps();
  const result = host.getResult();
  const phase = computePhase(state, result);
  const prevPhase = state.lastPhase;
  state.lastPhase = phase;

  root.innerHTML = renderBenchHtml(config, caps, result, state, phase);
  const benchEl = root.querySelector<HTMLElement>('.workbench') ?? root;

  const terminalEl = root.querySelector<HTMLElement>('[data-terminal]');
  if (terminalEl) terminalEl.scrollTop = terminalEl.scrollHeight;

  const batch = state.rerouteAnim;
  if (batch) {
    const pulses = root.querySelectorAll<SVGCircleElement>('.reroute-anim .land-pulse');
    pulses.forEach((pulse, index) => {
      if (index < batch.landed) return;
      pulse.addEventListener('animationstart', () => {
        if (!pulse.isConnected || state.rerouteAnim !== batch) return;
        batch.landed++;
        playReroute(index);
        if (batch.landed !== pulses.length) return;
        state.rerouteAnim = null;
        logLine(state, 'ok', `重连完成 · 残余冲突 ${result.postConflicts.length} · 落针动画结束`);
        if (terminalEl) {
          terminalEl.innerHTML = renderTerminal(state);
          terminalEl.scrollTop = terminalEl.scrollHeight;
        }
        host.refresh();
      }, { once: true });
    });
  }

  if (phase === 'failed' && state.plugged && state.switchOn && (state.forceArc || prevPhase !== 'failed')) {
    playArc();
    state.forceArc = false;
  } else {
    state.forceArc = false;
  }

  startSensorTimer(root, config, caps);

  // 人话避坑浮层：悬停 GPIO 立即弹出
  const tooltip = document.createElement('div');
  tooltip.className = 'pin-tooltip';
  tooltip.setAttribute('role', 'tooltip');
  document.body.appendChild(tooltip);
  let tipPin: number | null = null;

  const showTip = (pinEl: Element): void => {
    const pin = Number(pinEl.getAttribute('data-pin'));
    if (!Number.isInteger(pin)) return;
    if (tipPin === pin) return;
    tipPin = pin;
    const hint = describePin(pin, caps);
    tooltip.innerHTML = `
      <div class="pin-tip-head">
        <span class="pin-tip-num">GPIO ${pin}</span>
        <span class="pin-tip-grade grade-${hint.grade}">${hint.gradeLabel}</span>
      </div>
      <div class="pin-tip-tags">${hint.tags.map((tag) => `<span class="pin-tip-tag">${escapeHtml(tag)}</span>`).join('')}</div>
      <p class="pin-tip-risk">${escapeHtml(hint.risk)}</p>`;
    const rect = pinEl.getBoundingClientRect();
    const below = rect.top < 170;
    tooltip.style.left = `${Math.max(140, Math.min(window.innerWidth - 140, rect.left + rect.width / 2))}px`;
    tooltip.style.top = below ? `${rect.bottom}px` : `${rect.top}px`;
    tooltip.classList.toggle('is-below', below);
    tooltip.classList.add('is-visible');
  };
  const hideTip = (): void => {
    tipPin = null;
    tooltip.classList.remove('is-visible');
  };
  const onTipOver = (event: PointerEvent): void => {
    const target = event.target as Element | null;
    const pinEl = target?.closest('.workbench .pin[data-pin]');
    if (pinEl) showTip(pinEl);
  };
  const onTipOut = (event: PointerEvent): void => {
    const target = event.target as Element | null;
    const pinEl = target?.closest('.workbench .pin[data-pin]');
    if (!pinEl) return;
    const related = event.relatedTarget as Element | null;
    if (related && pinEl.contains(related)) return;
    hideTip();
  };

  const assignWire = (signalId: string, pin: number, grade: string): void => {
    const powered = state.plugged && state.switchOn;
    state.selectedWire = null;
    playPlug(true);
    if (grade === 'red') {
      logLine(
        state,
        'err',
        `${powered ? '短路炸板！' : '明知故犯：'} ${signalId} 硬插绝对禁区 GPIO ${pin}（Flash SPI 禁区）${
          powered ? '，电弧冒出、电容爆裂！' : '，上电将无法启动并冒烟'
        }`,
      );
      if (powered) state.forceArc = true;
    } else {
      logLine(
        state,
        'cmd',
        `> 插针：${signalId} → GPIO ${pin}（${grade === 'green' ? '推荐安全脚' : '受限 / 启动敏感脚'}）`,
      );
    }
    host.assignSignalPin(signalId, pin);
  };

  const handleAction = (action: string): void => {
    if (action === 'power-switch') {
      state.switchOn = !state.switchOn;
      playSwitch(state.switchOn);
      if (state.switchOn && state.plugged) {
        runSelfTestLog(host, state);
      } else if (!state.switchOn) {
        logLine(state, 'info', 'POWER OFF · 已断电，可安全接线');
      } else {
        logLine(state, 'info', '电源开关 ON，但 USB-C 未插入，尚未上电');
      }
      host.refresh();
      return;
    }
    if (action === 'usb-plug') {
      state.plugged = !state.plugged;
      playPlug(state.plugged);
      logLine(state, 'info', state.plugged ? 'USB-C 已插入 · 5V 输入就绪' : 'USB-C 已拔出 · 断电');
      if (state.plugged && state.switchOn) {
        runSelfTestLog(host, state);
      }
      host.refresh();
      return;
    }
    if (action === 'flash') {
      handleFlash(host, state);
      return;
    }
    if (action === 'wifi') {
      const next = !config.wifiEnabled;
      playSwitch(next);
      if (next) {
        logLine(state, 'cmd', '> Wi-Fi.begin() · 2.4GHz 射频开启，ADC2 被射频前端抢占');
      } else {
        logLine(state, 'info', 'Wi-Fi 已关闭 · ADC2 传感器读数恢复平稳');
      }
      host.setWifiEnabled(next);
      return;
    }
    if (action === 'reroute') {
      if (!state.plugged || !state.switchOn) {
        logLine(state, 'info', '一键避坑重连：仍处于断电状态，重连后请插入 USB-C 并拨下电源开关自检');
      }
      host.applyReroute();
      return;
    }
    if (action === 'ext5v') {
      const next = !state.extPower5V;
      playSwitch(next);
      if (next) {
        logLine(state, 'ok', '拓扑切换：外部独立 5V 供电 + 共地 GND，AMS1117 LDO 热斑降温');
      } else {
        logLine(state, 'info', '拓扑恢复：板载 3.3V LDO 供电');
      }
      host.setExtPower(next);
      return;
    }
    if (action === 'mute') {
      setMuted(!isMuted());
      host.refresh();
    }
  };

  let dragAbort: (() => void) | null = null;

  const onClick = (event: MouseEvent): void => {
    const target = event.target as Element | null;
    if (!target) return;
    const actionEl = target.closest<Element>('[data-bench-action]');
    if (actionEl && root.contains(actionEl)) {
      handleAction(actionEl.getAttribute('data-bench-action') ?? '');
      return;
    }
    const pinEl = target.closest<Element>('.pin[data-pin]');
    if (pinEl && root.contains(pinEl)) {
      const pin = Number(pinEl.getAttribute('data-pin'));
      if (!Number.isInteger(pin)) return;
      if (state.selectedWire) {
        const grade = pinEl.getAttribute('data-grade') ?? 'amber';
        assignWire(state.selectedWire, pin, grade);
      } else {
        hideTip();
        host.pinClicked(pin);
      }
    }
  };

  const onPointerDown = (event: PointerEvent): void => {
    const target = event.target as Element | null;
    if (!target) return;
    const wireEl = target.closest<HTMLElement>('[data-wire-id]');
    if (!wireEl) return;
    if (event.button !== undefined && event.button !== 0) return;
    const signalId = wireEl.dataset.wireId ?? '';
    if (!signalId) return;
    event.preventDefault();
    if (state.selectedWire === signalId) {
      state.selectedWire = null;
      host.refresh();
      return;
    }
    const color = getComputedStyle(wireEl).getPropertyValue('--wire-color').trim() || '#f59e0b';
    state.selectedWire = signalId;
    benchEl.classList.add('grading-on');
    root.querySelectorAll('.wire-item').forEach((el) => el.classList.remove('is-selected'));
    wireEl.classList.add('is-selected');

    const ghost = document.createElement('div');
    ghost.className = 'wire-ghost';
    ghost.style.background = `linear-gradient(90deg, ${color}, ${color}cc)`;
    ghost.textContent = signalId;
    ghost.style.left = `${event.clientX}px`;
    ghost.style.top = `${event.clientY}px`;
    document.body.appendChild(ghost);

    let moved = false;
    let hovered: Element | null = null;
    const startX = event.clientX;
    const startY = event.clientY;

    const onMove = (moveEvent: PointerEvent): void => {
      const dx = moveEvent.clientX - startX;
      const dy = moveEvent.clientY - startY;
      if (!moved && Math.hypot(dx, dy) > 4) moved = true;
      ghost.style.left = `${moveEvent.clientX}px`;
      ghost.style.top = `${moveEvent.clientY}px`;
      const under = document.elementFromPoint(moveEvent.clientX, moveEvent.clientY);
      const pinEl = under?.closest('.pin[data-pin]') ?? null;
      if (pinEl !== hovered) {
        hovered?.classList.remove('is-hover');
        pinEl?.classList.add('is-hover');
        hovered = pinEl;
      }
    };

    const cleanup = (): void => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      ghost.remove();
      hovered?.classList.remove('is-hover');
      benchEl.classList.remove('grading-on');
      dragAbort = null;
    };

    const onUp = (upEvent: PointerEvent): void => {
      cleanup();
      if (!moved) {
        logLine(state, 'info', `已抓起杜邦线 ${signalId}，点击排针完成插针（绿/琥珀/红分级已亮起）`);
        host.refresh();
        return;
      }
      const under = document.elementFromPoint(upEvent.clientX, upEvent.clientY);
      const pinEl = under?.closest('.pin[data-pin]');
      if (pinEl) {
        const pin = Number(pinEl.getAttribute('data-pin'));
        const grade = pinEl.getAttribute('data-grade') ?? 'amber';
        if (Number.isInteger(pin)) {
          assignWire(signalId, pin, grade);
          return;
        }
      }
      state.selectedWire = null;
      logLine(state, 'info', `取消插针：${signalId} 未落在任何 GPIO 排针上`);
      host.refresh();
    };

    window.addEventListener('pointermove', onMove);
    window.addEventListener('pointerup', onUp);
    dragAbort = () => {
      window.removeEventListener('pointermove', onMove);
      window.removeEventListener('pointerup', onUp);
      ghost.remove();
      hovered?.classList.remove('is-hover');
      dragAbort = null;
    };
  };

  root.addEventListener('click', onClick);
  root.addEventListener('pointerdown', onPointerDown);
  root.addEventListener('pointerover', onTipOver);
  root.addEventListener('pointerout', onTipOut);
  activeCleanup = () => {
    root.removeEventListener('click', onClick);
    root.removeEventListener('pointerdown', onPointerDown);
    root.removeEventListener('pointerover', onTipOver);
    root.removeEventListener('pointerout', onTipOut);
    tooltip.remove();
    dragAbort?.();
  };
}
