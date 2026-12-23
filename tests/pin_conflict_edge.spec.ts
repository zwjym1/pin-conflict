import { describe, expect, it } from 'vitest';

import { compileHardwareBomLocal } from '../src/ai/bomCompiler';
import { loadPresetPayload } from '../src/core/esp32Analyzer';
import { reroutePins } from '../src/core/pinRerouter';
import type { HardwareProjectConfig, PeripheralPinReq } from '../src/types/pinConflict';

const payload = loadPresetPayload();
const caps = payload.boardCapabilities;

const SAFE_OUTPUT_PINS = [4, 13, 14, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33];

function makeSignal(
  overrides: Partial<PeripheralPinReq> & Pick<PeripheralPinReq, 'signalId' | 'assignedPin'>,
): PeripheralPinReq {
  return {
    macroName: `PIN_${overrides.signalId.toUpperCase()}`,
    peripheral: 'TestDevice',
    mode: 'OUTPUT',
    pwmFreqHz: null,
    pwmTimer: null,
    logicVoltageV: 3.3,
    powerRail: 'EXT_5V',
    peakCurrentMa: 10,
    ...overrides,
  };
}

function makeConfig(signals: PeripheralPinReq[], wifiEnabled = false): HardwareProjectConfig {
  return { presetId: 'edge', name: 'Edge Case', wifiEnabled, signals };
}

describe('PinConflict edge & failure handling', () => {
  it('1) 16 条输出信号超过 15 个安全输出引脚：明确返回无可行解并列出冲突集，不产生非法引脚', () => {
    const signals = Array.from({ length: 16 }, (_, index) =>
      makeSignal({
        signalId: `OUT_${index}`,
        macroName: `PIN_OUT_${index}`,
        assignedPin: 4,
      }),
    );
    const result = reroutePins(makeConfig(signals), caps);

    expect(result.solved).toBe(false);
    expect(result.unsat).not.toBeNull();
    expect(result.unsat!.kind).toBe('PIN_CAPACITY');
    expect(result.unsat!.required).toBe(16);
    expect(result.unsat!.available).toBe(15);
    expect(result.unsat!.signalIds).toHaveLength(16);
    expect(result.unsat!.constraintIds).toHaveLength(120);
    expect(result.unsat!.constraintIds.every((id) => id.startsWith('alldiff:'))).toBe(true);
    expect(result.unsat!.message).toContain('16 条信号');
    expect(result.unsat!.message).toContain('15 个');

    // 不返回部分解或原始非法引脚
    expect(result.reroutedConfig.signals).toHaveLength(0);
    expect(result.pinAssignments).toEqual({});
    expect(result.macroAssignments).toEqual({});
    expect(result.pinsHeader).toBe('');
    expect(result.musConstraintIds).toEqual(result.unsat!.constraintIds);
    expect(result.solveMs).toBeLessThan(500);
  });

  it('2) 7 条 ADC 信号在 Wi-Fi 下争抢 6 个 ADC1 引脚：返回容量无解并定位冲突子集', () => {
    const signals = Array.from({ length: 7 }, (_, index) =>
      makeSignal({
        signalId: `ADC_${index}`,
        macroName: `PIN_ADC_${index}`,
        mode: 'ADC',
        assignedPin: 32,
      }),
    );
    const result = reroutePins(makeConfig(signals, true), caps);

    expect(result.solved).toBe(false);
    expect(result.unsat!.kind).toBe('PIN_CAPACITY');
    expect(result.unsat!.required).toBe(7);
    expect(result.unsat!.available).toBe(6);
    expect(result.unsat!.signalIds).toEqual(signals.map((signal) => signal.signalId));
    expect(result.unsat!.message).toContain('ADC');
    expect(result.unsat!.message).toContain('GPIO 32');
  });

  it('3) 5 种不同频率 PWM 超过 4 个 LEDC Timer：返回 Timer 容量无解；4 种频率可解', () => {
    const makePwm = (freqs: number[]) =>
      makeConfig(
        freqs.map((freq, index) =>
          makeSignal({
            signalId: `PWM_${index}`,
            macroName: `PIN_PWM_${index}`,
            mode: 'PWM',
            assignedPin: SAFE_OUTPUT_PINS[index],
            pwmFreqHz: freq,
            pwmTimer: 0,
          }),
        ),
      );

    const overflow = reroutePins(makePwm([1000, 2000, 3000, 4000, 5000]), caps);
    expect(overflow.solved).toBe(false);
    expect(overflow.unsat!.kind).toBe('PWM_TIMER_CAPACITY');
    expect(overflow.unsat!.required).toBe(5);
    expect(overflow.unsat!.available).toBe(4);
    expect(overflow.unsat!.signalIds).toHaveLength(5);
    expect(overflow.unsat!.constraintIds).toHaveLength(10);
    expect(overflow.unsat!.constraintIds.every((id) => id.startsWith('timer_isolation:'))).toBe(
      true,
    );
    expect(overflow.reroutedConfig.signals).toHaveLength(0);
    expect(overflow.pinsHeader).toBe('');

    const feasible = reroutePins(makePwm([1000, 2000, 3000, 4000]), caps);
    expect(feasible.solved).toBe(true);
    expect(feasible.unsat).toBeNull();
    expect(feasible.postConflicts).toHaveLength(0);
    const timers = feasible.reroutedConfig.signals.map((signal) => signal.pwmTimer);
    expect(new Set(timers).size).toBe(4);
  });

  it('4) 单个信号边界：冲突引脚可重路由，安全引脚保持不变', () => {
    const conflicting = reroutePins(
      makeConfig([
        makeSignal({
          signalId: 'SERVO_PWM',
          macroName: 'PIN_SERVO_PWM',
          mode: 'PWM',
          assignedPin: 34,
          pwmFreqHz: 50,
          pwmTimer: 0,
        }),
      ]),
      caps,
    );
    expect(conflicting.preConflicts.map((item) => item.conflictType)).toContain(
      'INPUT_ONLY_OUTPUT',
    );
    expect(conflicting.solved).toBe(true);
    expect(conflicting.postConflicts).toHaveLength(0);
    expect(conflicting.unsat).toBeNull();
    const pin = conflicting.reroutedConfig.signals[0].assignedPin;
    expect(caps.safeOutputPins).toContain(pin);
    expect(caps.inputOnlyPins).not.toContain(pin);
    expect(conflicting.pinsHeader).toContain(`#define PIN_SERVO_PWM ${pin}`);

    const safe = reroutePins(
      makeConfig([makeSignal({ signalId: 'LED_OUT', macroName: 'PIN_LED_OUT', assignedPin: 18 })]),
      caps,
    );
    expect(safe.solved).toBe(true);
    expect(safe.postConflicts).toHaveLength(0);
    expect(safe.reroutedConfig.signals[0].assignedPin).toBe(18);
    expect(safe.pinsHeader).toContain('#define PIN_LED_OUT 18');
  });

  it('5) 恰好占满 15 个合法输出引脚：全部求解成功且引脚互异、无非法引脚', () => {
    const signals = Array.from({ length: SAFE_OUTPUT_PINS.length }, (_, index) =>
      makeSignal({
        signalId: `OUT_${index}`,
        macroName: `PIN_OUT_${index}`,
        assignedPin: 18,
      }),
    );
    const result = reroutePins(makeConfig(signals), caps);

    expect(result.solved).toBe(true);
    expect(result.unsat).toBeNull();
    expect(result.postConflicts).toHaveLength(0);
    const pins = result.reroutedConfig.signals
      .map((signal) => signal.assignedPin)
      .sort((a, b) => a - b);
    expect(pins).toEqual(SAFE_OUTPUT_PINS);
    expect(new Set(pins).size).toBe(15);
    for (const pin of pins) {
      expect(caps.flashForbiddenPins).not.toContain(pin);
      expect(caps.inputOnlyPins).not.toContain(pin);
      expect(Object.keys(caps.strappingPins).map(Number)).not.toContain(pin);
    }
    const defineLines = result.pinsHeader
      .split('\n')
      .filter((line) => /^#define PIN_OUT_\d+\s+\d+/.test(line));
    expect(defineLines).toHaveLength(15);
  });

  it('6) 全部 5V 逻辑输入信号均输出分压建议并写入 pins.h', () => {
    const signals = [
      makeSignal({
        signalId: 'ECHO_A',
        macroName: 'PIN_ECHO_A',
        mode: 'INPUT',
        assignedPin: 19,
        logicVoltageV: 5,
      }),
      makeSignal({
        signalId: 'ECHO_B',
        macroName: 'PIN_ECHO_B',
        mode: 'INPUT',
        assignedPin: 18,
        logicVoltageV: 5,
      }),
    ];
    const result = reroutePins(makeConfig(signals), caps);

    expect(result.preConflicts.filter((item) => item.conflictType === 'VOLTAGE_5V_BURN')).toHaveLength(2);
    expect(result.solved).toBe(true);
    expect(result.postConflicts).toHaveLength(0);
    expect(result.voltageDividerFixes).toHaveLength(2);
    for (const fix of result.voltageDividerFixes) {
      expect(fix.fromV).toBe(5);
      expect(fix.toV).toBe(3.3);
      expect(fix.suggestion).toContain(fix.macroName);
      expect(fix.suggestion).toContain('分压');
    }
    expect(result.pinsHeader).toContain('/* PIN_ECHO_A: 5V -> 3.3V */');
    expect(result.pinsHeader).toContain('/* PIN_ECHO_B: 5V -> 3.3V */');
    expect((result.pinsHeader.match(/voltage_divider_applied/g) ?? []).length).toBe(2);
  });

  it('7) pins.h 极端宏名：重复、空、数字开头/含空格均规范化为合法且唯一的 C 宏', () => {
    const signals = [
      makeSignal({ signalId: 'A', macroName: 'PIN_DUP', assignedPin: 4 }),
      makeSignal({ signalId: 'B', macroName: 'PIN_DUP', assignedPin: 13 }),
      makeSignal({ signalId: 'C', macroName: '', assignedPin: 14 }),
      makeSignal({ signalId: 'D', macroName: '9BAD NAME', assignedPin: 16 }),
    ];
    const result = reroutePins(makeConfig(signals), caps);

    expect(result.solved).toBe(true);
    expect(result.postConflicts).toHaveLength(0);
    expect(result.pinsHeader).toContain('#pragma once');
    const defineLines = result.pinsHeader
      .split('\n')
      .filter((line) => line.startsWith('#define '));
    expect(defineLines).toHaveLength(4);
    for (const line of defineLines) {
      expect(line).toMatch(/^#define [A-Za-z_][A-Za-z0-9_]* \d+\b/);
    }
    const macroNames = defineLines.map(
      (line) => line.match(/^#define ([A-Za-z_][A-Za-z0-9_]*) \d+/)![1],
    );
    expect(macroNames).toEqual(['PIN_DUP', 'PIN_DUP_2', 'PIN_SIGNAL_3', 'PIN_9BAD_NAME']);
    expect(new Set(macroNames).size).toBe(4);
    expect(Object.keys(result.macroAssignments)).toHaveLength(4);
    expect(result.reroutedConfig.signals.map((signal) => signal.macroName)).toEqual(macroNames);
  });

  it('8) 非法 BOM 输入：空文本 / 仅 ESP32 / 未知元件 / 重复声明 / 越界 GPIO', () => {
    const empty = compileHardwareBomLocal('');
    expect(empty.config.signals).toHaveLength(0);
    expect(empty.notes.join(' ')).toContain('输入为空');
    const emptyResult = reroutePins(empty.config, caps);
    expect(emptyResult.reroutedConfig.signals).toHaveLength(0);
    expect(emptyResult.solved).toBe(false);

    const esp32 = compileHardwareBomLocal('ESP32');
    expect(esp32.config.signals).toHaveLength(0);
    expect(esp32.notes.join(' ')).toContain('未匹配到已知外设');
    expect(esp32.notes.join(' ')).toContain('未识别到外设');

    const unknown = compileHardwareBomLocal('量子纠缠咖啡机 GPIO16');
    expect(unknown.config.signals).toHaveLength(0);
    expect(unknown.notes.join(' ')).toContain('未匹配到已知外设');

    const duplicated = compileHardwareBomLocal('风扇 PWM GPIO16，风扇 PWM GPIO17');
    expect(duplicated.config.signals).toHaveLength(2);
    expect(duplicated.config.signals.map((signal) => signal.signalId)).toEqual([
      'FAN_PWM',
      'FAN_PWM_2',
    ]);
    expect(duplicated.config.signals.map((signal) => signal.macroName)).toEqual([
      'PIN_COOLING_FAN',
      'PIN_COOLING_FAN_2',
    ]);
    const duplicatedResult = reroutePins(duplicated.config, caps);
    expect(duplicatedResult.solved).toBe(true);
    expect(duplicatedResult.postConflicts).toHaveLength(0);

    const outOfRange = compileHardwareBomLocal('风扇 PWM GPIO99');
    expect(outOfRange.config.signals).toHaveLength(0);
    expect(outOfRange.notes.join(' ')).toContain('GPIO 99');
    expect(outOfRange.notes.join(' ')).toContain('超出 ESP32 有效范围 0..39');
    expect(outOfRange.notes.join(' ')).toContain('已跳过该从句');
    expect(outOfRange.notes.join(' ')).not.toContain('抽取 GPIO');

    const hugePin = compileHardwareBomLocal('风扇 PWM GPIO100');
    expect(hugePin.config.signals).toHaveLength(0);
    expect(hugePin.notes.join(' ')).toContain('GPIO 100');

    const mixed = compileHardwareBomLocal('HC-SR04 超声波 GPIO18 GPIO99');
    expect(mixed.config.signals).toHaveLength(2);
    expect(mixed.config.signals[0].assignedPin).toBe(18);
    expect(mixed.config.signals[1].assignedPin).toBe(19);
    expect(mixed.notes.join(' ')).toContain('GPIO 99');
    expect(mixed.notes.join(' ')).toContain('超出 ESP32 有效范围 0..39');
  });
});
