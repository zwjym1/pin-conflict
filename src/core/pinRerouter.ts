import type {
  BoardCapabilities,
  CspSolveStats,
  HardwareProjectConfig,
  PeripheralPinReq,
  PinConflictItem,
  PinMode,
  PinRerouteResult,
  PinUnsatInfo,
  PwmTimerAssignment,
  VoltageDividerFix,
} from '../types/pinConflict';
import { CspSolver, type CspConstraint, type CspVariable } from './cspSolver';
import {
  analyzePinConflicts,
  isLogicOverVoltage,
  LOGIC_OVER_VOLT_TOLERANCE_V,
} from './esp32Analyzer';

const PWM_TIMER_DOMAIN = [0, 1, 2, 3];
const HIGH_CURRENT_MIGRATION_MA = 150;
const I2C_PREFERRED_PINS = [21, 22];

const OUTPUT_MODES: ReadonlySet<PinMode> = new Set<PinMode>([
  'OUTPUT',
  'PWM',
  'I2C_SDA',
  'I2C_SCL',
]);

function isOutputMode(mode: PinMode): boolean {
  return OUTPUT_MODES.has(mode);
}

function forbiddenForReroute(pin: number, caps: BoardCapabilities): boolean {
  const strapping = new Set(Object.keys(caps.strappingPins).map((key) => Number(key)));
  return caps.flashForbiddenPins.includes(pin) || strapping.has(pin);
}

/**
 * 为单条信号构造合法物理引脚值域（按偏好排序，求解器按顺序尝试以保证确定性）：
 * - 所有信号排除 Flash 禁区与 Strapping 引脚；
 * - Wi-Fi 开启时 ADC 强制仅限 ADC1；
 * - I2C 优先 21/22；
 * - INPUT 优先只读引脚；
 * - OUTPUT/PWM/I2C 仅限 safeOutputPins（天然排除只读引脚）。
 */
function buildPinDomain(
  signal: PeripheralPinReq,
  caps: BoardCapabilities,
  wifiEnabled: boolean,
): number[] {
  const inputOnly = new Set(caps.inputOnlyPins);
  const usableOutput = caps.safeOutputPins.filter(
    (pin) => !forbiddenForReroute(pin, caps) && !inputOnly.has(pin),
  );

  let preferred: number[] = [];
  let hoistOriginal = true;

  if (isOutputMode(signal.mode)) {
    if (signal.mode === 'I2C_SDA' || signal.mode === 'I2C_SCL') {
      const i2c = I2C_PREFERRED_PINS.filter((pin) => usableOutput.includes(pin));
      const rest = usableOutput.filter((pin) => !i2c.includes(pin));
      preferred = [...i2c, ...rest];
    } else {
      preferred = [...usableOutput];
    }
  } else if (signal.mode === 'INPUT') {
    const readOnly = caps.inputOnlyPins.filter((pin) => !forbiddenForReroute(pin, caps));
    preferred = [...readOnly, ...usableOutput];
    hoistOriginal = false; // INPUT 优先只读引脚，不因原引脚而破坏优先级
  } else if (signal.mode === 'ADC') {
    const adcPins = wifiEnabled
      ? [...caps.adc1Pins]
      : [...caps.adc1Pins, ...caps.adc2Pins];
    preferred = adcPins.filter((pin) => !forbiddenForReroute(pin, caps));
  }

  const ordered: number[] = [];
  const seen = new Set<number>();
  const push = (pin: number) => {
    if (!seen.has(pin)) {
      seen.add(pin);
      ordered.push(pin);
    }
  };

  // 原引脚若在合法域内则优先保留，减少无谓改线（INPUT 保持只读优先）
  if (hoistOriginal && preferred.includes(signal.assignedPin)) {
    push(signal.assignedPin);
  }
  for (const pin of preferred) push(pin);
  return ordered;
}

function buildTimerDomain(signal: PeripheralPinReq): number[] {
  const ordered: number[] = [];
  const push = (timer: number) => {
    if (!ordered.includes(timer)) ordered.push(timer);
  };
  if (signal.pwmTimer !== null && PWM_TIMER_DOMAIN.includes(signal.pwmTimer)) {
    push(signal.pwmTimer);
  }
  for (const timer of PWM_TIMER_DOMAIN) push(timer);
  return ordered;
}

function normalizeMacroName(raw: string, index: number, used: Set<string>): string {
  let base = (raw ?? '').trim().replace(/[^A-Za-z0-9_]/g, '_');
  if (base.length === 0) {
    base = `PIN_SIGNAL_${index + 1}`;
  }
  if (!/^[A-Za-z_]/.test(base)) {
    base = `PIN_${base}`;
  }
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix++;
  }
  used.add(candidate);
  return candidate;
}

function pairConstraintIds(prefix: string, signalIds: string[]): string[] {
  const ids: string[] = [];
  for (let i = 0; i < signalIds.length; i++) {
    for (let j = i + 1; j < signalIds.length; j++) {
      ids.push(`${prefix}:${signalIds[i]}:${signalIds[j]}`);
    }
  }
  return ids;
}

/** 二分图最大匹配 + 交替可达，返回容量不足的霍尔见证子集；可行时返回 null */
function findPinCapacityConflict(
  domains: Map<string, number[]>,
  signalIds: string[],
): { signalIds: string[]; availablePins: number[] } | null {
  const matchPin = new Map<number, string>();
  const matchSignal = new Map<string, number>();

  const tryAssign = (signalId: string, visited: Set<number>): boolean => {
    for (const pin of domains.get(signalId) ?? []) {
      if (visited.has(pin)) continue;
      visited.add(pin);
      const owner = matchPin.get(pin);
      if (owner === undefined || tryAssign(owner, visited)) {
        matchPin.set(pin, signalId);
        matchSignal.set(signalId, pin);
        return true;
      }
    }
    return false;
  };

  for (const signalId of signalIds) {
    tryAssign(signalId, new Set<number>());
  }
  if (matchSignal.size === signalIds.length) {
    return null;
  }

  const visitedLeft = new Set<string>();
  const visitedRight = new Set<number>();
  const queue: string[] = [];
  for (const signalId of signalIds) {
    if (!matchSignal.has(signalId)) {
      visitedLeft.add(signalId);
      queue.push(signalId);
    }
  }
  while (queue.length > 0) {
    const signalId = queue.shift()!;
    for (const pin of domains.get(signalId) ?? []) {
      if (visitedRight.has(pin)) continue;
      visitedRight.add(pin);
      const owner = matchPin.get(pin);
      if (owner !== undefined && !visitedLeft.has(owner)) {
        visitedLeft.add(owner);
        queue.push(owner);
      }
    }
  }
  const witnessSignals = signalIds.filter((signalId) => visitedLeft.has(signalId));
  const availablePins = [...visitedRight].sort((a, b) => a - b);
  if (witnessSignals.length <= availablePins.length) {
    const allPins = [...new Set([...domains.values()].flat())].sort((a, b) => a - b);
    return { signalIds: [...signalIds], availablePins: allPins };
  }
  return { signalIds: witnessSignals, availablePins };
}

/** 不同频率 PWM 需要互异 LEDC Timer，频率种类超过 4 即必然无解 */
function findPwmTimerCapacityConflict(
  signals: PeripheralPinReq[],
): { signalIds: string[]; frequencies: number[]; constraintIds: string[] } | null {
  const groups = new Map<number, PeripheralPinReq[]>();
  for (const signal of signals) {
    if (signal.mode !== 'PWM') continue;
    const freq = signal.pwmFreqHz ?? 0;
    const list = groups.get(freq) ?? [];
    list.push(signal);
    groups.set(freq, list);
  }
  if (groups.size <= PWM_TIMER_DOMAIN.length) {
    return null;
  }
  const representatives = [...groups.values()].map((group) => group[0]);
  const signalIds = representatives.map((signal) => signal.signalId);
  return {
    signalIds,
    frequencies: [...groups.keys()],
    constraintIds: pairConstraintIds('timer_isolation', signalIds),
  };
}

function buildUnsatResult(
  config: HardwareProjectConfig,
  preConflicts: PinConflictItem[],
  unsat: PinUnsatInfo,
  solveMs: number,
): PinRerouteResult {
  const stats: CspSolveStats = { nodesVisited: 0, backtracks: 0, prunedValues: 0 };
  return {
    presetId: config.presetId,
    name: config.name,
    preConflicts,
    postConflicts: preConflicts,
    reroutedConfig: { ...config, signals: [] },
    pinAssignments: {},
    macroAssignments: {},
    pwmTimers: [],
    migratedTo5V: [],
    voltageDividerFixes: [],
    pinsHeader: '',
    solved: false,
    solveMs,
    solverStats: stats,
    musConstraintIds: unsat.constraintIds,
    unsat,
  };
}

function generatePinsHeader(
  config: HardwareProjectConfig,
  signals: PeripheralPinReq[],
  caps: BoardCapabilities,
  pwmTimers: PwmTimerAssignment[],
  voltageDividerFixes: VoltageDividerFix[],
): string {
  const lines: string[] = [];
  lines.push('#pragma once');
  lines.push('');
  lines.push('/*');
  lines.push(` * Auto-generated by PinConflict CSP rerouter for ${caps.board}`);
  lines.push(` * Project: ${config.name}`);
  lines.push(' * Deterministic solver output; do not edit by hand.');
  lines.push(' */');
  lines.push('');
  for (const signal of signals) {
    const tags = [signal.peripheral, signal.mode, `GPIO${signal.assignedPin}`];
    if (signal.mode === 'PWM' && signal.pwmFreqHz !== null) {
      tags.push(`${signal.pwmFreqHz}Hz`, `LEDC_TIMER_${signal.pwmTimer}`);
    }
    if (signal.powerRail === 'EXT_5V') tags.push('power:EXT_5V');
    if (signal.voltageDividerApplied) tags.push('voltage_divider_applied');
    lines.push(`#define ${signal.macroName} ${signal.assignedPin} /* ${tags.join(', ')} */`);
  }

  if (pwmTimers.length > 0) {
    lines.push('');
    lines.push('/* PWM LEDC timer assignments */');
    for (const timer of pwmTimers) {
      lines.push(
        `#define PINCONFLICT_LEDC_TIMER_${timer.signalId} ${timer.pwmTimer} /* ${timer.pwmFreqHz} Hz */`,
      );
    }
  }

  if (voltageDividerFixes.length > 0) {
    lines.push('');
    lines.push('/* 5V logic inputs require a resistor divider down to 3.3V */');
    for (const fix of voltageDividerFixes) {
      lines.push(`/* ${fix.macroName}: ${fix.fromV}V -> ${fix.toV}V */`);
    }
  }

  lines.push('');
  return lines.join('\n');
}

/**
 * 基于有限域 CSP 的无冲突重路由：
 * 1) 为引脚与 PWM LEDC Timer 构造合法值域；
 * 2) 施加全引脚互异 + 异频 PWM Timer 隔离约束并求解；
 * 3) 3.3V 轨 peakCurrentMa >= 150 外设迁移至 EXT_5V，> 3.4V 逻辑信号附加分压修正；
 * 4) 生成 pins.h，并调用静态分析器二次复检。
 */
export function reroutePins(
  config: HardwareProjectConfig,
  caps: BoardCapabilities,
): PinRerouteResult {
  const preConflicts = analyzePinConflicts(config, caps);
  const startedAt = performance.now();

  const pinDomains = new Map<string, number[]>();
  for (const signal of config.signals) {
    pinDomains.set(signal.signalId, buildPinDomain(signal, caps, config.wifiEnabled));
  }

  const signalIds = config.signals.map((signal) => signal.signalId);
  const pinCapacityConflict = findPinCapacityConflict(pinDomains, signalIds);
  if (pinCapacityConflict) {
    const required = pinCapacityConflict.signalIds.length;
    const available = pinCapacityConflict.availablePins.length;
    const unsat: PinUnsatInfo = {
      kind: 'PIN_CAPACITY',
      message: `无可行解：${required} 条信号需要互不相同的合法引脚，但可用引脚仅 ${available} 个（缺少 ${
        required - available
      } 个）；冲突信号：${pinCapacityConflict.signalIds.join(', ')}；可用引脚：${pinCapacityConflict.availablePins
        .map((pin) => `GPIO ${pin}`)
        .join(', ')}。`,
      signalIds: pinCapacityConflict.signalIds,
      constraintIds: pairConstraintIds('alldiff', pinCapacityConflict.signalIds),
      required,
      available,
    };
    return buildUnsatResult(config, preConflicts, unsat, performance.now() - startedAt);
  }

  const timerCapacityConflict = findPwmTimerCapacityConflict(config.signals);
  if (timerCapacityConflict) {
    const required = timerCapacityConflict.frequencies.length;
    const available = PWM_TIMER_DOMAIN.length;
    const unsat: PinUnsatInfo = {
      kind: 'PWM_TIMER_CAPACITY',
      message: `无可行解：${required} 种不同频率的 PWM 信号需要互不相同的 LEDC Timer，但可用 Timer 仅 ${available} 个（${PWM_TIMER_DOMAIN.join(
        '..',
      )}）；频率：${timerCapacityConflict.frequencies
        .map((freq, index) => `${timerCapacityConflict.signalIds[index]}=${freq}Hz`)
        .join(', ')}。`,
      signalIds: timerCapacityConflict.signalIds,
      constraintIds: timerCapacityConflict.constraintIds,
      required,
      available,
    };
    return buildUnsatResult(config, preConflicts, unsat, performance.now() - startedAt);
  }

  const variables: CspVariable<number>[] = [];
  const constraints: CspConstraint<number>[] = [];

  for (const signal of config.signals) {
    const domain = pinDomains.get(signal.signalId) ?? [];
    variables.push({
      id: `pin:${signal.signalId}`,
      domain,
      unary: (value) => domain.includes(value),
    });
    if (signal.mode === 'PWM') {
      variables.push({
        id: `timer:${signal.signalId}`,
        domain: buildTimerDomain(signal),
        unary: (value) => PWM_TIMER_DOMAIN.includes(value),
      });
    }
  }

  // 全引脚互异约束（二元约束，便于尽早触发回溯剪枝）
  for (let i = 0; i < config.signals.length; i++) {
    for (let j = i + 1; j < config.signals.length; j++) {
      const a = config.signals[i].signalId;
      const b = config.signals[j].signalId;
      constraints.push({
        id: `alldiff:${a}:${b}`,
        scope: [`pin:${a}`, `pin:${b}`],
        check: (assignment) => assignment[`pin:${a}`] !== assignment[`pin:${b}`],
      });
    }
  }

  // 异频 PWM 强制隔离 Timer 约束（同频 PWM 允许共用同一 Timer）
  const pwmSignals = config.signals.filter((signal) => signal.mode === 'PWM');
  for (let i = 0; i < pwmSignals.length; i++) {
    for (let j = i + 1; j < pwmSignals.length; j++) {
      const a = pwmSignals[i];
      const b = pwmSignals[j];
      if ((a.pwmFreqHz ?? 0) === (b.pwmFreqHz ?? 0)) continue;
      constraints.push({
        id: `timer_isolation:${a.signalId}:${b.signalId}`,
        scope: [`timer:${a.signalId}`, `timer:${b.signalId}`],
        check: (assignment) =>
          assignment[`timer:${a.signalId}`] !== assignment[`timer:${b.signalId}`],
      });
    }
  }

  const solver = new CspSolver<number>({ variables, constraints });
  const solution = solver.solve();
  const solveMs = performance.now() - startedAt;

  if (!solution) {
    const musConstraintIds = solver.extractMUS();
    const unsat: PinUnsatInfo = {
      kind: 'CSP_UNSAT',
      message: `无可行解：CSP 求解失败，不可满足约束 ${musConstraintIds.length} 条。`,
      signalIds,
      constraintIds: musConstraintIds,
      required: config.signals.length,
      available: 0,
    };
    return buildUnsatResult(config, preConflicts, unsat, solveMs);
  }

  const migratedTo5V: string[] = [];
  const voltageDividerFixes: VoltageDividerFix[] = [];
  const pwmTimers: PwmTimerAssignment[] = [];
  const usedMacroNames = new Set<string>();

  const reroutedSignals: PeripheralPinReq[] = config.signals.map((signal, index) => {
    const pin = solution.assignment[`pin:${signal.signalId}`];
    const macroName = normalizeMacroName(signal.macroName, index, usedMacroNames);

    let powerRail = signal.powerRail;
    if (powerRail === '3V3_LDO' && signal.peakCurrentMa >= HIGH_CURRENT_MIGRATION_MA) {
      powerRail = 'EXT_5V';
      migratedTo5V.push(signal.signalId);
    }

    let voltageDividerApplied = signal.voltageDividerApplied;
    if (isLogicOverVoltage(signal, caps)) {
      voltageDividerApplied = true;
      voltageDividerFixes.push({
        signalId: signal.signalId,
        macroName,
        fromV: signal.logicVoltageV,
        toV: caps.logicMaxV,
        suggestion: `为 ${macroName} 增加电阻分压（如 1kΩ + 2kΩ）将 ${signal.logicVoltageV}V 降至 ${caps.logicMaxV}V（容差 ${LOGIC_OVER_VOLT_TOLERANCE_V}V）`,
      });
    }

    let pwmTimer = signal.pwmTimer;
    if (signal.mode === 'PWM') {
      pwmTimer = solution.assignment[`timer:${signal.signalId}`];
      pwmTimers.push({
        signalId: signal.signalId,
        macroName,
        pwmFreqHz: signal.pwmFreqHz ?? 0,
        pwmTimer,
      });
    }

    return {
      ...signal,
      macroName,
      assignedPin: pin,
      pwmTimer,
      powerRail,
      voltageDividerApplied,
    };
  });

  const reroutedConfig: HardwareProjectConfig = {
    ...config,
    signals: reroutedSignals,
  };

  const postConflicts = analyzePinConflicts(reroutedConfig, caps);
  const pinsHeader = generatePinsHeader(
    config,
    reroutedSignals,
    caps,
    pwmTimers,
    voltageDividerFixes,
  );

  return {
    presetId: config.presetId,
    name: config.name,
    preConflicts,
    postConflicts,
    reroutedConfig,
    pinAssignments: Object.fromEntries(
      reroutedSignals.map((signal) => [signal.signalId, signal.assignedPin]),
    ),
    macroAssignments: Object.fromEntries(
      reroutedSignals.map((signal) => [signal.macroName, signal.assignedPin]),
    ),
    pwmTimers,
    migratedTo5V,
    voltageDividerFixes,
    pinsHeader,
    solved: config.signals.length > 0 && postConflicts.length === 0,
    solveMs,
    solverStats: solution.stats,
    musConstraintIds: [],
    unsat: null,
  };
}
