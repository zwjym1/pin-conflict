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

export interface BenchState {
  plugged: boolean;
  switchOn: boolean;
  extPower5V: boolean;
  selectedWire: string | null;
  lastPhase: PowerPhase;
  forceArc: boolean;
  terminal: TerminalLine[];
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
  openCodeDrawer(): void;
}

export function createBenchState(): BenchState {
  return {
    plugged: false,
    switchOn: false,
    extPower5V: false,
    selectedWire: null,
    lastPhase: 'off',
    forceArc: false,
    terminal: [
      { kind: 'info', text: 'PinConflict ESP32 Retro Terminal · 等待接线与上电...' },
      { kind: 'info', text: '提示：插入 USB-C 并拨下船型电源开关后执行上电自检（POST）' },
    ],
  };
}

const PIN_COLORS = [
  '#ef4444',
  '#f59e0b',
  '#22c55e',
  '#3b82f6',
  '#a855f7',
  '#ec4899',
  '#14b8a6',
  '#fb923c',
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

interface PinCoord {
  x: number;
  y: number;
  side: 'left' | 'right';
}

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

const PIN_COORDS = buildPinCoordMap();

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
): string {
  const grade = gradePin(gpio, caps);
  const isAdc2 = caps.adc2Pins.includes(gpio);
  const classes = ['pin', `grade-${grade}`];
  if (wifiOn && isAdc2) classes.push('adc2-blocked');
  if (adcConflictPins.has(gpio)) classes.push('adc2-conflict');
  if (FLASH_PINS.includes(gpio)) classes.push('pin-flash');
  const labelX = side === 'left' ? x + 13 : x - 13;
  const anchor = side === 'left' ? 'start' : 'end';
  return `
    <g class="${classes.join(' ')}" data-pin="${gpio}" data-grade="${grade}">
      <title>GPIO ${gpio} · ${
        grade === 'green' ? '推荐安全脚' : grade === 'amber' ? '受限 / 启动敏感脚' : '绝对禁区（Flash SPI）'
      }${isAdc2 ? ' · ADC2（Wi-Fi 开启时受限）' : ''}</title>
      <circle cx="${x}" cy="${y}" r="9" class="pin-hit"/>
      <circle cx="${x}" cy="${y}" r="6.5" class="pin-hole"/>
      <circle cx="${x}" cy="${y}" r="2.8" class="pin-core"/>
      ${pinTagSvg(labelX, y + 3, String(gpio), 'pin-label', anchor)}
      ${wifiOn && isAdc2 ? pinTagSvg(side === 'left' ? x + 13 : x - 13, y + 13, 'ADC2', 'pin-adc2-tag', anchor) : ''}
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
      LEFT_PIN_X + 13,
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
      RIGHT_PIN_X - 13,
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
        ),
  ).join('');

  const flashPads = FLASH_PINS.map((pin, index) =>
    renderPinGroup(pin, FLASH_PAD_X[index], FLASH_PAD_Y, 'right', caps, wifiOn, adcConflictPins),
  ).join('');

  // 杜邦线：根据信号分配引脚画对应颜色线缆，汇聚到左右两侧插头
  const sideSignals: Record<'left' | 'right', Array<{ signalId: string; peripheral: string; pin: number; color: string }>> = {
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
      const plugX = side === 'left' ? 322 : 758;
      const plugY = startY + index * spacing + 40;
      const ctrlOffset = side === 'left' ? -70 : 70;
      const d = `M ${coord.x} ${coord.y} C ${coord.x + ctrlOffset} ${coord.y}, ${plugX - ctrlOffset} ${plugY}, ${plugX} ${plugY}`;
      const selected = state.selectedWire === item.signalId;
      wireSvgParts.push(`
        <g class="wire-group${selected ? ' is-selected' : ''}" data-wire-signal="${escapeHtml(item.signalId)}">
          <path d="${d}" class="wire-line" stroke="${item.color}"/>
          <rect x="${plugX - 9}" y="${plugY - 6}" width="18" height="12" rx="3" class="wire-plug" fill="${item.color}"/>
          ${pinTagSvg(plugX, plugY - 10, item.signalId, 'wire-label', 'middle')}
          <title>${escapeHtml(item.signalId)} · ${escapeHtml(item.peripheral)} · GPIO ${item.pin}</title>
        </g>`);
    });
  }
  const wiresSvg = wireSvgParts.join('');

  const arcSvg = [...conflictPins]
    .map((pin) => {
      const coord = PIN_COORDS.get(pin);
      if (!coord) return '';
      return `
        <g class="pin-arc" transform="translate(${coord.x}, ${coord.y})">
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
              (i) => `<circle cx="${468 + i * 28}" cy="112" r="${12 + (i % 3) * 4}" class="smoke-puff" style="animation-delay:${i * 0.24}s"/>`,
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

  return `
    <svg class="bench-svg" viewBox="0 0 1080 540" role="img" aria-label="ESP32 开发板实验台">
      <defs>
        <linearGradient id="pcbGrad" x1="0" y1="0" x2="1" y2="1">
          <stop offset="0" stop-color="#0f3d2c"/>
          <stop offset="1" stop-color="#0a2a1f"/>
        </linearGradient>
        <linearGradient id="metalGrad" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stop-color="#d8dde3"/>
          <stop offset="1" stop-color="#8e979f"/>
        </linearGradient>
        <radialGradient id="hotGrad">
          <stop offset="0" stop-color="#ffb347" stop-opacity="0.95"/>
          <stop offset="0.5" stop-color="#ff5a1f" stop-opacity="0.65"/>
          <stop offset="1" stop-color="#ff5a1f" stop-opacity="0"/>
        </radialGradient>
        <filter id="glow" x="-60%" y="-60%" width="220%" height="220%">
          <feGaussianBlur stdDeviation="3" result="blur"/>
          <feMerge><feMergeNode in="blur"/><feMergeNode in="SourceGraphic"/></feMerge>
        </filter>
      </defs>

      <!-- 桌面 -->
      <rect x="0" y="0" width="1080" height="540" rx="14" class="bench-desk"/>
      <g class="desk-grid">
        ${Array.from({ length: 9 }, (_, i) => `<line x1="${120 + i * 100}" y1="14" x2="${120 + i * 100}" y2="526"/>`).join('')}
        ${Array.from({ length: 6 }, (_, i) => `<line x1="12" y1="${90 + i * 80}" x2="1068" y2="${90 + i * 80}"/>`).join('')}
      </g>

      <!-- 开发板 PCB -->
      <rect x="370" y="20" width="340" height="424" rx="14" class="pcb-board"/>
      <rect x="378" y="28" width="324" height="408" rx="10" class="pcb-inner"/>
      <circle cx="386" cy="36" r="3" class="pcb-mount"/><circle cx="694" cy="36" r="3" class="pcb-mount"/>
      <circle cx="386" cy="428" r="3" class="pcb-mount"/><circle cx="694" cy="428" r="3" class="pcb-mount"/>

      <!-- PCB 天线 -->
      <g class="pcb-antenna">
        <rect x="432" y="34" width="216" height="52" rx="4" class="antenna-bg"/>
        <path d="M444 42 H636 M444 50 H636 M444 58 H636 M444 66 H636 M444 74 H636" class="antenna-trace"/>
        <path d="M444 42 V74 M462 42 V74 M480 42 V74 M498 42 V74 M516 42 V74 M534 42 V74 M552 42 V74 M570 42 V74 M588 42 V74 M606 42 V74 M624 42 V74" class="antenna-trace"/>
      </g>

      <!-- ESP-WROOM-32 金属屏蔽罩 -->
      <rect x="462" y="102" width="154" height="98" rx="8" fill="url(#metalGrad)" class="shield"/>
      <text x="539" y="146" class="shield-title" text-anchor="middle">ESP-WROOM-32</text>
      <text x="539" y="164" class="shield-sub" text-anchor="middle">Wi-Fi + BT · 2.4GHz</text>
      <text x="539" y="182" class="shield-sub" text-anchor="middle">ESP32-D0WD-V3</text>

      <!-- 特殊引脚标注 -->
      <g class="special-pins">
        <text x="424" y="88" class="board-note note-amber" text-anchor="middle">EN</text>
        <text x="654" y="88" class="board-note note-amber" text-anchor="middle">BOOT</text>
      </g>

      <!-- Flash SPI 禁区 6-11 -->
      <g class="flash-zone">
        <rect x="448" y="222" width="178" height="46" rx="6" class="flash-zone-bg"/>
        <text x="537" y="217" class="flash-zone-label" text-anchor="middle">FLASH SPI 禁区 · GPIO 6–11</text>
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

      <!-- 板载 LED 与电源 -->
      <g class="rf-layer">${rfSvg}</g>

      <!-- USB-C 插头（可点击插拔） -->
      <g class="usb-group ${state.plugged ? 'is-plugged' : 'is-unplugged'}" data-bench-action="usb-plug"
         transform="${state.plugged ? 'translate(0,0)' : 'translate(108, 46)'}">
        <rect x="478" y="416" width="124" height="74" fill="transparent" class="hit-area"/>
        <rect x="505" y="440" width="70" height="30" rx="7" class="usb-body"/>
        <rect x="516" y="434" width="48" height="8" rx="3" class="usb-metal"/>
        <rect x="520" y="449" width="40" height="5" rx="2" class="usb-slot"/>
        <path d="M575 455 C 660 465, 760 508, 900 508 L 1010 508" class="usb-cable"/>
        <text x="540" y="488" class="usb-label" text-anchor="middle">${state.plugged ? 'USB-C 已插入' : 'USB-C 拔出（点击插入）'}</text>
      </g>

      <!-- 杜邦线 -->
      <g class="wires-layer">${wiresSvg}</g>

      <!-- 电弧 / 烟雾 -->
      <g class="arc-layer">${arcSvg}</g>
      ${smokeSvg}

      <!-- 船型电源开关 -->
      <g class="power-rocker ${state.switchOn ? 'is-on' : 'is-off'}" data-bench-action="power-switch">
        <rect x="118" y="64" width="100" height="150" rx="10" class="rocker-housing"/>
        <rect x="130" y="78" width="76" height="122" rx="6" class="rocker-well"/>
        <polygon points="136,84 200,84 200,136 136,146" class="rocker-half rocker-top"/>
        <polygon points="136,146 200,136 200,194 136,194" class="rocker-half rocker-bottom"/>
        <text x="168" y="118" class="rocker-symbol" text-anchor="middle">I</text>
        <text x="168" y="178" class="rocker-symbol" text-anchor="middle">O</text>
        <circle cx="168" cy="162" r="4" class="rocker-indicator"/>
        <text x="168" y="236" class="bench-label" text-anchor="middle">船型电源开关</text>
        <text x="168" y="252" class="bench-sublabel" text-anchor="middle">${state.switchOn ? 'ON · 已拨下' : 'OFF · 断电接线'}</text>
      </g>

      <!-- 外接 5V 独立电源模块 -->
      <g class="ext-module ${extOn ? 'is-on' : ''}" data-bench-action="ext5v">
        <rect x="64" y="360" width="214" height="118" rx="10" class="ext-housing"/>
        <text x="171" y="386" class="bench-label" text-anchor="middle">外部独立 5V 电源模块</text>
        <text x="171" y="403" class="bench-sublabel" text-anchor="middle">${extOn ? 'ON · 独立供电 + 共地 GND' : 'OFF · 由板载 USB 5V 供电'}</text>
        <circle cx="104" cy="432" r="11" class="ext-term"/> <text x="104" y="461" class="ext-term-label" text-anchor="middle">5V+</text>
        <circle cx="150" cy="432" r="11" class="ext-term"/> <text x="150" y="461" class="ext-term-label" text-anchor="middle">GND</text>
        <rect x="188" y="418" width="64" height="28" rx="5" class="ext-switch"/>
        <text x="220" y="437" class="rocker-symbol ext-switch-text" text-anchor="middle">${extOn ? 'I' : 'O'}</text>
        <text x="171" y="474" class="bench-sublabel" text-anchor="middle">点击模块或右侧按钮切换拓扑</text>
      </g>
      ${
        extOn
          ? `<path d="M 150 432 C 230 470, 320 420, 398 390" class="ground-wire"/>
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

function renderSensors(
  config: HardwareProjectConfig,
  caps: BoardCapabilities,
): string {
  const adcSignals = config.signals.filter((signal) => signal.mode === 'ADC');
  if (adcSignals.length === 0) {
    return '<div class="bench-empty">当前配置没有 ADC 传感器；切到预设 1 / 2 观察 Wi-Fi 开启时 ADC2 读数归零断流。</div>';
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
          ${dead ? '<div class="sensor-dead-note">Wi-Fi 射频抢占 ADC2，采样随机失败，数值归零断流</div>' : ''}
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
  const canReroute = !result.unsat && config.signals.length > 0 && result.pinsHeader.length > 0;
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
          title="拖到排针，或点选后再点排针：${escapeHtml(signal.peripheral)} · ${escapeHtml(signal.macroName)}">
          <span class="wire-swatch"></span>
          <span class="wire-item-name">${escapeHtml(signal.signalId)}</span>
          <span class="wire-item-pin">GPIO ${signal.assignedPin}</span>
        </button>`;
    })
    .join('');

  const tray =
    config.signals.length > 0
      ? `<div class="wire-list">${wireItems}</div>`
      : '<div class="bench-empty">当前配置无外设信号；导入自定义清单或跑一次代码体检舱后再来接线。</div>';

  return `
    <section class="workbench${state.selectedWire ? ' grading-on' : ''}" data-power-state="${phase}" data-wifi="${wifiOn ? 'on' : 'off'}"
      data-ext-power="${extOn ? 'on' : 'off'}" data-muted="${muted ? 'on' : 'off'}">
      <div class="bench-head">
        <div class="bench-title">
          <span class="bench-title-main">ESP32 硬件实验台</span>
          <span class="bench-title-sub">拟物开发板 · 2D 矢量绘制 · 内核驱动状态机</span>
        </div>
        <div class="bench-head-right">
          <span class="bench-phase-badge phase-${phase}">${escapeHtml(phaseLabel)}</span>
          <span class="bench-legend">
            <span class="legend-item"><i class="legend-dot grade-green"></i>推荐安全脚</span>
            <span class="legend-item"><i class="legend-dot grade-amber"></i>受限 / 启动敏感</span>
            <span class="legend-item"><i class="legend-dot grade-red"></i>绝对禁区</span>
          </span>
        </div>
      </div>
      <div class="bench-body">
        <div class="bench-stage">
          <div class="bench-svg-wrap">${renderBoardSvg(config, caps, result, state, phase)}</div>
          <div class="wire-tray">
            <div class="wire-tray-head">
              <span>杜邦线束</span>
              <span class="wire-tray-hint">抓起杜邦线准备插针时，两侧排针按内核能力表亮起 绿 / 琥珀 / 红；可硬插红区复现炸板</span>
            </div>
            ${tray}
          </div>
        </div>
        <aside class="bench-side">
          <div class="bench-controls">
            <button class="btn bench-btn" type="button" data-bench-action="flash">模拟烧录固件</button>
            <button class="btn bench-toggle${wifiOn ? ' is-on' : ''}" type="button" data-bench-action="wifi"
              data-wifi-switch aria-pressed="${wifiOn ? 'true' : 'false'}">
              <span class="toggle-label">开启 Wi-Fi</span>
              <span class="toggle-track"><span class="toggle-thumb"></span></span>
              <span class="toggle-state">${wifiOn ? 'ON' : 'OFF'}</span>
            </button>
            <button class="btn bench-btn bench-btn-accent" type="button" data-bench-action="reroute"${
              canReroute ? '' : ' disabled'
            }>一键避坑重连</button>
            <button class="btn bench-btn" type="button" data-bench-action="mute" data-mute-switch aria-pressed="${
              muted ? 'true' : 'false'
            }">${muted ? '音效：静音' : '音效：开启'}</button>
            <button class="btn bench-btn" type="button" data-bench-action="open-code">代码体检舱</button>
          </div>

          <div class="bench-panels">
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
                  ? '<div class="meter-alert">多舵机/继电器拉载导致 LDO 过流（LDO_OVERCURRENT），继续供电将热击穿。</div>'
                  : extOn
                    ? '<div class="meter-ok">外部 5V 独立供电 + 共地已完成，电流热斑降温。</div>'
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
          </div>

          <div class="bench-terminal">
            <div class="terminal-bar">
              <span class="terminal-led"></span>
              <span>ESP32 RETRO TERMINAL · COM3 · 115200 8N1</span>
            </div>
            <pre class="terminal-body" data-terminal>${renderTerminal(state)}</pre>
          </div>
        </aside>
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

function startSensorTimer(root: HTMLElement, config: HardwareProjectConfig, caps: BoardCapabilities): void {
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
    logLine(state, 'err', `受影响引脚：${[
      ...new Set(conflicts.flatMap((item) => item.pins.map((pin) => `GPIO ${pin}`))),
    ].join(', ')} · 电弧 / 冒烟`);
  }
}

function handleFlash(host: BenchHost, state: BenchState): void {
  const result = host.getResult();
  logLine(state, 'cmd', '> esptool.py --chip esp32 --port COM3 write_flash 0x10000 firmware.bin');
  if (!state.plugged || !state.switchOn) {
    logLine(state, 'err', 'esptool: 未检测到串口供电，请先插入 USB-C 并拨下船型电源开关');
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

  if (phase === 'failed' && state.plugged && state.switchOn && (state.forceArc || prevPhase !== 'failed')) {
    playArc();
    state.forceArc = false;
  } else {
    state.forceArc = false;
  }

  startSensorTimer(root, config, caps);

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
      } else {
        logLine(state, 'cmd', '> 一键避坑重连：按 CSP 求解结果依次重新落针 ...');
        logLine(state, 'ok', '重连完成 · 残余冲突 0 · 512 声上升音阶落针');
      }
      playReroute();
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
      return;
    }
    if (action === 'open-code') {
      host.openCodeDrawer();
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
    const pinEl = target.closest<Element>('[data-pin]');
    if (pinEl && state.selectedWire) {
      const pin = Number(pinEl.getAttribute('data-pin'));
      const grade = pinEl.getAttribute('data-grade') ?? 'amber';
      if (Number.isInteger(pin)) {
        assignWire(state.selectedWire, pin, grade);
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
      const pinEl = under?.closest('[data-pin]') ?? null;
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
        // 单击点选：保持选中态，提示用户再点排针
        logLine(state, 'info', `已抓起杜邦线 ${signalId}，点击排针完成插针（绿/琥珀/红分级已亮起）`);
        host.refresh();
        return;
      }
      const under = document.elementFromPoint(upEvent.clientX, upEvent.clientY);
      const pinEl = under?.closest('[data-pin]');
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
  activeCleanup = () => {
    root.removeEventListener('click', onClick);
    root.removeEventListener('pointerdown', onPointerDown);
    dragAbort?.();
  };
}
