import type {
  BoardCapabilities,
  HardwareProjectConfig,
  PeripheralPinReq,
  PinMode,
  PowerRail,
} from '../types/pinConflict';

export const KNOWN_PIN_MODES: readonly PinMode[] = [
  'PWM',
  'OUTPUT',
  'INPUT',
  'ADC',
  'I2C_SDA',
  'I2C_SCL',
];

export const KNOWN_POWER_RAILS: readonly PowerRail[] = ['3V3_LDO', 'EXT_5V'];

const MIN_PIN = 0;
const MAX_PIN = 39;
const MIN_PWM_TIMER = 0;
const MAX_PWM_TIMER = 3;

export interface CustomBomValidationError {
  path: string;
  message: string;
}

export interface CustomBomImportSuccess {
  ok: true;
  config: HardwareProjectConfig;
  capabilities: BoardCapabilities;
  capabilitiesOverridden: boolean;
}

export interface CustomBomImportFailure {
  ok: false;
  errors: CustomBomValidationError[];
}

export type CustomBomImportResult = CustomBomImportSuccess | CustomBomImportFailure;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function isIntegerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function formatValue(value: unknown): string {
  if (value === undefined) return 'undefined';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function cloneCaps(caps: BoardCapabilities): BoardCapabilities {
  return {
    ...caps,
    flashForbiddenPins: [...caps.flashForbiddenPins],
    inputOnlyPins: [...caps.inputOnlyPins],
    strappingPins: { ...caps.strappingPins },
    adc1Pins: [...caps.adc1Pins],
    adc2Pins: [...caps.adc2Pins],
    safeOutputPins: [...caps.safeOutputPins],
  };
}

const PIN_LIST_FIELDS = [
  'flashForbiddenPins',
  'inputOnlyPins',
  'adc1Pins',
  'adc2Pins',
  'safeOutputPins',
] as const;

function validatePinList(
  value: unknown,
  path: string,
  errors: CustomBomValidationError[],
): number[] | null {
  if (!Array.isArray(value)) {
    errors.push({ path, message: '引脚列表必须是数组' });
    return null;
  }
  const seen = new Map<number, number>();
  let valid = true;
  value.forEach((pin, index) => {
    const itemPath = `${path}[${index}]`;
    if (!isIntegerInRange(pin, MIN_PIN, MAX_PIN)) {
      errors.push({
        path: itemPath,
        message: `引脚必须是 ${MIN_PIN}–${MAX_PIN} 的整数（当前值：${formatValue(pin)}）`,
      });
      valid = false;
      return;
    }
    if (seen.has(pin)) {
      errors.push({
        path: itemPath,
        message: `引脚 ${pin} 与 ${path}[${seen.get(pin)}] 重复`,
      });
      valid = false;
      return;
    }
    seen.set(pin, index);
  });
  return valid ? [...(value as number[])] : null;
}

function validateAndMergeCapabilities(
  raw: unknown,
  base: BoardCapabilities,
  errors: CustomBomValidationError[],
): BoardCapabilities {
  const merged = cloneCaps(base);
  if (!isPlainObject(raw)) {
    errors.push({ path: 'boardCapabilities', message: 'boardCapabilities 必须是对象' });
    return merged;
  }

  if (raw.board !== undefined) {
    if (!isNonEmptyString(raw.board)) {
      errors.push({ path: 'boardCapabilities.board', message: 'board 必须是非空字符串' });
    } else {
      merged.board = raw.board;
    }
  }

  if (raw.ldoSafeMa !== undefined) {
    if (!isFiniteNumber(raw.ldoSafeMa) || raw.ldoSafeMa < 0) {
      errors.push({ path: 'boardCapabilities.ldoSafeMa', message: 'ldoSafeMa 必须是 >= 0 的数值' });
    } else {
      merged.ldoSafeMa = raw.ldoSafeMa;
    }
  }

  if (raw.wifiTxPeakMa !== undefined) {
    if (!isFiniteNumber(raw.wifiTxPeakMa) || raw.wifiTxPeakMa < 0) {
      errors.push({
        path: 'boardCapabilities.wifiTxPeakMa',
        message: 'wifiTxPeakMa 必须是 >= 0 的数值',
      });
    } else {
      merged.wifiTxPeakMa = raw.wifiTxPeakMa;
    }
  }

  if (raw.logicMaxV !== undefined) {
    if (!isFiniteNumber(raw.logicMaxV) || raw.logicMaxV <= 0) {
      errors.push({ path: 'boardCapabilities.logicMaxV', message: 'logicMaxV 必须是大于 0 的数值' });
    } else {
      merged.logicMaxV = raw.logicMaxV;
    }
  }

  for (const field of PIN_LIST_FIELDS) {
    if (raw[field] === undefined) continue;
    const pins = validatePinList(raw[field], `boardCapabilities.${field}`, errors);
    if (pins !== null) {
      merged[field] = pins;
    }
  }

  if (raw.strappingPins !== undefined) {
    if (!isPlainObject(raw.strappingPins)) {
      errors.push({ path: 'boardCapabilities.strappingPins', message: 'strappingPins 必须是对象' });
    } else {
      const strapping: Record<string, string> = {};
      for (const [key, description] of Object.entries(raw.strappingPins)) {
        const keyPath = `boardCapabilities.strappingPins.${key}`;
        if (!/^\d+$/.test(key) || !isIntegerInRange(Number(key), MIN_PIN, MAX_PIN)) {
          errors.push({
            path: keyPath,
            message: `strappingPins 的键必须是 ${MIN_PIN}–${MAX_PIN} 的引脚编号（当前：${key}）`,
          });
          continue;
        }
        if (!isNonEmptyString(description)) {
          errors.push({ path: keyPath, message: 'strappingPins 的描述必须是非空字符串' });
          continue;
        }
        strapping[key] = description;
      }
      merged.strappingPins = strapping;
    }
  }

  return merged;
}

/**
 * 严格校验自定义硬件清单（单个预设对象 + 可选 boardCapabilities 覆盖）。
 * 任何一条校验失败都返回全部字段级错误并整体拒绝，不做部分导入或静默修正。
 */
export function parseCustomBom(
  rawText: string,
  baseCaps: BoardCapabilities,
): CustomBomImportResult {
  if (typeof rawText !== 'string' || rawText.trim().length === 0) {
    return {
      ok: false,
      errors: [{ path: '(root)', message: '输入为空：请选择 JSON 文件或粘贴自定义硬件清单' }],
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch (error) {
    return {
      ok: false,
      errors: [
        {
          path: '(root)',
          message: `不是合法的 JSON：${error instanceof Error ? error.message : String(error)}`,
        },
      ],
    };
  }

  if (!isPlainObject(parsed)) {
    return {
      ok: false,
      errors: [{ path: '(root)', message: '根节点必须是单个预设对象（{...}）' }],
    };
  }

  const errors: CustomBomValidationError[] = [];
  const root = parsed;

  if (!isNonEmptyString(root.presetId)) {
    errors.push({ path: 'presetId', message: 'presetId 必须是非空字符串' });
  }
  if (!isNonEmptyString(root.name)) {
    errors.push({ path: 'name', message: 'name 必须是非空字符串' });
  }
  if (typeof root.wifiEnabled !== 'boolean') {
    errors.push({ path: 'wifiEnabled', message: 'wifiEnabled 必须是布尔值 true / false' });
  }

  let capabilities = cloneCaps(baseCaps);
  let capabilitiesOverridden = false;
  if (root.boardCapabilities !== undefined) {
    capabilitiesOverridden = true;
    capabilities = validateAndMergeCapabilities(root.boardCapabilities, baseCaps, errors);
  }

  if (!Array.isArray(root.signals)) {
    errors.push({
      path: 'signals',
      message:
        root.signals === undefined
          ? '缺少 signals 字段：仅提供能力矩阵无法导入，必须包含信号清单数组'
          : 'signals 必须是数组',
    });
  } else {
    const seenSignalIds = new Map<string, number>();
    const seenMacroNames = new Map<string, number>();

    root.signals.forEach((item, index) => {
      const basePath = `signals[${index}]`;
      if (!isPlainObject(item)) {
        errors.push({ path: basePath, message: '信号必须是对象' });
        return;
      }
      const signal = item;

      if (!isNonEmptyString(signal.signalId)) {
        errors.push({ path: `${basePath}.signalId`, message: 'signalId 必须是非空字符串' });
      } else if (seenSignalIds.has(signal.signalId)) {
        errors.push({
          path: `${basePath}.signalId`,
          message: `signalId "${signal.signalId}" 与 signals[${seenSignalIds.get(signal.signalId)}] 重复`,
        });
      } else {
        seenSignalIds.set(signal.signalId, index);
      }

      if (!isNonEmptyString(signal.macroName)) {
        errors.push({ path: `${basePath}.macroName`, message: 'macroName 必须是非空字符串' });
      } else if (seenMacroNames.has(signal.macroName)) {
        errors.push({
          path: `${basePath}.macroName`,
          message: `macroName "${signal.macroName}" 与 signals[${seenMacroNames.get(signal.macroName)}] 重复`,
        });
      } else {
        seenMacroNames.set(signal.macroName, index);
      }

      if (!isNonEmptyString(signal.peripheral)) {
        errors.push({ path: `${basePath}.peripheral`, message: 'peripheral 必须是非空字符串' });
      }

      let mode: PinMode | null = null;
      if (
        typeof signal.mode !== 'string' ||
        !KNOWN_PIN_MODES.includes(signal.mode as PinMode)
      ) {
        errors.push({
          path: `${basePath}.mode`,
          message: `mode 必须是已知枚举值之一：${KNOWN_PIN_MODES.join(' / ')}`,
        });
      } else {
        mode = signal.mode as PinMode;
      }

      if (!isIntegerInRange(signal.assignedPin, MIN_PIN, MAX_PIN)) {
        errors.push({
          path: `${basePath}.assignedPin`,
          message: `assignedPin 必须是 ${MIN_PIN}–${MAX_PIN} 的整数（当前值：${formatValue(signal.assignedPin)}）`,
        });
      }

      if (mode === 'PWM') {
        if (!isFiniteNumber(signal.pwmFreqHz) || signal.pwmFreqHz <= 0) {
          errors.push({
            path: `${basePath}.pwmFreqHz`,
            message: 'PWM 模式必须提供大于 0 的数值 pwmFreqHz',
          });
        }
        if (!isIntegerInRange(signal.pwmTimer, MIN_PWM_TIMER, MAX_PWM_TIMER)) {
          errors.push({
            path: `${basePath}.pwmTimer`,
            message: `PWM 模式必须提供 ${MIN_PWM_TIMER}–${MAX_PWM_TIMER} 的整数 pwmTimer（LEDC Timer）`,
          });
        }
      } else if (mode !== null) {
        if (signal.pwmFreqHz !== null && signal.pwmFreqHz !== undefined) {
          errors.push({
            path: `${basePath}.pwmFreqHz`,
            message: `非 PWM 模式（${mode}）的 pwmFreqHz 必须为 null`,
          });
        }
        if (signal.pwmTimer !== null && signal.pwmTimer !== undefined) {
          errors.push({
            path: `${basePath}.pwmTimer`,
            message: `非 PWM 模式（${mode}）的 pwmTimer 必须为 null`,
          });
        }
      }

      if (!isFiniteNumber(signal.logicVoltageV) || signal.logicVoltageV <= 0) {
        errors.push({
          path: `${basePath}.logicVoltageV`,
          message: 'logicVoltageV 必须是大于 0 的数值',
        });
      }

      if (
        typeof signal.powerRail !== 'string' ||
        !KNOWN_POWER_RAILS.includes(signal.powerRail as PowerRail)
      ) {
        errors.push({
          path: `${basePath}.powerRail`,
          message: `powerRail 必须是已知枚举值之一：${KNOWN_POWER_RAILS.join(' / ')}`,
        });
      }

      if (!isFiniteNumber(signal.peakCurrentMa) || signal.peakCurrentMa < 0) {
        errors.push({
          path: `${basePath}.peakCurrentMa`,
          message: 'peakCurrentMa 必须是 >= 0 的数值',
        });
      }

      if (
        signal.voltageDividerApplied !== undefined &&
        typeof signal.voltageDividerApplied !== 'boolean'
      ) {
        errors.push({
          path: `${basePath}.voltageDividerApplied`,
          message: 'voltageDividerApplied 必须是布尔值',
        });
      }
    });
  }

  if (errors.length > 0) {
    return { ok: false, errors };
  }

  const rawSignals = root.signals as Record<string, unknown>[];
  const signals: PeripheralPinReq[] = rawSignals.map((signal) => {
    const req: PeripheralPinReq = {
      signalId: signal.signalId as string,
      macroName: signal.macroName as string,
      peripheral: signal.peripheral as string,
      mode: signal.mode as PinMode,
      assignedPin: signal.assignedPin as number,
      pwmFreqHz: (signal.pwmFreqHz ?? null) as number | null,
      pwmTimer: (signal.pwmTimer ?? null) as number | null,
      logicVoltageV: signal.logicVoltageV as number,
      powerRail: signal.powerRail as PowerRail,
      peakCurrentMa: signal.peakCurrentMa as number,
    };
    if (typeof signal.voltageDividerApplied === 'boolean') {
      req.voltageDividerApplied = signal.voltageDividerApplied;
    }
    return req;
  });

  const config: HardwareProjectConfig = {
    presetId: root.presetId as string,
    name: root.name as string,
    wifiEnabled: root.wifiEnabled as boolean,
    signals,
  };

  return {
    ok: true,
    config,
    capabilities,
    capabilitiesOverridden,
  };
}
