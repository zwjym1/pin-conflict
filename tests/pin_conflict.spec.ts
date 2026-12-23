import { describe, expect, it } from 'vitest';
import { analyzePinConflicts, loadPresetPayload } from '../src/core/esp32Analyzer';
import { reroutePins } from '../src/core/pinRerouter';

const payload = loadPresetPayload();
const caps = payload.boardCapabilities;

function getPreset(presetId: string) {
  const preset = payload.presets.find((item) => item.presetId === presetId);
  if (!preset) throw new Error(`Missing preset: ${presetId}`);
  return preset;
}

describe('PinConflict Session 1 deterministic kernel', () => {
  it('1) 预设 1 检出全部 5 类隐性冲突', () => {
    const conflicts = analyzePinConflicts(getPreset('preset_1'), caps);
    const types = [...new Set(conflicts.map((item) => item.conflictType))].sort();
    expect(types).toEqual([
      'INPUT_ONLY_OUTPUT',
      'LDO_OVERCURRENT',
      'STRAPPING_PIN',
      'VOLTAGE_5V_BURN',
      'WIFI_ADC2_CONFLICT',
    ]);
  });

  it('2) 预设 1 自动重路由后 postConflicts 为 0 且 solveMs < 50', () => {
    const result = reroutePins(getPreset('preset_1'), caps);
    expect(result.postConflicts).toHaveLength(0);
    expect(result.solved).toBe(true);
    expect(result.solveMs).toBeLessThan(50);
  });

  it('3) 全部 3 套预设开启 Wi-Fi 时 ADC 信号重路由后必落入 ADC1', () => {
    expect(caps.adc1Pins).toEqual([32, 33, 34, 35, 36, 39]);
    for (const preset of payload.presets) {
      expect(preset.wifiEnabled).toBe(true);
      const result = reroutePins(preset, caps);
      const adcSignals = result.reroutedConfig.signals.filter(
        (signal) => signal.mode === 'ADC',
      );
      expect(adcSignals.length).toBeGreaterThan(0);
      for (const signal of adcSignals) {
        expect(caps.adc1Pins).toContain(signal.assignedPin);
      }
    }
  });

  it('4) 预设 2 中 FAN_PWM (25kHz) 与 BUZZER_PWM (2kHz) 的 pwmTimer 严格不同', () => {
    const result = reroutePins(getPreset('preset_2'), caps);
    const fan = result.reroutedConfig.signals.find((signal) => signal.signalId === 'FAN_PWM');
    const buzzer = result.reroutedConfig.signals.find(
      (signal) => signal.signalId === 'BUZZER_PWM',
    );
    expect(fan).toBeDefined();
    expect(buzzer).toBeDefined();
    expect(fan!.pwmFreqHz).toBe(25000);
    expect(buzzer!.pwmFreqHz).toBe(2000);
    expect(fan!.pwmTimer).not.toBeNull();
    expect(buzzer!.pwmTimer).not.toBeNull();
    expect(fan!.pwmTimer).not.toBe(buzzer!.pwmTimer);
    expect(result.postConflicts).toHaveLength(0);
  });

  it('5) 预设 2 精准拦截 Flash 禁区 GPIO 6 (FLASH_PIN_FORBIDDEN)', () => {
    const conflicts = analyzePinConflicts(getPreset('preset_2'), caps);
    const flashConflicts = conflicts.filter(
      (item) => item.conflictType === 'FLASH_PIN_FORBIDDEN',
    );
    expect(flashConflicts).toHaveLength(1);
    expect(flashConflicts[0].pins).toEqual([6]);
    expect(flashConflicts[0].signalIds).toEqual(['RELAY_CTRL']);
  });

  it('6) 预设 1 的 pins.h 含 #pragma once 与合法 PIN_BOWL_WEIGHT 宏，且全部预设重路由后 0 冲突', () => {
    const preset1 = reroutePins(getPreset('preset_1'), caps);
    expect(preset1.pinsHeader).toContain('#pragma once');
    const match = preset1.pinsHeader.match(/^\s*#define\s+PIN_BOWL_WEIGHT\s+(\d+)\b/m);
    expect(match).not.toBeNull();
    const bowlPin = Number(match![1]);
    const bowlSignal = preset1.reroutedConfig.signals.find(
      (signal) => signal.signalId === 'BOWL_ADC',
    );
    expect(bowlSignal).toBeDefined();
    expect(bowlPin).toBe(bowlSignal!.assignedPin);
    expect(caps.adc1Pins).toContain(bowlPin);
    expect(caps.flashForbiddenPins).not.toContain(bowlPin);

    for (const preset of payload.presets) {
      const result = reroutePins(preset, caps);
      expect(result.postConflicts).toHaveLength(0);
      expect(result.solved).toBe(true);
    }
  });
});
