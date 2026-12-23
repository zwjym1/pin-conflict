import { analyzePinConflicts } from '../core/esp32Analyzer';
import { reroutePins } from '../core/pinRerouter';
import type {
  BoardCapabilities,
  ConflictType,
  HardwareProjectConfig,
  PeripheralPinReq,
  PinConflictItem,
  PinMode,
  PinRerouteResult,
} from '../types/pinConflict';

/**
 * 零 Key 代码体检舱：纯本地正则/词法扫描 AI 生成的 Arduino C++ 或 MicroPython 代码，
 * 抽取引脚声明与 GPIO 调用语句，映射成内核输入（HardwareProjectConfig），
 * 再交给现有 analyzePinConflicts / reroutePins 判定，不依赖网络与任何外部服务。
 */

export type CodeLanguage = 'arduino' | 'micropython';

export interface CodeSignalMapping {
  signalId: string;
  macroName: string;
  peripheral: string;
  mode: PinMode;
  assignedPin: number;
  pwmFreqHz: number | null;
  pwmTimer: number | null;
  line: number;
  defineLine: number | null;
  snippet: string;
  origin: string;
  sourceToken: string | null;
}

export interface CodeDiagnostic {
  line: number;
  severity: 'critical' | 'error' | 'warning' | 'info';
  snippet: string;
  message: string;
  pin: number | null;
  conflictType: ConflictType | null;
  signalId: string | null;
}

export interface CodeScanResult {
  language: CodeLanguage;
  wifiEnabled: boolean;
  signals: CodeSignalMapping[];
  config: HardwareProjectConfig;
  conflicts: PinConflictItem[];
  reroute: PinRerouteResult;
  diagnostics: CodeDiagnostic[];
  notes: string[];
}

export interface PatchLine {
  type: 'file' | 'hunk' | 'ctx' | 'del' | 'add' | 'note';
  content: string;
}

export interface CodePatchResult {
  text: string;
  lines: PatchLine[];
  changedLines: number;
  empty: boolean;
}

const CONFLICT_LABELS: Record<ConflictType, string> = {
  FLASH_PIN_FORBIDDEN: 'Flash SPI 禁区',
  INPUT_ONLY_OUTPUT: '只读输入引脚被输出占用',
  STRAPPING_PIN: 'Strapping 启动引脚',
  WIFI_ADC2_CONFLICT: 'Wi-Fi 与 ADC2 冲突',
  VOLTAGE_5V_BURN: '5V 逻辑倒灌烧板',
  PIN_DUPLICATE: '引脚重复占用',
  PWM_TIMER_FREQ_COLLISION: 'PWM Timer 频率冲突',
  LDO_OVERCURRENT: '3.3V LDO 过流',
};

const MODE_PRIORITY: Record<PinMode, number> = {
  INPUT: 1,
  OUTPUT: 2,
  ADC: 3,
  PWM: 4,
  I2C_SDA: 5,
  I2C_SCL: 5,
};

interface SymbolInfo {
  name: string;
  pin: number;
  line: number;
}

interface Observation {
  pin: number;
  mode: PinMode;
  line: number;
  snippet: string;
  origin: string;
  peripheral: string;
  sourceToken: string | null;
  symbol: SymbolInfo | null;
  pwmFreqHz: number | null;
  pwmTimer: number | null;
}

function stripLineComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length - 1; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) inSingle = !inSingle;
    else if (ch === '"' && !inSingle) inDouble = !inDouble;
    else if (!inSingle && !inDouble && ch === '/' && line[i + 1] === '/') {
      return line.slice(0, i);
    }
  }
  return line;
}

function resolveToken(
  raw: string | undefined,
  symbols: Map<string, SymbolInfo>,
): { pin: number; symbol: SymbolInfo | null; token: string } | null {
  if (!raw) return null;
  const token = raw.trim().replace(/^\((.*)\)$/, '$1').trim();
  if (token.length === 0) return null;
  const numeric = token.match(/^(?:GPIO_NUM_)?(\d+)$/i);
  if (numeric) {
    const pin = Number(numeric[1]);
    const sym = symbols.get(token);
    return { pin, symbol: sym ?? null, token };
  }
  const sym = symbols.get(token);
  if (sym) return { pin: sym.pin, symbol: sym, token };
  return null;
}

function detectLanguage(code: string): CodeLanguage {
  const microPythonHints = /\bfrom\s+(?:machine|network|time)\s+import\b|\bimport\s+(?:machine|network)\b|\bPin\s*\(|\bWLAN\s*\(|\bPWM\s*\(/;
  const arduinoHints = /#include\s*[<"]|\bvoid\s+setup\s*\(|\bpinMode\s*\(|\bSerial\.begin\s*\(|\bWiFi\.begin\s*\(/;
  if (microPythonHints.test(code) && !arduinoHints.test(code)) return 'micropython';
  if (arduinoHints.test(code)) return 'arduino';
  if (microPythonHints.test(code)) return 'micropython';
  return 'arduino';
}

interface ScanContext {
  symbols: Map<string, SymbolInfo>;
  observations: Map<number, Observation[]>;
  ledcFreqByChannel: Map<number, number>;
  servoVars: Set<string>;
  parseDiagnostics: CodeDiagnostic[];
}

function addObservation(
  ctx: ScanContext,
  obs: Observation,
  lineCount: number,
  lineText: string,
  seenOutOfRange: Set<number>,
): void {
  if (!Number.isInteger(obs.pin) || obs.pin < 0 || obs.pin > 39) {
    if (!seenOutOfRange.has(obs.pin)) {
      seenOutOfRange.add(obs.pin);
      ctx.parseDiagnostics.push({
        line: obs.line,
        severity: 'warning',
        snippet: lineText.trim(),
        message: `代码第 ${obs.line} 行 → GPIO ${obs.pin} 超出 ESP32 有效范围 0–39，已跳过该引脚（共 ${lineCount} 行代码）`,
        pin: obs.pin,
        conflictType: null,
        signalId: null,
      });
    }
    return;
  }
  const list = ctx.observations.get(obs.pin) ?? [];
  const existingIndex = list.findIndex((item) => item.mode === obs.mode);
  if (existingIndex >= 0) {
    // 同引脚同模式（如 pinMode + digitalWrite）保留首次出现的那条，合并符号信息
    const existing = list[existingIndex];
    if (!existing.symbol && obs.symbol) existing.symbol = obs.symbol;
    if (existing.line === obs.line) existing.snippet = obs.snippet;
    return;
  }
  list.push(obs);
  ctx.observations.set(obs.pin, list);
}

function scanSymbols(
  lines: string[],
  ctx: ScanContext,
  seenOutOfRange: Set<number>,
): void {
  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const line = stripLineComment(rawLine);

    const defineMatch = line.match(/^\s*#define\s+([A-Za-z_]\w*)\s+(\d+)\b/);
    if (defineMatch) {
      const pin = Number(defineMatch[2]);
      if (pin >= 0 && pin <= 39) {
        ctx.symbols.set(defineMatch[1], { name: defineMatch[1], pin, line: lineNo });
      }
    }

    const constMatch = line.match(
      /\b(?:const|constexpr)\s+(?:int|uint8_t|byte|uint16_t|uint32_t|gpio_num_t)\s+([A-Za-z_]\w*)\s*=\s*(\d+)\b/,
    );
    if (constMatch) {
      const pin = Number(constMatch[2]);
      if (pin >= 0 && pin <= 39) {
        ctx.symbols.set(constMatch[1], { name: constMatch[1], pin, line: lineNo });
      }
    }

    const plainIntMatch = line.match(/\b(?:int|uint8_t|byte)\s+([A-Za-z_]\w*)\s*=\s*(\d+)\s*;/);
    if (!constMatch && plainIntMatch && /pin|led|relay|servo|buzzer|fan|sensor|adc|trig|echo|sda|scl|btn|button/i.test(plainIntMatch[1])) {
      const pin = Number(plainIntMatch[2]);
      if (pin >= 0 && pin <= 39) {
        ctx.symbols.set(plainIntMatch[1], { name: plainIntMatch[1], pin, line: lineNo });
      }
    }

    const mpPinMatch = line.match(/\b([A-Za-z_]\w*)\s*=\s*(?:machine\.)?Pin\s*\(\s*(\d+)/);
    if (mpPinMatch) {
      const pin = Number(mpPinMatch[2]);
      if (pin >= 0 && pin <= 39) {
        ctx.symbols.set(mpPinMatch[1], { name: mpPinMatch[1], pin, line: lineNo });
      } else if (!seenOutOfRange.has(pin)) {
        seenOutOfRange.add(pin);
        ctx.parseDiagnostics.push({
          line: lineNo,
          severity: 'warning',
          snippet: rawLine.trim(),
          message: `代码第 ${lineNo} 行 → GPIO ${pin} 超出 ESP32 有效范围 0–39，已跳过`,
          pin,
          conflictType: null,
          signalId: null,
        });
      }
    }

    const ledcSetupMatch = line.match(/\bledcSetup\s*\(\s*(\d+)\s*,\s*([\d.]+)\s*,/);
    if (ledcSetupMatch) {
      ctx.ledcFreqByChannel.set(Number(ledcSetupMatch[1]), Number(ledcSetupMatch[2]));
    }

    const servoDecl = line.match(/\bServo\s+([A-Za-z_]\w*)\s*;/);
    if (servoDecl) {
      ctx.servoVars.add(servoDecl[1]);
    }
  });
}

function scanUsageLines(
  lines: string[],
  ctx: ScanContext,
  wifiState: { enabled: boolean },
  seenOutOfRange: Set<number>,
): void {
  const totalLines = lines.length;

  const makeObs = (
    resolved: { pin: number; symbol: SymbolInfo | null; token: string },
    mode: PinMode,
    lineNo: number,
    snippet: string,
    origin: string,
    peripheral: string,
    pwmFreqHz: number | null = null,
    pwmTimer: number | null = null,
  ): Observation => ({
    pin: resolved.pin,
    mode,
    line: lineNo,
    snippet,
    origin,
    peripheral,
    sourceToken: resolved.symbol ? resolved.symbol.name : resolved.token,
    symbol: resolved.symbol,
    pwmFreqHz,
    pwmTimer,
  });

  lines.forEach((rawLine, index) => {
    const lineNo = index + 1;
    const line = stripLineComment(rawLine).trim();
    if (line.length === 0) return;
    const snippet = rawLine.trim();

    // Wi-Fi 启动语句 / 模块导入
    if (
      /\bWiFi\.begin\s*\(|\bWiFi\.mode\s*\(|\bWiFi\.softAP\s*\(|#include\s*[<"]WiFi\.h[>"]|\bnetwork\.WLAN\s*\(|\bSTA_IF\b/.test(
        line,
      )
    ) {
      wifiState.enabled = true;
    }

    // pinMode(pin, OUTPUT|INPUT)
    const pinModeMatch = line.match(
      new RegExp(`\\bpinMode\\s*\\(\\s*([^,]+?)\\s*,\\s*([A-Za-z0-9_]+)\\s*\\)`),
    );
    if (pinModeMatch) {
      const resolved = resolveToken(pinModeMatch[1], ctx.symbols);
      const modeToken = pinModeMatch[2].toUpperCase();
      if (resolved) {
        const isInput = modeToken.includes('INPUT');
        addObservation(
          ctx,
          makeObs(
            resolved,
            isInput ? 'INPUT' : 'OUTPUT',
            lineNo,
            snippet,
            'pinMode',
            isInput ? 'GPIO_Input' : 'GPIO_Output',
          ),
          totalLines,
          rawLine,
          seenOutOfRange,
        );
      }
    }

    // digitalWrite(pin, ...) / digitalRead(pin)
    const digitalMatch = line.match(/\b(digitalWrite|digitalRead)\s*\(\s*([^,)]+)/);
    if (digitalMatch) {
      const resolved = resolveToken(digitalMatch[2], ctx.symbols);
      if (resolved) {
        const isRead = digitalMatch[1] === 'digitalRead';
        addObservation(
          ctx,
          makeObs(
            resolved,
            isRead ? 'INPUT' : 'OUTPUT',
            lineNo,
            snippet,
            digitalMatch[1],
            isRead ? 'GPIO_Input' : 'GPIO_Output',
          ),
          totalLines,
          rawLine,
          seenOutOfRange,
        );
      }
    }

    // analogRead(pin) — 仅支持 ADC1/ADC2 通道的普通 GPIO 写法
    const analogMatch = line.match(/\banalogRead\s*\(\s*([^)]+?)\s*\)/);
    if (analogMatch) {
      const rawToken = analogMatch[1].trim();
      // A0..A7 等板级别名无法确定 ESP32 GPIO，跳过
      if (!/^A\d+$/i.test(rawToken)) {
        const resolved = resolveToken(rawToken, ctx.symbols);
        if (resolved) {
          addObservation(
            ctx,
            makeObs(resolved, 'ADC', lineNo, snippet, 'analogRead', 'Arduino_ADC'),
            totalLines,
            rawLine,
            seenOutOfRange,
          );
        }
      }
    }

    // ledcAttachPin(pin, channel) -> PWM（频率来自 ledcSetup）
    const ledcAttachMatch = line.match(/\bledcAttachPin\s*\(\s*([^,]+?)\s*,\s*(\d+)\s*\)/);
    if (ledcAttachMatch) {
      const resolved = resolveToken(ledcAttachMatch[1], ctx.symbols);
      if (resolved) {
        const channel = Number(ledcAttachMatch[2]);
        const freq = ctx.ledcFreqByChannel.get(channel) ?? 1000;
        addObservation(
          ctx,
          makeObs(resolved, 'PWM', lineNo, snippet, 'ledcAttachPin', 'LEDC_PWM', freq, Math.min(3, Math.max(0, channel))),
          totalLines,
          rawLine,
          seenOutOfRange,
        );
      }
    }

    // Wire.begin(sda, scl) 或 Wire.begin()
    const wireMatch = line.match(/\bWire\.begin\s*\(([^)]*)\)/);
    if (wireMatch) {
      const args = wireMatch[1]
        .split(',')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
      if (args.length >= 2) {
        const sda = resolveToken(args[0], ctx.symbols);
        const scl = resolveToken(args[1], ctx.symbols);
        if (sda) {
          addObservation(
            ctx,
            makeObs(sda, 'I2C_SDA', lineNo, snippet, 'Wire.begin', 'I2C_Device'),
            totalLines,
            rawLine,
            seenOutOfRange,
          );
        }
        if (scl) {
          addObservation(
            ctx,
            makeObs(scl, 'I2C_SCL', lineNo, snippet, 'Wire.begin', 'I2C_Device'),
            totalLines,
            rawLine,
            seenOutOfRange,
          );
        }
      } else {
        const sda = resolveToken('21', ctx.symbols);
        const scl = resolveToken('22', ctx.symbols);
        if (sda) {
          addObservation(
            ctx,
            makeObs(sda, 'I2C_SDA', lineNo, snippet, 'Wire.begin(default)', 'I2C_Device'),
            totalLines,
            rawLine,
            seenOutOfRange,
          );
        }
        if (scl) {
          addObservation(
            ctx,
            makeObs(scl, 'I2C_SCL', lineNo, snippet, 'Wire.begin(default)', 'I2C_Device'),
            totalLines,
            rawLine,
            seenOutOfRange,
          );
        }
      }
    }

    // Servo attach(pin)：变量名包含 servo 或已声明为 Servo 类型
    const servoAttach = line.match(/\b([A-Za-z_]\w*)\.attach\s*\(\s*([^)]+?)\s*\)/i);
    if (servoAttach) {
      const varName = servoAttach[1];
      const isServo = /servo/i.test(varName) || ctx.servoVars.has(varName);
      const resolved = isServo ? resolveToken(servoAttach[2], ctx.symbols) : null;
      if (resolved) {
        addObservation(
          ctx,
          makeObs(resolved, 'PWM', lineNo, snippet, 'Servo.attach', 'SG90_Servo', 50, 0),
          totalLines,
          rawLine,
          seenOutOfRange,
        );
      }
    }

    // MicroPython: Pin(4, Pin.OUT) / Pin(4, Pin.IN)
    const mpPinUse = line.match(/\bPin\s*\(\s*([^,)]+?)\s*(?:,\s*([^)]+?))?\s*\)/);
    if (mpPinUse) {
      const resolved = resolveToken(mpPinUse[1], ctx.symbols);
      const modePart = (mpPinUse[2] ?? '').toUpperCase();
      if (resolved && (modePart.includes('OUT') || modePart.includes('IN'))) {
        if (modePart.includes('OUT')) {
          addObservation(
            ctx,
            makeObs(resolved, 'OUTPUT', lineNo, snippet, 'machine.Pin', 'MicroPython_GPIO', null, null),
            totalLines,
            rawLine,
            seenOutOfRange,
          );
        } else if (modePart.includes('IN')) {
          addObservation(
            ctx,
            makeObs(resolved, 'INPUT', lineNo, snippet, 'machine.Pin', 'MicroPython_GPIO'),
            totalLines,
            rawLine,
            seenOutOfRange,
          );
        }
      }
    }

    // MicroPython: ADC(Pin(34))
    const mpAdc = line.match(/\bADC\s*\(\s*(?:machine\.)?Pin\s*\(\s*([^,)]+?)\s*\)/);
    if (mpAdc) {
      const resolved = resolveToken(mpAdc[1], ctx.symbols);
      if (resolved) {
        addObservation(
          ctx,
          makeObs(resolved, 'ADC', lineNo, snippet, 'machine.ADC', 'MicroPython_ADC'),
          totalLines,
          rawLine,
          seenOutOfRange,
        );
      }
    }

    // MicroPython: PWM(Pin(16), freq=20000)
    const mpPwm = line.match(/\bPWM\s*\(\s*(?:machine\.)?Pin\s*\(\s*([^,)]+?)\s*\)(?:\s*,\s*freq\s*=\s*(\d+))?/);
    if (mpPwm) {
      const resolved = resolveToken(mpPwm[1], ctx.symbols);
      if (resolved) {
        const freq = mpPwm[2] ? Number(mpPwm[2]) : 1000;
        addObservation(
          ctx,
          makeObs(resolved, 'PWM', lineNo, snippet, 'machine.PWM', 'MicroPython_PWM', freq, 0),
          totalLines,
          rawLine,
          seenOutOfRange,
        );
      }
    }

    // MicroPython: I2C(scl=Pin(22), sda=Pin(21))
    const mpI2c = line.match(/\bI2C\s*\((.*)\)/);
    if (mpI2c) {
      const args = mpI2c[1];
      const sda = args.match(/\bsda\s*=\s*(?:machine\.)?Pin\s*\(\s*([^,)]+?)\s*\)/);
      const scl = args.match(/\bscl\s*=\s*(?:machine\.)?Pin\s*\(\s*([^,)]+?)\s*\)/);
      if (sda) {
        const resolved = resolveToken(sda[1], ctx.symbols);
        if (resolved) {
          addObservation(
            ctx,
            makeObs(resolved, 'I2C_SDA', lineNo, snippet, 'machine.I2C', 'MicroPython_I2C'),
            totalLines,
            rawLine,
            seenOutOfRange,
          );
        }
      }
      if (scl) {
        const resolved = resolveToken(scl[1], ctx.symbols);
        if (resolved) {
          addObservation(
            ctx,
            makeObs(resolved, 'I2C_SCL', lineNo, snippet, 'machine.I2C', 'MicroPython_I2C'),
            totalLines,
            rawLine,
            seenOutOfRange,
          );
        }
      }
    }
  });
}

function pickBestObservation(list: Observation[]): Observation {
  return [...list].sort((a, b) => MODE_PRIORITY[b.mode] - MODE_PRIORITY[a.mode])[0];
}

function uniqueName(base: string, used: Set<string>): string {
  let candidate = base;
  let suffix = 2;
  while (used.has(candidate)) {
    candidate = `${base}_${suffix}`;
    suffix++;
  }
  used.add(candidate);
  return candidate;
}

export function analyzeGeneratedCode(code: string, caps: BoardCapabilities): CodeScanResult {
  const lines = code.split(/\r?\n/);
  const language = detectLanguage(code);
  const ctx: ScanContext = {
    symbols: new Map(),
    observations: new Map(),
    ledcFreqByChannel: new Map(),
    servoVars: new Set(),
    parseDiagnostics: [],
  };
  const seenOutOfRange = new Set<number>();
  const wifiState = { enabled: false };

  scanSymbols(lines, ctx, seenOutOfRange);
  scanUsageLines(lines, ctx, wifiState, seenOutOfRange);

  const usedSignalIds = new Set<string>();
  const usedMacros = new Set<string>();
  const signalsMapping: CodeSignalMapping[] = [];
  const signals: PeripheralPinReq[] = [];

  const sortedPins = [...ctx.observations.keys()].sort((a, b) => a - b);
  for (const pin of sortedPins) {
    const list = ctx.observations.get(pin);
    if (!list || list.length === 0) continue;
    const best = pickBestObservation(list);
    const baseName = (best.symbol?.name ?? `CODE_GPIO_${pin}`).replace(/[^A-Za-z0-9_]/g, '_');
    const macroBase = /^PIN_/i.test(baseName) ? baseName.toUpperCase() : `PIN_${baseName.toUpperCase()}`;
    const macroName = uniqueName(macroBase, usedMacros);
    const signalId = uniqueName(baseName.toUpperCase(), usedSignalIds);

    let peakCurrentMa = 10;
    if (best.mode === 'PWM') {
      peakCurrentMa = best.peripheral === 'SG90_Servo' ? 450 : 60;
    } else if (best.mode === 'ADC') {
      peakCurrentMa = 10;
    } else if (best.mode === 'OUTPUT') {
      peakCurrentMa = 15;
    } else if (best.mode === 'I2C_SDA' || best.mode === 'I2C_SCL') {
      peakCurrentMa = 25;
    }

    const req: PeripheralPinReq = {
      signalId,
      macroName,
      peripheral: best.peripheral,
      mode: best.mode,
      assignedPin: pin,
      pwmFreqHz: best.mode === 'PWM' ? best.pwmFreqHz ?? 1000 : null,
      pwmTimer: best.mode === 'PWM' ? best.pwmTimer ?? 0 : null,
      logicVoltageV: 3.3,
      powerRail: '3V3_LDO',
      peakCurrentMa,
    };
    signals.push(req);
    signalsMapping.push({
      signalId,
      macroName,
      peripheral: best.peripheral,
      mode: best.mode,
      assignedPin: pin,
      pwmFreqHz: req.pwmFreqHz,
      pwmTimer: req.pwmTimer,
      line: best.line,
      defineLine: best.symbol?.line ?? null,
      snippet: best.snippet,
      origin: best.origin,
      sourceToken: best.sourceToken,
    });
  }

  const config: HardwareProjectConfig = {
    presetId: 'code_check',
    name: 'AI 生成代码体检',
    wifiEnabled: wifiState.enabled,
    signals,
  };

  const conflicts = analyzePinConflicts(config, caps);
  const reroute = reroutePins(config, caps);
  const diagnostics: CodeDiagnostic[] = [];
  const mappingBySignal = new Map(signalsMapping.map((item) => [item.signalId, item]));

  for (const conflict of conflicts) {
    const label = CONFLICT_LABELS[conflict.conflictType] ?? conflict.conflictType;
    const hitSignals = conflict.signalIds
      .map((id) => mappingBySignal.get(id))
      .filter((item): item is CodeSignalMapping => item !== undefined);
    if (hitSignals.length === 0) {
      diagnostics.push({
        line: 1,
        severity: conflict.severity,
        snippet: '',
        message: `${label}（GPIO ${conflict.pins.join(', ')}）：${conflict.message}`,
        pin: conflict.pins[0] ?? null,
        conflictType: conflict.conflictType,
        signalId: null,
      });
      continue;
    }
    for (const mapping of hitSignals) {
      const defineInfo =
        mapping.defineLine !== null && mapping.defineLine !== mapping.line
          ? `，定义在第 ${mapping.defineLine} 行`
          : '';
      diagnostics.push({
        line: mapping.line,
        severity: conflict.severity,
        snippet: mapping.snippet,
        message: `代码第 ${mapping.line} 行 → 板子 GPIO ${mapping.assignedPin}（${mapping.macroName}${defineInfo}）：${label} — ${conflict.message} 建议：${conflict.suggestion}`,
        pin: mapping.assignedPin,
        conflictType: conflict.conflictType,
        signalId: mapping.signalId,
      });
    }
  }
  diagnostics.push(...ctx.parseDiagnostics);

  const notes: string[] = [];
  notes.push(`识别语言：${language === 'micropython' ? 'MicroPython' : 'Arduino C++'}`);
  notes.push(`提取到 ${signals.length} 条引脚信号`);
  if (wifiState.enabled) notes.push('检测到 Wi-Fi 启动语句，已开启 Wi-Fi 约束');
  if (signals.length === 0) notes.push('未从代码中提取到任何 GPIO 语句（#define / const int / pinMode / analogRead / ledcAttachPin / Wire.begin）');
  diagnostics.sort((a, b) => a.line - b.line);

  return {
    language,
    wifiEnabled: wifiState.enabled,
    signals: signalsMapping,
    config,
    conflicts,
    reroute,
    diagnostics,
    notes,
  };
}

function rewriteLineForPin(
  rawLine: string,
  oldPin: number,
  newPin: number,
  symbolName: string | null,
): string {
  // #define NAME 12 / const int NAME = 12;
  const defineMatch = rawLine.match(/^(\s*#define\s+([A-Za-z_]\w*)\s+)(\d+)(.*)$/);
  if (defineMatch && Number(defineMatch[3]) === oldPin) {
    if (!symbolName || defineMatch[2] === symbolName) {
      return `${defineMatch[1]}${newPin}${defineMatch[4]}`;
    }
  }
  const constMatch = rawLine.match(
    /^(\s*(?:const|constexpr)\s+(?:int|uint8_t|byte|uint16_t|uint32_t|gpio_num_t)\s+([A-Za-z_]\w*)\s*=\s*)(\d+)(.*)$/,
  );
  if (constMatch && Number(constMatch[3]) === oldPin) {
    if (!symbolName || constMatch[2] === symbolName) {
      return `${constMatch[1]}${newPin}${constMatch[4]}`;
    }
  }
  const intMatch = rawLine.match(/^(\s*(?:int|uint8_t|byte)\s+([A-Za-z_]\w*)\s*=\s*)(\d+)(.*)$/);
  if (intMatch && Number(intMatch[3]) === oldPin) {
    if (!symbolName || intMatch[2] === symbolName) {
      return `${intMatch[1]}${newPin}${intMatch[4]}`;
    }
  }
  const mpPinMatch = rawLine.match(/^(\s*([A-Za-z_]\w*)\s*=\s*(?:machine\.)?Pin\s*\(\s*)(\d+)(.*)$/);
  if (mpPinMatch && Number(mpPinMatch[3]) === oldPin) {
    if (!symbolName || mpPinMatch[2] === symbolName) {
      return `${mpPinMatch[1]}${newPin}${mpPinMatch[4]}`;
    }
  }

  // 行内直接写数字引脚：pinMode(12, ...)、analogRead(27)、WiFi 等
  let out = rawLine;
  if (symbolName) {
    // 通过宏名引用的代码行无需改动，宏定义行会更新
    return out;
  }
  const pinFuncs = /\b(pinMode|digitalWrite|digitalRead|analogRead|ledcAttachPin|touchRead)\s*\(\s*(\d+)\b/g;
  out = out.replace(pinFuncs, (whole, fn: string, num: string) => {
    if (Number(num) !== oldPin) return whole;
    return whole.replace(/(\(\s*)\d+/, `$1${newPin}`);
  });
  out = out.replace(
    /\b(?:machine\.)?Pin\s*\(\s*(\d+)\b/g,
    (whole, num: string) => (Number(num) === oldPin ? whole.replace(/(\(\s*)\d+/, `$1${newPin}`) : whole),
  );
  out = out.replace(/\bWire\.begin\s*\(\s*(\d+)\s*,\s*(\d+)\s*\)/g, (whole, a: string, b: string) => {
    const na = Number(a) === oldPin ? newPin : Number(a);
    const nb = Number(b) === oldPin ? newPin : Number(b);
    return `Wire.begin(${na}, ${nb})`;
  });
  out = out.replace(/\b(servo\w*)\.attach\s*\(\s*(\d+)\s*\)/gi, (whole, name: string, num: string) =>
    Number(num) === oldPin ? `${name}.attach(${newPin})` : whole,
  );
  return out;
}

/**
 * 生成带红绿对比的统一 diff Patch：原代码中被改写的引脚行标红（-），
 * 重路由后的安全写法标绿（+），并附带 pins.h（或 MicroPython pin map）。
 */
export function buildCodePatch(originalCode: string, scan: CodeScanResult): CodePatchResult {
  const originalLines = originalCode.split(/\r?\n/);
  const reroutedSignals = scan.reroute.unsat ? [] : scan.reroute.reroutedConfig.signals;
  const newPinBySignal = new Map(reroutedSignals.map((signal) => [signal.signalId, signal.assignedPin]));

  const changes = new Map<number, { before: string; after: string }>();
  for (const mapping of scan.signals) {
    const newPin = newPinBySignal.get(mapping.signalId);
    if (newPin === undefined || newPin === mapping.assignedPin) continue;
    const candidateLines = new Set<number>();
    if (mapping.defineLine !== null) candidateLines.add(mapping.defineLine);
    candidateLines.add(mapping.line);
    for (const lineNo of candidateLines) {
      const idx = lineNo - 1;
      if (idx < 0 || idx >= originalLines.length) continue;
      const raw = originalLines[idx];
      const rewritten = rewriteLineForPin(raw, mapping.assignedPin, newPin, mapping.sourceToken);
      if (rewritten !== raw) {
        const existing = changes.get(lineNo);
        if (existing) {
          const next = rewriteLineForPin(existing.after, mapping.assignedPin, newPin, mapping.sourceToken);
          changes.set(lineNo, { before: existing.before, after: next });
        } else {
          changes.set(lineNo, { before: raw, after: rewritten });
        }
      }
    }
  }

  const patchLines: PatchLine[] = [];
  const diffLines: string[] = [];
  const fileName = scan.language === 'micropython' ? 'main.py' : 'sketch.ino';
  const sortedChangeLineNos = [...changes.keys()].sort((a, b) => a - b);

  if (sortedChangeLineNos.length > 0) {
    patchLines.push({ type: 'file', content: `--- a/${fileName}` });
    patchLines.push({ type: 'file', content: `+++ b/${fileName}` });
    diffLines.push(`--- a/${fileName}`, `+++ b/${fileName}`);
    const hunks: Array<{ start: number; end: number }> = [];
    for (const lineNo of sortedChangeLineNos) {
      const start = Math.max(1, lineNo - 1);
      const end = Math.min(originalLines.length, lineNo + 1);
      const last = hunks[hunks.length - 1];
      if (last && start <= last.end + 1) {
        last.end = Math.max(last.end, end);
      } else {
        hunks.push({ start, end });
      }
    }
    for (const hunk of hunks) {
      const header = `@@ -${hunk.start},${hunk.end - hunk.start + 1} +${hunk.start},${hunk.end - hunk.start + 1} @@`;
      patchLines.push({ type: 'hunk', content: header });
      diffLines.push(header);
      for (let n = hunk.start; n <= hunk.end; n++) {
        const raw = originalLines[n - 1] ?? '';
        const change = changes.get(n);
        if (change) {
          patchLines.push({ type: 'del', content: `-${change.before}` });
          patchLines.push({ type: 'add', content: `+${change.after}` });
          diffLines.push(`-${change.before}`, `+${change.after}`);
        } else {
          patchLines.push({ type: 'ctx', content: ` ${raw}` });
          diffLines.push(` ${raw}`);
        }
      }
    }
  } else {
    const note =
      scan.conflicts.length === 0
        ? '/* 代码未检出引脚冲突，无需改写业务代码；以下为推荐的安全引脚映射 */'
        : '/* 未能直接改写代码行，请参考下方 pins.h / pin map 手动替换 */';
    patchLines.push({ type: 'note', content: note });
    diffLines.push(note);
  }

  if (scan.reroute.pinsHeader.length > 0 && !scan.reroute.unsat) {
    if (scan.language === 'micropython') {
      patchLines.push({ type: 'file', content: '--- /dev/null' });
      patchLines.push({ type: 'file', content: '+++ b/pins.py' });
      diffLines.push('--- /dev/null', '+++ b/pins.py');
      patchLines.push({ type: 'hunk', content: '@@ -0,0 +1,2 @@' });
      diffLines.push('@@ -0,0 +1,2 @@');
      patchLines.push({ type: 'add', content: '# Auto-generated by PinConflict for MicroPython' });
      diffLines.push('# Auto-generated by PinConflict for MicroPython');
      for (const signal of reroutedSignals) {
        const line = `${signal.signalId} = ${signal.assignedPin}  # ${signal.peripheral} (${signal.mode})`;
        patchLines.push({ type: 'add', content: `+${line}` });
        diffLines.push(`+${line}`);
      }
    } else {
      patchLines.push({ type: 'file', content: '--- /dev/null' });
      patchLines.push({ type: 'file', content: '+++ b/pins.h' });
      diffLines.push('--- /dev/null', '+++ b/pins.h');
      const headerLines = scan.reroute.pinsHeader.split('\n');
      patchLines.push({ type: 'hunk', content: `@@ -0,0 +1,${headerLines.length} @@` });
      diffLines.push(`@@ -0,0 +1,${headerLines.length} @@`);
      for (const line of headerLines) {
        patchLines.push({ type: 'add', content: `+${line}` });
        diffLines.push(`+${line}`);
      }
    }
  }

  return {
    text: `${diffLines.join('\n')}\n`,
    lines: patchLines,
    changedLines: sortedChangeLineNos.length,
    empty: sortedChangeLineNos.length === 0 && scan.reroute.pinsHeader.length === 0,
  };
}

export const CODE_SAMPLES: Array<{ id: string; label: string; code: string }> = [
  {
    id: 'arduino',
    label: 'Arduino C++ 示例（AI 常见错误）',
    code: `#include <WiFi.h>
#include <Wire.h>
#include <Servo.h>

#define SERVO_PIN 34
const int SOIL_PIN = 27;
const int RELAY_PIN = 6;
const int BUZZER_PIN = 16;
const int OLED_SDA = 12;
const int OLED_SCL = 22;

WiFiServer server(80);
Servo feeder;

void setup() {
  Serial.begin(115200);
  WiFi.begin("Greenhouse", "12345678");
  pinMode(RELAY_PIN, OUTPUT);
  pinMode(BUZZER_PIN, OUTPUT);
  pinMode(SERVO_PIN, OUTPUT);
  Wire.begin(OLED_SDA, OLED_SCL);
  feeder.attach(SERVO_PIN);
  ledcSetup(0, 2000, 8);
  ledcAttachPin(BUZZER_PIN, 0);
  digitalWrite(RELAY_PIN, HIGH);
}

void loop() {
  int moisture = analogRead(SOIL_PIN);
  delay(1000);
}`,
  },
  {
    id: 'micropython',
    label: 'MicroPython 示例（ADC2 + 禁区）',
    code: `import network
import time
from machine import Pin, ADC, PWM, I2C

wlan = network.WLAN(network.STA_IF)
wlan.active(True)

soil = ADC(Pin(27))
fan = PWM(Pin(4), freq=25000)
relay = Pin(6, Pin.OUT)
led = Pin(2, Pin.OUT)
i2c = I2C(scl=Pin(22), sda=Pin(21))

while True:
    print("soil:", soil.read())
    time.sleep(1)`,
  },
];
