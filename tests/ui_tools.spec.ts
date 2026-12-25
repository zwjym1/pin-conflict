import { describe, expect, it } from 'vitest';

import { loadPresetPayload } from '../src/core/esp32Analyzer';
import { reroutePins } from '../src/core/pinRerouter';
import {
  CODE_SAMPLES,
  analyzeGeneratedCode,
  buildFixedCode,
  buildGuardrailPrompt,
} from '../src/ui/codeAnalyzer';
import { describePin } from '../src/ui/workbench';

const payload = loadPresetPayload();
const caps = payload.boardCapabilities;
const arduinoSample = CODE_SAMPLES.find((item) => item.id === 'arduino')!;
const micropythonSample = CODE_SAMPLES.find((item) => item.id === 'micropython')!;

describe('Sprint 1 UI 导出工具函数', () => {
  it('修复后完整代码：原地替换危险引脚并附带分压/外接供电注释', () => {
    const scan = analyzeGeneratedCode(arduinoSample.code, caps);
    const fixed = buildFixedCode(arduinoSample.code, scan);

    expect(fixed).toContain('PinConflict 安全修复版');
    expect(fixed).toContain('外接供电');
    expect(fixed).toMatch(/const int RELAY_PIN = (?!6\b)\d+;/);
    expect(fixed).toMatch(/const int OLED_SDA = (?!12\b)\d+;/);
    expect(fixed).toContain('#include <WiFi.h>');
    expect(fixed.split('\n').length).toBeGreaterThan(arduinoSample.code.split('\n').length);
  });

  it('修复后完整代码：MicroPython 使用 # 注释并保持 Python 语法', () => {
    const scan = analyzeGeneratedCode(micropythonSample.code, caps);
    const fixed = buildFixedCode(micropythonSample.code, scan);

    expect(fixed).toContain('# ===== PinConflict 安全修复版');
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
