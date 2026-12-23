import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

import { parseCustomBom } from '../src/core/customBomImport';
import { loadPresetPayload } from '../src/core/esp32Analyzer';
import { reroutePins } from '../src/core/pinRerouter';
import type { BoardCapabilities } from '../src/types/pinConflict';

const payload = loadPresetPayload();
const baseCaps: BoardCapabilities = payload.boardCapabilities;

type SignalJson = Record<string, unknown>;

function validSignal(overrides: SignalJson = {}): SignalJson {
  return {
    signalId: 'LED_OUT',
    macroName: 'PIN_LED_OUT',
    peripheral: 'Status_LED',
    mode: 'OUTPUT',
    assignedPin: 18,
    pwmFreqHz: null,
    pwmTimer: null,
    logicVoltageV: 3.3,
    powerRail: 'EXT_5V',
    peakCurrentMa: 10,
    ...overrides,
  };
}

function makePresetJson(overrides: Record<string, unknown> = {}): string {
  return JSON.stringify({
    presetId: 'custom_test',
    name: '自定义测试配置',
    wifiEnabled: false,
    signals: [validSignal()],
    ...overrides,
  });
}

function errorPaths(raw: string): string[] {
  const result = parseCustomBom(raw, baseCaps);
  expect(result.ok).toBe(false);
  return result.ok ? [] : result.errors.map((error) => error.path);
}

describe('PinConflict 自定义硬件清单导入', () => {
  it('1) 示例自定义清单通过校验、合并能力矩阵覆盖并完成检测与重路由', () => {
    const samplePath = fileURLToPath(
      new URL('../docs/sample-custom-bom.json', import.meta.url),
    );
    const raw = fs.readFileSync(samplePath, 'utf-8');
    const parsed = parseCustomBom(raw, baseCaps);
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    expect(parsed.capabilitiesOverridden).toBe(true);
    expect(parsed.capabilities.board).toBe('ESP32_CUSTOM_ENV_NODE');
    expect(parsed.capabilities.ldoSafeMa).toBe(480);
    // 未覆盖的字段沿用内置能力矩阵
    expect(parsed.capabilities.flashForbiddenPins).toEqual(baseCaps.flashForbiddenPins);
    expect(parsed.capabilities.adc1Pins).toEqual(baseCaps.adc1Pins);
    expect(parsed.config.signals).toHaveLength(6);

    const result = reroutePins(parsed.config, parsed.capabilities);
    const conflictTypes = [...new Set(result.preConflicts.map((item) => item.conflictType))].sort();
    expect(conflictTypes).toEqual([
      'INPUT_ONLY_OUTPUT',
      'LDO_OVERCURRENT',
      'PWM_TIMER_FREQ_COLLISION',
      'STRAPPING_PIN',
      'VOLTAGE_5V_BURN',
      'WIFI_ADC2_CONFLICT',
    ]);
    expect(result.solved).toBe(true);
    expect(result.postConflicts).toHaveLength(0);
    expect(result.pinsHeader).toContain('#pragma once');
    expect(result.pinsHeader).toContain('#define PIN_CUSTOM_SERVO');
    expect(result.pinsHeader).toContain('#define PIN_CUSTOM_BUZZER');
    expect(result.pinsHeader).toContain('#define PIN_CUSTOM_SOIL_ADC');
  });

  it('2) 输入级边界：空文件 / 非 JSON / 根节点非对象 / 仅能力矩阵无信号', () => {
    const empty = parseCustomBom('', baseCaps);
    expect(empty.ok).toBe(false);
    if (!empty.ok) {
      expect(empty.errors[0].path).toBe('(root)');
      expect(empty.errors[0].message).toContain('输入为空');
    }

    const whitespace = parseCustomBom('   \n\t ', baseCaps);
    expect(whitespace.ok).toBe(false);
    if (!whitespace.ok) expect(whitespace.errors[0].message).toContain('输入为空');

    const notJson = parseCustomBom('{ presetId: broken', baseCaps);
    expect(notJson.ok).toBe(false);
    if (!notJson.ok) {
      expect(notJson.errors[0].path).toBe('(root)');
      expect(notJson.errors[0].message).toContain('JSON');
    }

    const arrayRoot = parseCustomBom('[]', baseCaps);
    expect(arrayRoot.ok).toBe(false);
    if (!arrayRoot.ok) expect(arrayRoot.errors[0].path).toBe('(root)');

    const capsOnly = parseCustomBom(
      JSON.stringify({ boardCapabilities: { board: 'ONLY_CAPS', ldoSafeMa: 300 } }),
      baseCaps,
    );
    expect(capsOnly.ok).toBe(false);
    if (!capsOnly.ok) {
      const signalsError = capsOnly.errors.find((error) => error.path === 'signals');
      expect(signalsError).toBeDefined();
      expect(signalsError!.message).toContain('缺少 signals');
    }

    const nonArraySignals = parseCustomBom(makePresetJson({ signals: {} }), baseCaps);
    expect(nonArraySignals.ok).toBe(false);
    if (!nonArraySignals.ok) {
      expect(nonArraySignals.errors.map((error) => error.path)).toContain('signals');
    }
  });

  it('3) 信号字段校验：ID/宏名唯一、引脚范围、mode 枚举、PWM 一致性、电流与供电轨', () => {
    const dupId = parseCustomBom(
      makePresetJson({
        signals: [
          validSignal({ signalId: 'SAME', macroName: 'PIN_A', assignedPin: 4 }),
          validSignal({ signalId: 'SAME', macroName: 'PIN_B', assignedPin: 13 }),
        ],
      }),
      baseCaps,
    );
    expect(dupId.ok).toBe(false);
    if (!dupId.ok) {
      const err = dupId.errors.find((item) => item.path === 'signals[1].signalId');
      expect(err).toBeDefined();
      expect(err!.message).toContain('重复');
    }

    const dupMacro = parseCustomBom(
      makePresetJson({
        signals: [
          validSignal({ signalId: 'A', macroName: 'PIN_DUP', assignedPin: 4 }),
          validSignal({ signalId: 'B', macroName: 'PIN_DUP', assignedPin: 13 }),
        ],
      }),
      baseCaps,
    );
    expect(dupMacro.ok).toBe(false);
    if (!dupMacro.ok) {
      const err = dupMacro.errors.find((item) => item.path === 'signals[1].macroName');
      expect(err).toBeDefined();
      expect(err!.message).toContain('重复');
    }

    expect(errorPaths(makePresetJson({ signals: [validSignal({ assignedPin: 40 })] }))).toContain(
      'signals[0].assignedPin',
    );
    expect(errorPaths(makePresetJson({ signals: [validSignal({ assignedPin: -1 })] }))).toContain(
      'signals[0].assignedPin',
    );
    expect(errorPaths(makePresetJson({ signals: [validSignal({ assignedPin: 3.5 })] }))).toContain(
      'signals[0].assignedPin',
    );
    expect(errorPaths(makePresetJson({ signals: [validSignal({ mode: 'DAC' })] }))).toContain(
      'signals[0].mode',
    );

    // PWM 必须提供合法频率与 Timer
    expect(
      errorPaths(
        makePresetJson({
          signals: [validSignal({ mode: 'PWM', pwmFreqHz: 1000, pwmTimer: null })],
        }),
      ),
    ).toContain('signals[0].pwmTimer');
    expect(
      errorPaths(
        makePresetJson({
          signals: [validSignal({ mode: 'PWM', pwmFreqHz: null, pwmTimer: 0 })],
        }),
      ),
    ).toContain('signals[0].pwmFreqHz');
    expect(
      errorPaths(
        makePresetJson({
          signals: [validSignal({ mode: 'PWM', pwmFreqHz: 0, pwmTimer: 0 })],
        }),
      ),
    ).toContain('signals[0].pwmFreqHz');
    expect(
      errorPaths(
        makePresetJson({
          signals: [validSignal({ mode: 'PWM', pwmFreqHz: 1000, pwmTimer: 4 })],
        }),
      ),
    ).toContain('signals[0].pwmTimer');

    // 非 PWM 不允许携带 Timer / 频率
    expect(
      errorPaths(
        makePresetJson({ signals: [validSignal({ mode: 'OUTPUT', pwmTimer: 0 })] }),
      ),
    ).toContain('signals[0].pwmTimer');
    expect(
      errorPaths(
        makePresetJson({ signals: [validSignal({ mode: 'ADC', pwmFreqHz: 50 })] }),
      ),
    ).toContain('signals[0].pwmFreqHz');

    expect(
      errorPaths(makePresetJson({ signals: [validSignal({ peakCurrentMa: -1 })] })),
    ).toContain('signals[0].peakCurrentMa');
    expect(
      errorPaths(makePresetJson({ signals: [validSignal({ powerRail: 'BATTERY_5V' })] })),
    ).toContain('signals[0].powerRail');
    expect(
      errorPaths(makePresetJson({ signals: [validSignal({ logicVoltageV: 0 })] })),
    ).toContain('signals[0].logicVoltageV');

    // 多条字段错误一次性全部返回，便于定位
    const multi = parseCustomBom(
      makePresetJson({
        signals: [
          validSignal({
            signalId: '',
            macroName: '',
            peripheral: '',
            assignedPin: 99,
            mode: 'UNKNOWN',
            powerRail: 'BAD',
            peakCurrentMa: -5,
          }),
        ],
      }),
      baseCaps,
    );
    expect(multi.ok).toBe(false);
    if (!multi.ok) {
      const paths = multi.errors.map((item) => item.path);
      expect(paths).toEqual(
        expect.arrayContaining([
          'signals[0].signalId',
          'signals[0].macroName',
          'signals[0].peripheral',
          'signals[0].assignedPin',
          'signals[0].mode',
          'signals[0].powerRail',
          'signals[0].peakCurrentMa',
        ]),
      );
    }
  });

  it('4) 能力矩阵覆盖校验：引脚列表越界/重复、strapping 键非法、数值字段类型', () => {
    expect(
      errorPaths(
        makePresetJson({
          boardCapabilities: { adc1Pins: [32, 40] },
        }),
      ),
    ).toContain('boardCapabilities.adc1Pins[1]');

    expect(
      errorPaths(
        makePresetJson({
          boardCapabilities: { safeOutputPins: [4, 4, 13] },
        }),
      ),
    ).toContain('boardCapabilities.safeOutputPins[1]');

    expect(
      errorPaths(
        makePresetJson({
          boardCapabilities: { flashForbiddenPins: '6,7' },
        }),
      ),
    ).toContain('boardCapabilities.flashForbiddenPins');

    expect(
      errorPaths(
        makePresetJson({
          boardCapabilities: { strappingPins: { '40': 'invalid pin' } },
        }),
      ),
    ).toContain('boardCapabilities.strappingPins.40');

    expect(
      errorPaths(
        makePresetJson({
          boardCapabilities: { strappingPins: { '0': '' } },
        }),
      ),
    ).toContain('boardCapabilities.strappingPins.0');

    expect(
      errorPaths(
        makePresetJson({
          boardCapabilities: { ldoSafeMa: -1, wifiTxPeakMa: -1, logicMaxV: 0 },
        }),
      ),
    ).toEqual(
      expect.arrayContaining([
        'boardCapabilities.ldoSafeMa',
        'boardCapabilities.wifiTxPeakMa',
        'boardCapabilities.logicMaxV',
      ]),
    );

    expect(errorPaths(makePresetJson({ boardCapabilities: [] }))).toContain(
      'boardCapabilities',
    );

    const validOverride = parseCustomBom(
      makePresetJson({
        boardCapabilities: {
          board: 'MY_BOARD',
          safeOutputPins: [4, 13, 14],
          strappingPins: { '0': 'boot' },
        },
      }),
      baseCaps,
    );
    expect(validOverride.ok).toBe(true);
    if (validOverride.ok) {
      expect(validOverride.capabilitiesOverridden).toBe(true);
      expect(validOverride.capabilities.board).toBe('MY_BOARD');
      expect(validOverride.capabilities.safeOutputPins).toEqual([4, 13, 14]);
      expect(validOverride.capabilities.strappingPins).toEqual({ '0': 'boot' });
      expect(validOverride.capabilities.adc1Pins).toEqual(baseCaps.adc1Pins);
    }
  });

  it('5) 空信号数组可导入并落入空状态；信号数超过引脚容量走无解而非校验报错', () => {
    const emptySignals = parseCustomBom(makePresetJson({ signals: [] }), baseCaps);
    expect(emptySignals.ok).toBe(true);
    if (emptySignals.ok) {
      expect(emptySignals.config.signals).toHaveLength(0);
      const emptyResult = reroutePins(emptySignals.config, emptySignals.capabilities);
      expect(emptyResult.solved).toBe(false);
      expect(emptyResult.unsat).toBeNull();
      expect(emptyResult.reroutedConfig.signals).toHaveLength(0);
      expect(emptyResult.preConflicts).toHaveLength(0);
    }

    const overflowSignals = Array.from({ length: 16 }, (_, index) =>
      validSignal({
        signalId: `OUT_${index}`,
        macroName: `PIN_OUT_${index}`,
        assignedPin: 4,
      }),
    );
    const overflow = parseCustomBom(
      makePresetJson({ signals: overflowSignals }),
      baseCaps,
    );
    expect(overflow.ok).toBe(true);
    if (!overflow.ok) return;

    const result = reroutePins(overflow.config, overflow.capabilities);
    expect(result.solved).toBe(false);
    expect(result.unsat).not.toBeNull();
    expect(result.unsat!.kind).toBe('PIN_CAPACITY');
    expect(result.unsat!.required).toBe(16);
    expect(result.unsat!.available).toBe(15);
    expect(result.reroutedConfig.signals).toHaveLength(0);
    expect(result.pinsHeader).toBe('');

    // 5 种不同频率 PWM 触发 Timer 容量无解
    const safePins = [4, 13, 14, 16, 17];
    const pwmOverflow = parseCustomBom(
      makePresetJson({
        signals: [1000, 2000, 3000, 4000, 5000].map((freq, index) =>
          validSignal({
            signalId: `PWM_${index}`,
            macroName: `PIN_PWM_${index}`,
            mode: 'PWM',
            assignedPin: safePins[index],
            pwmFreqHz: freq,
            pwmTimer: 0,
          }),
        ),
      }),
      baseCaps,
    );
    expect(pwmOverflow.ok).toBe(true);
    if (pwmOverflow.ok) {
      const timerResult = reroutePins(pwmOverflow.config, pwmOverflow.capabilities);
      expect(timerResult.solved).toBe(false);
      expect(timerResult.unsat!.kind).toBe('PWM_TIMER_CAPACITY');
      expect(timerResult.pinsHeader).toBe('');
    }
  });
});
