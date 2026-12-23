import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import type {
  BoardCapabilities,
  ConflictType,
  HardwareProjectConfig,
  PinConflictItem,
  PinConflictPresetPayload,
  PeripheralPinReq,
  PinMode,
} from '../types/pinConflict';

/** 逻辑电平超压容差：3.3V 耐压下超过 3.4V 即判定会倒灌烧毁 */
export const LOGIC_OVER_VOLT_TOLERANCE_V = 0.1;

const OUTPUT_CAPABLE_MODES: ReadonlySet<PinMode> = new Set<PinMode>([
  'OUTPUT',
  'PWM',
  'I2C_SDA',
  'I2C_SCL',
]);

export function loadPresetPayload(filePath?: string): PinConflictPresetPayload {
  const resolvedPath =
    filePath ??
    fileURLToPath(new URL('../../data/pin_conflict_presets_payload.json', import.meta.url));
  const raw = fs.readFileSync(resolvedPath, 'utf-8');
  return JSON.parse(raw) as PinConflictPresetPayload;
}

export function getPresetById(
  payload: PinConflictPresetPayload,
  presetId: string,
): HardwareProjectConfig {
  const preset = payload.presets.find((item) => item.presetId === presetId);
  if (!preset) {
    throw new Error(`Preset not found: ${presetId}`);
  }
  return preset;
}

export function isLogicOverVoltage(signal: PeripheralPinReq, caps: BoardCapabilities): boolean {
  return (
    !signal.voltageDividerApplied &&
    signal.logicVoltageV > caps.logicMaxV + LOGIC_OVER_VOLT_TOLERANCE_V
  );
}

export function computeLdoPeakMa(
  config: HardwareProjectConfig,
  caps: BoardCapabilities,
): number {
  const railSum = config.signals
    .filter((signal) => signal.powerRail === '3V3_LDO')
    .reduce((sum, signal) => sum + signal.peakCurrentMa, 0);
  const wifiPeak = config.wifiEnabled ? caps.wifiTxPeakMa : 0;
  return railSum + wifiPeak;
}

const SEVERITY: Record<ConflictType, PinConflictItem['severity']> = {
  FLASH_PIN_FORBIDDEN: 'critical',
  INPUT_ONLY_OUTPUT: 'critical',
  STRAPPING_PIN: 'critical',
  WIFI_ADC2_CONFLICT: 'error',
  VOLTAGE_5V_BURN: 'critical',
  PIN_DUPLICATE: 'critical',
  PWM_TIMER_FREQ_COLLISION: 'error',
  LDO_OVERCURRENT: 'critical',
};

function makeItem(
  conflictType: ConflictType,
  signalIds: string[],
  pins: number[],
  message: string,
  suggestion: string,
): PinConflictItem {
  return {
    conflictType,
    severity: SEVERITY[conflictType],
    signalIds,
    pins,
    message,
    suggestion,
  };
}

function sortConflicts(items: PinConflictItem[]): PinConflictItem[] {
  return [...items].sort((a, b) => {
    const typeCmp = a.conflictType.localeCompare(b.conflictType);
    if (typeCmp !== 0) return typeCmp;
    const pinCmp = a.pins.join(',').localeCompare(b.pins.join(','));
    if (pinCmp !== 0) return pinCmp;
    return a.signalIds.join(',').localeCompare(b.signalIds.join(','));
  });
}

/** 静态冲突检测器：覆盖 8 类 ESP32 硬件冲突 */
export function analyzePinConflicts(
  config: HardwareProjectConfig,
  caps: BoardCapabilities,
): PinConflictItem[] {
  const items: PinConflictItem[] = [];
  const flashForbidden = new Set(caps.flashForbiddenPins);
  const inputOnly = new Set(caps.inputOnlyPins);
  const strapping = new Set(Object.keys(caps.strappingPins).map((pin) => Number(pin)));
  const adc2 = new Set(caps.adc2Pins);

  for (const signal of config.signals) {
    const pin = signal.assignedPin;

    if (flashForbidden.has(pin)) {
      items.push(
        makeItem(
          'FLASH_PIN_FORBIDDEN',
          [signal.signalId],
          [pin],
          `${signal.signalId} (${signal.peripheral}) 占用 GPIO ${pin}：该引脚属于 ESP32 Flash SPI 禁区 [6..11]，上电将无法启动。`,
          `将 ${signal.macroName} 迁移到安全输出引脚（safeOutputPins）。`,
        ),
      );
    }

    if (inputOnly.has(pin) && OUTPUT_CAPABLE_MODES.has(signal.mode)) {
      items.push(
        makeItem(
          'INPUT_ONLY_OUTPUT',
          [signal.signalId],
          [pin],
          `${signal.signalId} (${signal.peripheral}) 以 ${signal.mode} 模式占用 GPIO ${pin}：GPIO 34/35/36/39 为只读输入引脚，无输出驱动电路。`,
          `将 ${signal.macroName} 迁移到支持输出的安全引脚。`,
        ),
      );
    }

    if (strapping.has(pin)) {
      items.push(
        makeItem(
          'STRAPPING_PIN',
          [signal.signalId],
          [pin],
          `${signal.signalId} (${signal.peripheral}) 占用 Strapping 引脚 GPIO ${pin}：${caps.strappingPins[String(pin)]}。`,
          `将 ${signal.macroName} 迁移出 Strapping 引脚集合 {0, 2, 12, 15}。`,
        ),
      );
    }

    if (config.wifiEnabled && signal.mode === 'ADC' && adc2.has(pin)) {
      items.push(
        makeItem(
          'WIFI_ADC2_CONFLICT',
          [signal.signalId],
          [pin],
          `${signal.signalId} (${signal.peripheral}) 使用 ADC2 引脚 GPIO ${pin}，但 Wi-Fi 已开启：ESP32 的 ADC2 与 Wi-Fi 射频共用，采样将随机失败。`,
          `将 ${signal.macroName} 迁移到 ADC1 引脚 [32, 33, 34, 35, 36, 39]。`,
        ),
      );
    }

    if (isLogicOverVoltage(signal, caps)) {
      items.push(
        makeItem(
          'VOLTAGE_5V_BURN',
          [signal.signalId],
          [pin],
          `${signal.signalId} (${signal.peripheral}) 逻辑电平 ${signal.logicVoltageV}V 超过 ESP32 GPIO 耐压 ${caps.logicMaxV}V，存在倒灌烧板风险。`,
          `为 ${signal.macroName} 增加电阻分压（如 1kΩ + 2kΩ）将电平降至 ${caps.logicMaxV}V。`,
        ),
      );
    }
  }

  // PIN_DUPLICATE：同一引脚被多个信号占用
  const byPin = new Map<number, PeripheralPinReq[]>();
  for (const signal of config.signals) {
    const list = byPin.get(signal.assignedPin) ?? [];
    list.push(signal);
    byPin.set(signal.assignedPin, list);
  }
  for (const [pin, signals] of [...byPin.entries()].sort((a, b) => a[0] - b[0])) {
    if (signals.length < 2) continue;
    items.push(
      makeItem(
        'PIN_DUPLICATE',
        signals.map((signal) => signal.signalId),
        [pin],
        `GPIO ${pin} 被多个信号重复占用：${signals.map((signal) => signal.signalId).join(', ')}。`,
        '为每个信号分配互不相同的物理引脚。',
      ),
    );
  }

  // PWM_TIMER_FREQ_COLLISION：同一 LEDC Timer 被不同频率的 PWM 信号共用
  const pwmByTimer = new Map<number, PeripheralPinReq[]>();
  for (const signal of config.signals) {
    if (signal.mode !== 'PWM' || signal.pwmTimer === null) continue;
    const list = pwmByTimer.get(signal.pwmTimer) ?? [];
    list.push(signal);
    pwmByTimer.set(signal.pwmTimer, list);
  }
  for (const [timer, signals] of [...pwmByTimer.entries()].sort((a, b) => a[0] - b[0])) {
    const freqs = new Set(signals.map((signal) => signal.pwmFreqHz ?? 0));
    if (freqs.size < 2) continue;
    items.push(
      makeItem(
        'PWM_TIMER_FREQ_COLLISION',
        signals.map((signal) => signal.signalId),
        signals.map((signal) => signal.assignedPin),
        `LEDC Timer ${timer} 同时承载多个不同频率的 PWM 信号：${signals
          .map((signal) => `${signal.signalId}=${signal.pwmFreqHz ?? 0}Hz`)
          .join(', ')}；同一 Timer 只能输出单一频率，频率会被覆盖。`,
        '为不同频率的 PWM 信号分配互不相同的 LEDC Timer（0..3）。',
      ),
    );
  }

  // LDO_OVERCURRENT：3.3V LDO 轨峰值电流（含 Wi-Fi TX 峰值）超过上限
  const ldoPeakMa = computeLdoPeakMa(config, caps);
  if (ldoPeakMa > caps.ldoSafeMa) {
    const ldoSignals = config.signals.filter((signal) => signal.powerRail === '3V3_LDO');
    items.push(
      makeItem(
        'LDO_OVERCURRENT',
        ldoSignals.map((signal) => signal.signalId),
        ldoSignals.map((signal) => signal.assignedPin),
        `3.3V LDO 轨峰值电流 ${ldoPeakMa.toFixed(1)} mA 超过安全上限 ${caps.ldoSafeMa.toFixed(1)} mA（信号合计 ${(
          ldoPeakMa - (config.wifiEnabled ? caps.wifiTxPeakMa : 0)
        ).toFixed(1)} mA${config.wifiEnabled ? ` + Wi-Fi TX ${caps.wifiTxPeakMa.toFixed(1)} mA` : ''}）。`,
        '将 peakCurrentMa >= 150 的大电流外设迁移到 EXT_5V 独立供电轨。',
      ),
    );
  }

  return sortConflicts(items);
}
