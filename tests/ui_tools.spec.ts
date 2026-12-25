import { describe, expect, it } from 'vitest';

import { loadPresetPayload } from '../src/core/esp32Analyzer';
import { reroutePins } from '../src/core/pinRerouter';
import {
  CODE_SAMPLES,
  analyzeGeneratedCode,
  buildClosureChecklist,
  buildCodePatch,
  buildFixedCode,
  buildGuardrailPrompt,
  canExportScan,
  describeCombinedConstraint,
  scanTodos,
} from '../src/ui/codeAnalyzer';
import { describePin } from '../src/ui/workbench';

const payload = loadPresetPayload();
const caps = payload.boardCapabilities;
const arduinoSample = CODE_SAMPLES.find((item) => item.id === 'arduino')!;
const micropythonSample = CODE_SAMPLES.find((item) => item.id === 'micropython')!;

describe('源码分析与候选导出', () => {
  it.each([
    'const int LED = 16; const int RELAY = 16;\npinMode(LED, OUTPUT); pinMode(RELAY, OUTPUT); digitalWrite(LED, HIGH);',
    'from machine import Pin\nled = Pin(16, Pin.OUT)\nrelay = Pin(16, Pin.OUT)',
    'Servo first; Servo second;\nfirst.attach(16); second.attach(16);',
  ])('保留共用 GPIO 的独立信号，拒绝一对多改写：%s', source => {
    const scan = analyzeGeneratedCode(source, caps);
    expect(scan.signals).toHaveLength(2);
    expect(scan.conflicts.some(item => item.conflictType === 'PIN_DUPLICATE')).toBe(true);
    expect(canExportScan(scan)).toBe(false);
    expect(buildCodePatch(source, scan).empty).toBe(true);
    expect(buildFixedCode(source, scan)).toBe('');
  });

  it('合并同一引脚符号的重复调用，不替换无关数值、注释或字符串', () => {
    const source = 'const int LED = 6;\npinMode(LED, OUTPUT); digitalWrite(LED, HIGH);\ndelay(6); // GPIO 6\nSerial.print("pinMode(6, OUTPUT)");';
    const scan = analyzeGeneratedCode(source, caps);
    expect(scan.signals).toHaveLength(1);
    expect(canExportScan(scan)).toBe(true);
    expect(buildFixedCode(source, scan)).toContain(source.slice(source.indexOf('delay')));
    expect(buildCodePatch(source, scan).changedLines).toBe(1);
    expect(scanTodos(scan).join(' ')).toContain('手动改线');
  });

  it.each(['pins[i]', 'nextPin()', '99'])('部分信号未解析时不导出：%s', token => {
    const source = `pinMode(16, OUTPUT); digitalWrite(${token}, HIGH);`;
    const scan = analyzeGeneratedCode(source, caps);
    expect(scan.signals).toHaveLength(1);
    expect(scan.diagnostics.some(item => item.conflictType === null)).toBe(true);
    expect(canExportScan(scan)).toBe(false);
    expect(buildFixedCode(source, scan)).toBe('');
    expect(buildCodePatch(source, scan).empty).toBe(true);
  });

  it('修复后完整代码：原地替换危险引脚并附带分压/外接供电注释', () => {
    const scan = analyzeGeneratedCode(arduinoSample.code, caps);
    const fixed = buildFixedCode(arduinoSample.code, scan);

    expect(fixed).toContain('PinConflict 候选代码 · 未经实物验证');
    expect(fixed).toContain('外接供电');
    expect(fixed).toMatch(/const int RELAY_PIN = (?!6\b)\d+;/);
    expect(fixed).toMatch(/const int OLED_SDA = (?!12\b)\d+;/);
    expect(fixed).toContain('#include <WiFi.h>');
    expect(fixed.split('\n').length).toBeGreaterThan(arduinoSample.code.split('\n').length);
  });

  it('修复后完整代码：MicroPython 使用 # 注释并保持 Python 语法', () => {
    const scan = analyzeGeneratedCode(micropythonSample.code, caps);
    const fixed = buildFixedCode(micropythonSample.code, scan);

    expect(fixed).toContain('# ===== PinConflict 候选代码 · 未经实物验证');
    expect(fixed).toMatch(/relay = Pin\((?!6\b)\d+, Pin\.OUT\)/);
    expect(fixed).toContain('import network');
  });

  it('AI 硬件护栏 Prompt：锁定合法解 GPIO 并列出全部禁用规则', () => {
    const preset = payload.presets[0];
    const result = reroutePins(preset, caps);
    const prompt = buildGuardrailPrompt(result, caps);

    expect(prompt).toContain('# ESP32 硬件护栏约束');
    expect(prompt).toContain('已锁定引脚分配');
    for (const signal of result.reroutedConfig.signals) {
      expect(prompt).toContain(signal.macroName);
      expect(prompt).toContain(`GPIO ${signal.assignedPin}`);
    }
    expect(prompt).toContain('Flash SPI 禁区');
    expect(prompt).toContain('GPIO 6, 7, 8, 9, 10, 11');
    expect(prompt).toContain('Strapping 启动引脚');
    expect(prompt).toContain('只读输入引脚');
    expect(prompt).toContain('Wi-Fi 与 ADC2');
    expect(prompt).toContain('供电能力');
    expect(prompt).toContain('PWM Timer');
  });

  it('闭环最后一步清单：逐项区分求解器已处理与待实物核对', () => {
    const scan = analyzeGeneratedCode(arduinoSample.code, caps);
    const items = buildClosureChecklist(scan);
    const byKey = new Map(items.map((item) => [item.key, item]));

    expect(byKey.get('pin-solve')?.handled).toBe('solver');
    expect(byKey.get('pin-solve')?.handledLabel).toBe('求解器已处理');
    expect(byKey.get('code-rewrite')?.handled).toBe('solver');
    expect(byKey.get('rewire')?.handled).toBe('manual');
    expect(byKey.get('rewire')?.detail).toContain('GPIO');
    expect(byKey.get('pwm-timer')?.handled).toBe('manual');
    expect(byKey.get('pwm-timer')?.detail).toContain('Timer');
    expect(byKey.get('power-level')?.handled).toBe('manual');
    expect(byKey.get('power-level')?.detail).toContain('共地');
    expect(byKey.get('power-on')?.handledLabel).toBe('待实物核对');
    expect(items.every((item) => item.handledLabel === '求解器已处理' || item.handledLabel === '待实物核对')).toBe(true);
  });

  it('组合约束解释：异频 PWM 必须占用不同 LEDC Timer', () => {
    const preset = payload.presets.find((item) => item.presetId === 'preset_3') ?? payload.presets[2];
    const result = reroutePins(preset, caps);
    const note = describeCombinedConstraint(result, caps);

    expect(note).toContain('异频 PWM 隔离');
    expect(note).toContain('LEDC Timer');
    const timerValues = result.reroutedConfig.signals
      .filter((signal) => signal.mode === 'PWM')
      .map((signal) => signal.pwmTimer);
    const freqs = new Set(result.reroutedConfig.signals.filter((signal) => signal.mode === 'PWM').map((signal) => signal.pwmFreqHz));
    expect(freqs.size).toBeGreaterThan(1);
    expect(new Set(timerValues).size).toBe(freqs.size);
  });

  it('组合约束解释：Wi-Fi 下 ADC 只能落 ADC1', () => {
    const preset = payload.presets[0];
    const result = reroutePins(preset, caps);
    const note = describeCombinedConstraint(result, caps);

    expect(note).toContain('组合约束');
    expect(note).toContain('ADC1');
    expect(note).toContain('ADC2');
    expect(note).toContain('GPIO 互不重复');
  });

  it('术语先说后果：MTDI / ADC2 的提示先给后果再保留英文技术详情', () => {
    const strap12 = describePin(12, caps);
    expect(strap12.risk).toContain('可能导致无法启动');
    expect(strap12.risk).toContain('MTDI');

    const adc2Pin = caps.adc2Pins.find(
      (pin) =>
        !(String(pin) in caps.strappingPins) &&
        !caps.flashForbiddenPins.includes(pin) &&
        !caps.inputOnlyPins.includes(pin),
    )!;
    const adc2 = describePin(adc2Pin, caps);
    expect(adc2.risk).toContain('开启 Wi-Fi 后可能读不到传感器');
    expect(adc2.risk).toContain('ADC2');
  });

  it('人话避坑提示：按能力矩阵分级并给出风险文案', () => {
    const flash = describePin(6, caps);
    expect(flash.grade).toBe('red');
    expect(flash.risk).toContain('Flash SPI');

    const inputOnly = describePin(34, caps);
    expect(inputOnly.grade).toBe('amber');
    expect(inputOnly.risk).toContain('只读输入');

    const safe = describePin(16, caps);
    expect(safe.grade).toBe('green');
    expect(safe.tags).toContain('推荐输出');
  });
});
