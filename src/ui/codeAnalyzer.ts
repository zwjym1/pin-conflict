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
  source: string;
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
  const language = detectLanguage(maskNonCode(code, 'arduino').replace(/^\s*#(?!include|define).*$/gm, ''));
  const lines = code.split(/\r?\n/);
  const maskedLines = maskNonCode(code, language).split(/\r?\n/);
  const ctx: ScanContext = {
    symbols: new Map(),
    observations: new Map(),
    ledcFreqByChannel: new Map(),
    servoVars: new Set(),
    parseDiagnostics: [],
  };
  const seenOutOfRange = new Set<number>();
  const wifiState = { enabled: false };

  scanSymbols(maskedLines, ctx, seenOutOfRange);
  scanUsageLines(maskedLines, ctx, wifiState, seenOutOfRange);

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
      snippet: lines[best.line - 1].trim(),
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
    source: code,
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

function maskNonCode(code: string, language: CodeLanguage): string {
  const pattern = language === 'micropython'
    ? /'''[\s\S]*?(?:'''|$)|"""[\s\S]*?(?:"""|$)|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|#[^\r\n]*/g
    : /\bR"([^\s()\\]{0,16})\([\s\S]*?\)\1"|"(?:\\[\s\S]|[^"\\])*"|'(?:\\[\s\S]|[^'\\])*'|\/\*[\s\S]*?(?:\*\/|$)|\/\/[^\r\n]*/g;
  return code.replace(pattern, (token) => {
    const blank = token.replace(/[^\r\n]/g, ' ');
    // 字符串参数必须与空参数区分；注释则视作空白。
    return /^(?:#|\/\/|\/\*)/.test(token) ? blank : `~${blank.slice(1)}`;
  });
}

function rewriteSource(original: string, scan: CodeScanResult): string | null {
  const { reroute, signals, language } = scan;
  if (original !== scan.source || !signals.length || !reroute.solved || reroute.unsat || reroute.postConflicts.length) return null;
  const pins = new Map<number, number>();
  const final = new Map(reroute.reroutedConfig.signals.map(s => [s.signalId, s]));
  for (const signal of signals) {
    const target = final.get(signal.signalId);
    if (!target || pins.has(signal.assignedPin)) return null;
    pins.set(signal.assignedPin, target.assignedPin);
  }
  if (final.size !== pins.size) return null;
  const code = maskNonCode(original, language);
  const edits = new Map<number, { end: number; text: string }>();
  const seen = new Set<number>();
  const symbols = new Map<string, Array<{ range: [number, number]; pin: number }>>();
  const definitions = /(?:^[ \t]*#define[ \t]+([A-Za-z_]\w*)[ \t]+(?:GPIO_NUM_)?(\d+)[ \t]*(?=\r?$)|\b(?:(?:const|constexpr)\s+)?(?:int|uint8_t|byte|uint16_t|uint32_t|gpio_num_t)\s+([A-Za-z_]\w*)\s*=\s*(?:GPIO_NUM_)?(\d+)(?=\s*;))/gmd;
  if (language === 'arduino') for (const m of code.matchAll(definitions)) {
    const name = m[1] ?? m[3];
    const range = m.indices![m[1] ? 2 : 4]!;
    const values = symbols.get(name) ?? [];
    values.push({ range, pin: Number(m[2] ?? m[4]) });
    symbols.set(name, values);
  }
  const addPin = (from: number, to: number): boolean => {
    const token = code.slice(from, to).trim();
    const start = from + code.slice(from, to).indexOf(token);
    const direct = /^(GPIO_NUM_)?(0|[1-9]\d*)$/.exec(token);
    const values = symbols.get(token);
    if (!direct && (!values || values.length !== 1)) return false;
    const pin = direct ? Number(direct[2]) : values![0].pin;
    const next = pins.get(pin);
    if (next === undefined) return false;
    seen.add(pin);
    if (pin !== next) {
      if (direct) edits.set(start, { end: start + token.length, text: `${direct[1] ?? ''}${next}` });
      else {
        const [a, b] = values![0].range;
        const writes = new RegExp(`\\b${token}\\s*(?:=(?!=)|[+*/%&|^-]=|\\+\\+|--)`, 'g');
        if ([...code.matchAll(writes)].some(m => m.index > a || m.index + m[0].length > a || !code.slice(m.index + m[0].length, a).match(/^\s*$/))) return false;
        edits.set(a, { end: b, text: String(next) });
      }
    }
    return true;
  };
  const apiArgIndexes: Record<string, number[]> = language === 'micropython'
    ? { Pin: [0], ADC: [], PWM: [], I2C: [] }
    : { pinMode: [0], digitalWrite: [0], digitalRead: [0], analogRead: [0], analogWrite: [0], analogSetPinAttenuation: [0], ledcAttachPin: [0], touchRead: [0], pulseIn: [0], pulseInLong: [0], tone: [0], noTone: [0], attach: [0], begin: [0, 1] };
  const apis = language === 'micropython'
    ? /\b(?:machine\.)?(I2C|Pin|ADC|PWM)\s*\(/g
    : /\b(pinMode|digitalWrite|digitalRead|analogRead|analogWrite|analogSetPinAttenuation|ledcAttachPin|touchRead|pulseIn(?:Long)?|tone|noTone|Wire\.begin|[A-Za-z_]\w*\.attach)\s*\(/g;
  for (const call of code.matchAll(apis)) {
    const api = call[1];
    const method = api.split('.').at(-1)!;
    const argsStart = call.index + call[0].length;
    let callDepth = 0;
    let argsEnd = -1;
    for (let i = argsStart; i < code.length; i++) {
      if (code[i] === '(') callDepth++;
      else if (code[i] === ')' && callDepth === 0) { argsEnd = i; break; }
      else if (code[i] === ')') callDepth--;
    }
    if (argsEnd < 0) return null;
    if (method === 'attach') {
      const name = api.split('.')[0];
      if (!/servo/i.test(name) && !new RegExp(`\\bServo\\s+${name}\\b`).test(code)) continue;
    }
    const start = argsStart;
    const args: Array<[number, number]> = [];
    let depth = 0;
    let cursor = start;
    for (let i = start; i < code.length; i++) {
      const ch = code[i];
      if (ch === ')' && depth === 0) { args.push([cursor, i]); break; }
      if ('([{'.includes(ch)) depth++;
      else if (')]}'.includes(ch)) depth--;
      else if (ch === ',' && depth === 0) { args.push([cursor, i]); cursor = i + 1; }
    }
    if (!args.length) return null;
    if (language === 'micropython' && api !== 'Pin' && args.some(arg => /\bPin\s*\(/.test(code.slice(...arg)))) continue;
    if (api === 'Wire.begin' && args.length === 1 && !code.slice(...args[0]).trim()) {
      const sda = pins.get(21), scl = pins.get(22);
      if (sda === undefined || scl === undefined) return null;
      seen.add(21); seen.add(22);
      if (sda !== 21 || scl !== 22) edits.set(start, { end: start, text: `${sda}, ${scl}` });
    } else if (!addPin(...args[0]) || (api === 'Wire.begin' && (!args[1] || !addPin(...args[1])))) return null;
  }
  if ([...pins.keys()].some(pin => !seen.has(pin))) return null;
  let output = original;
  for (const [start, { end, text }] of [...edits].sort(([a], [b]) => b - a)) {
    output = output.slice(0, start) + text + output.slice(end);
  }
  return output;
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
  const codeEnd = (() => {
    let quote = '';
    let escaped = false;
    for (let i = 0; i < rawLine.length; i++) {
      const ch = rawLine[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === '\\\\') escaped = true;
        else if (ch === quote) quote = '';
      } else if (ch === '"' || ch === "'") {
        quote = ch;
      } else if (ch === '/' && rawLine[i + 1] === '/') {
        return i;
      } else if (ch === '#') {
        return i;
      }
    }
    return rawLine.length;
  })();
  const code = rawLine.slice(0, codeEnd);
  const suffix = rawLine.slice(codeEnd);
  if (symbolName && /^[A-Za-z_]\w*$/.test(symbolName) && !code.includes(symbolName)) return rawLine;
  const pinFuncs = /\b(pinMode|digitalWrite|digitalRead|analogRead|ledcAttachPin|touchRead)\s*\(\s*(\d+)\b/g;
  out = code.replace(pinFuncs, (whole, _fn: string, num: string) => {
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
    return whole.replace(/(\(\s*)\d+/, `$1${na}`).replace(/,\s*\d+\s*\)$/, (match) => match.replace(/\d+/, String(nb)));
  });
  out = out.replace(/\b(servo\w*)\.attach\s*\(\s*(\d+)\s*\)/gi, (whole, name: string, num: string) =>
    Number(num) === oldPin ? `${name}.attach(${newPin})` : whole,
  );
  return `${out}${suffix}`;
}

/**
 * 生成带红绿对比的统一 diff Patch：原代码中被改写的引脚行标红（-），
 * 重路由后的安全写法标绿（+），并附带 pins.h（或 MicroPython pin map）。
 */
export function buildCodePatch(originalCode: string, scan: CodeScanResult): CodePatchResult {
  const originalLines = originalCode.split(/\r?\n/);
  const body = rewriteSource(originalCode, scan);
  if (body === null) return { text: '', lines: [], changedLines: 0, empty: true };
  const reroutedSignals = scan.reroute.reroutedConfig.signals;
  const changes = new Map<number, { before: string; after: string }>();
  body.split(/\r?\n/).forEach((after, i) => {
    const before = originalLines[i];
    if (after !== before) changes.set(i + 1, { before, after });
  });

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
      const hunk = `@@ -0,0 +1,${reroutedSignals.length + 1} @@`;
      const heading = '+# Auto-generated by PinConflict for MicroPython';
      patchLines.push({ type: 'hunk', content: hunk }, { type: 'add', content: heading });
      diffLines.push(hunk, heading);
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

function lineCommentPrefix(language: CodeLanguage): string {
  return language === 'micropython' ? '#' : '//';
}

/**
 * 一键复制修复后完整代码：按重路由后的引脚映射在原源码中原地替换引脚编号，
 * 并在文件头补齐分压 / 外接供电 / LEDC Timer 接线注释，复制即可直接烧录。
 */
export function buildFixedCode(originalCode: string, scan: CodeScanResult): string {
  const body = rewriteSource(originalCode, scan);
  if (body === null) return '';
  const comment = lineCommentPrefix(scan.language);
  const reroutedSignals = scan.reroute.reroutedConfig.signals;
  const oldPinBySignal = new Map(scan.signals.map((mapping) => [mapping.signalId, mapping.assignedPin]));

  const header: string[] = [];
  header.push(`${comment} ===== PinConflict 安全修复版 · 上电前请核对接线与供电 =====`);
  header.push(`${comment} 已按 CSP 重路由输出替换下列引脚，禁止再改回原值：`);
  for (const signal of reroutedSignals) {
    const oldPin = oldPinBySignal.get(signal.signalId);
    if (oldPin === undefined || oldPin === signal.assignedPin) continue;
    header.push(
      `${comment} 改线：${signal.macroName} (${signal.signalId}) GPIO ${oldPin} → GPIO ${signal.assignedPin}`,
    );
  }
  for (const fix of scan.reroute.voltageDividerFixes) {
    header.push(
      `${comment} 分压：${fix.macroName} ${fix.fromV}V → ${fix.toV}V，必须串电阻分压（如 1kΩ + 2kΩ）后再接 ESP32`,
    );
  }
  const extSignals = reroutedSignals.filter((signal) => signal.powerRail === 'EXT_5V');
  const migrated = new Set(scan.reroute.migratedTo5V);
  const notedExt = new Set<string>();
  for (const signal of extSignals) {
    if (notedExt.has(signal.macroName)) continue;
    notedExt.add(signal.macroName);
    if (migrated.has(signal.signalId)) {
      header.push(
        `${comment} 外接供电：${signal.macroName} (${signal.signalId}) 已迁移至外部独立 5V（EXT_5V），务必与开发板共地 GND`,
      );
    } else {
      header.push(
        `${comment} 外接供电：${signal.macroName} (${signal.signalId}) 使用外部 5V 供电，并与开发板共地 GND`,
      );
    }
  }
  for (const timer of scan.reroute.pwmTimers) {
    header.push(
      `${comment} PWM：${timer.macroName} 使用 LEDC Timer ${timer.pwmTimer} @ ${timer.pwmFreqHz} Hz`,
    );
  }
  header.push('');

  const newline = body.includes('\r\n') ? '\r\n' : '\n';
  const prefix = body.match(/^\uFEFF?(?:#![^\n]*\n)?(?:#[^\n]*coding[:=][^\n]*\n)?/)![0];
  return prefix + header.join(newline) + body.slice(prefix.length);
}

/**
 * 复制给 AI 的硬件护栏 Prompt：基于当前合法解生成 Markdown 约束说明，
 * 锁定已分配 GPIO，并列出 Flash / Strapping / ADC2 / 供电轨等硬性规则。
 */
export function buildGuardrailPrompt(result: PinRerouteResult, caps: BoardCapabilities): string {
  const out: string[] = [];
  out.push('# ESP32 硬件护栏约束（PinConflict 自动生成）');
  out.push('');
  out.push('你正在为 ESP32 编写/修改固件。必须严格遵守下方已锁定的引脚分配与硬件规则，不得擅自更换 GPIO。');
  out.push('');
  out.push('## 已锁定引脚分配（来自 CSP 合法解）');
  if (result.solved && !result.unsat) {
    out.push('| 信号 | 宏名 | 外设 | 模式 | GPIO | 供电轨 | PWM / Timer |');
    out.push('| --- | --- | --- | --- | --- | --- | --- |');
    for (const signal of result.reroutedConfig.signals) {
      const pwm =
        signal.mode === 'PWM'
          ? `${signal.pwmFreqHz ?? 0} Hz / LEDC Timer ${signal.pwmTimer ?? '-'}`
          : '—';
      out.push(
        `| ${signal.signalId} | ${signal.macroName} | ${signal.peripheral} | ${signal.mode} | GPIO ${signal.assignedPin} | ${signal.powerRail} | ${pwm} |`,
      );
    }
  } else {
    out.push(
      `- 当前无合法解：${result.unsat ? result.unsat.message : '未识别到可求解的信号'}。请勿凭空分配引脚，先解决冲突后再生成代码。`,
    );
  }
  out.push('');
  out.push('## 绝对禁止（ESP32 硬件红线）');
  out.push(
    `- Flash SPI 禁区：GPIO ${caps.flashForbiddenPins.join(', ')} 严禁占用或输出，否则上电无法启动。`,
  );
  const strappingKeys = Object.keys(caps.strappingPins);
  out.push(
    `- Strapping 启动引脚：GPIO ${strappingKeys.join(', ')} 不要接外设；${
      strappingKeys
        .map((key) => `GPIO ${key}（${caps.strappingPins[key]}）`)
        .join('；') || '无'
    }。`,
  );
  out.push(
    `- 只读输入引脚：GPIO ${caps.inputOnlyPins.join(', ')} 只能做 INPUT，禁止 OUTPUT / PWM / I2C。`,
  );
  out.push(
    `- Wi-Fi 与 ADC2：Wi-Fi 开启时 ADC 只允许使用 ADC1 [${caps.adc1Pins.join(', ')}]，禁止使用 ADC2 [${caps.adc2Pins.join(', ')}]。`,
  );
  out.push(
    `- 电平耐压：GPIO 逻辑耐压 ${caps.logicMaxV}V；任何 5V 逻辑信号必须先用电阻分压（如 1kΩ + 2kΩ）降到 ${caps.logicMaxV}V。`,
  );
  out.push(
    `- 供电能力：3.3V LDO 安全上限 ${caps.ldoSafeMa} mA（Wi-Fi TX 峰值 ${caps.wifiTxPeakMa} mA）；峰值电流 ≥150 mA 的外设（舵机/电机/继电器）必须走外部独立 5V 并与开发板共地 GND。`,
  );
  out.push(
    '- PWM Timer：LEDC Timer 仅 0..3 共 4 个，不同频率的 PWM 必须使用互不相同的 Timer，同频可共用。',
  );
  out.push('');
  if (result.solved && !result.unsat) {
    const notes: string[] = [];
    for (const fix of result.voltageDividerFixes) {
      notes.push(`${fix.macroName}：${fix.fromV}V → ${fix.toV}V，${fix.suggestion}`);
    }
    for (const signal of result.reroutedConfig.signals) {
      if (signal.powerRail === 'EXT_5V') {
        notes.push(`${signal.macroName}：使用 EXT_5V 外部独立 5V 供电并与开发板共地`);
      }
    }
    if (notes.length > 0) {
      out.push('## 接线与供电要求');
      for (const note of notes) out.push(`- ${note}`);
      out.push('');
    }
    out.push('## 代码输出要求');
    out.push('- 直接使用上表锁定的 GPIO 编号或宏名，不要新增/改动引脚。');
    out.push('- 保留引脚注释，并在文件头列出分压/外接供电说明。');
    out.push('- 输出完整可编译/可烧录代码，不要省略 setup/loop 或初始化逻辑。');
  }
  return `${out.join('\n')}\n`;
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
