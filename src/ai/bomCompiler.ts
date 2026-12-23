import type {
  HardwareProjectConfig,
  PeripheralPinReq,
  PinMode,
  PowerRail,
} from '../types/pinConflict';

export interface BomCompileOptions {
  apiKey?: string;
  presetId?: string;
  name?: string;
  model?: string;
  endpoint?: string;
}

export interface BomCompileResult {
  config: HardwareProjectConfig;
  fallbackUsed: boolean;
  notes: string[];
  rawText: string;
}

interface SignalDraft {
  signalId: string;
  macroName: string;
  peripheral: string;
  mode: PinMode;
  defaultPin: number;
  pwmFreqHz: number | null;
  pwmTimer: number | null;
  logicVoltageV: number;
  powerRail: PowerRail;
  peakCurrentMa: number;
}

type PeripheralKind =
  | 'servo'
  | 'oled'
  | 'hc_sr04'
  | 'soil_adc'
  | 'weight_adc'
  | 'buzzer'
  | 'fan'
  | 'motor';

const PERIPHERAL_PATTERNS: Array<{ kind: PeripheralKind; pattern: RegExp }> = [
  { kind: 'oled', pattern: /oled|ssd1306/i },
  { kind: 'hc_sr04', pattern: /hc-?sr04|超声波|超声/i },
  { kind: 'servo', pattern: /sg90|mg90s?|舵机|servo/i },
  { kind: 'soil_adc', pattern: /土壤|soil/i },
  { kind: 'weight_adc', pattern: /称重|weight/i },
  { kind: 'buzzer', pattern: /蜂鸣器|buzzer/i },
  { kind: 'fan', pattern: /风扇|fan/i },
  { kind: 'motor', pattern: /电机|motor/i },
];

const GPIO_PATTERN = /(?:GPIO|IO|引脚)\s*(\d+)/gi;
const ESP32_GPIO_MAX = 39;

function makeDraft(
  kind: PeripheralKind,
  text: string,
  dualMotor: boolean,
): SignalDraft[] {
  switch (kind) {
    case 'servo': {
      const isMg90s = /mg90s?/i.test(text);
      return [
        {
          signalId: 'SERVO_PWM',
          macroName: 'PIN_SERVO_PWM',
          peripheral: isMg90s ? 'MG90S_Servo' : 'SG90_Servo',
          mode: 'PWM',
          defaultPin: 34,
          pwmFreqHz: 50,
          pwmTimer: 0,
          logicVoltageV: 3.3,
          powerRail: '3V3_LDO',
          peakCurrentMa: isMg90s ? 350 : 450,
        },
      ];
    }
    case 'oled':
      return [
        {
          signalId: 'OLED_SDA',
          macroName: 'PIN_OLED_SDA',
          peripheral: 'SSD1306_OLED',
          mode: 'I2C_SDA',
          defaultPin: 21,
          pwmFreqHz: null,
          pwmTimer: null,
          logicVoltageV: 3.3,
          powerRail: '3V3_LDO',
          peakCurrentMa: 25,
        },
        {
          signalId: 'OLED_SCL',
          macroName: 'PIN_OLED_SCL',
          peripheral: 'SSD1306_OLED',
          mode: 'I2C_SCL',
          defaultPin: 22,
          pwmFreqHz: null,
          pwmTimer: null,
          logicVoltageV: 3.3,
          powerRail: '3V3_LDO',
          peakCurrentMa: 0,
        },
      ];
    case 'hc_sr04':
      return [
        {
          signalId: 'TRIG_OUT',
          macroName: 'PIN_SONAR_TRIG',
          peripheral: 'HC_SR04',
          mode: 'OUTPUT',
          defaultPin: 18,
          pwmFreqHz: null,
          pwmTimer: null,
          logicVoltageV: 3.3,
          powerRail: 'EXT_5V',
          peakCurrentMa: 15,
        },
        {
          signalId: 'ECHO_IN',
          macroName: 'PIN_SONAR_ECHO',
          peripheral: 'HC_SR04',
          mode: 'INPUT',
          defaultPin: 19,
          pwmFreqHz: null,
          pwmTimer: null,
          logicVoltageV: 5.0,
          powerRail: 'EXT_5V',
          peakCurrentMa: 0,
        },
      ];
    case 'soil_adc':
      return [
        {
          signalId: 'SOIL_ADC',
          macroName: 'PIN_SOIL_MOISTURE',
          peripheral: 'Soil_Sensor',
          mode: 'ADC',
          defaultPin: 27,
          pwmFreqHz: null,
          pwmTimer: null,
          logicVoltageV: 3.3,
          powerRail: '3V3_LDO',
          peakCurrentMa: 10,
        },
      ];
    case 'weight_adc':
      return [
        {
          signalId: 'BOWL_ADC',
          macroName: 'PIN_BOWL_WEIGHT',
          peripheral: 'Weight_Sensor',
          mode: 'ADC',
          defaultPin: 14,
          pwmFreqHz: null,
          pwmTimer: null,
          logicVoltageV: 3.3,
          powerRail: '3V3_LDO',
          peakCurrentMa: 15,
        },
      ];
    case 'buzzer':
      return [
        {
          signalId: 'BUZZER_PWM',
          macroName: 'PIN_ALARM_BUZZER',
          peripheral: 'Passive_Buzzer',
          mode: 'PWM',
          defaultPin: 17,
          pwmFreqHz: 2000,
          pwmTimer: 0,
          logicVoltageV: 3.3,
          powerRail: '3V3_LDO',
          peakCurrentMa: 30,
        },
      ];
    case 'fan':
      return [
        {
          signalId: 'FAN_PWM',
          macroName: 'PIN_COOLING_FAN',
          peripheral: 'PWM_Fan',
          mode: 'PWM',
          defaultPin: 16,
          pwmFreqHz: 25000,
          pwmTimer: 0,
          logicVoltageV: 3.3,
          powerRail: 'EXT_5V',
          peakCurrentMa: 200,
        },
      ];
    case 'motor':
      if (dualMotor) {
        return [
          {
            signalId: 'MOTOR_L',
            macroName: 'PIN_MOTOR_L_PWM',
            peripheral: 'DC_Motor_L',
            mode: 'PWM',
            defaultPin: 25,
            pwmFreqHz: 20000,
            pwmTimer: 0,
            logicVoltageV: 3.3,
            powerRail: 'EXT_5V',
            peakCurrentMa: 600,
          },
          {
            signalId: 'MOTOR_R',
            macroName: 'PIN_MOTOR_R_PWM',
            peripheral: 'DC_Motor_R',
            mode: 'PWM',
            defaultPin: 26,
            pwmFreqHz: 20000,
            pwmTimer: 0,
            logicVoltageV: 3.3,
            powerRail: 'EXT_5V',
            peakCurrentMa: 600,
          },
        ];
      }
      return [
        {
          signalId: 'MOTOR_PWM',
          macroName: 'PIN_MOTOR_PWM',
          peripheral: 'DC_Motor',
          mode: 'PWM',
          defaultPin: 25,
          pwmFreqHz: 20000,
          pwmTimer: 0,
          logicVoltageV: 3.3,
          powerRail: 'EXT_5V',
          peakCurrentMa: 600,
        },
      ];
  }
}

function extractGpios(clause: string): { valid: number[]; invalid: number[] } {
  const valid: number[] = [];
  const invalid: number[] = [];
  GPIO_PATTERN.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = GPIO_PATTERN.exec(clause)) !== null) {
    const pin = Number(match[1]);
    if (!Number.isInteger(pin)) continue;
    if (pin >= 0 && pin <= ESP32_GPIO_MAX) {
      if (!valid.includes(pin)) valid.push(pin);
    } else if (!invalid.includes(pin)) {
      invalid.push(pin);
    }
  }
  return { valid, invalid };
}

function detectKinds(clause: string): PeripheralKind[] {
  const found: Array<{ kind: PeripheralKind; index: number }> = [];
  for (const { kind, pattern } of PERIPHERAL_PATTERNS) {
    const match = pattern.exec(clause);
    if (match) found.push({ kind, index: match.index });
  }
  return found.sort((a, b) => a.index - b.index).map((item) => item.kind);
}

/** 零 Key 本地确定性外设词典编译：自然语言硬件清单 -> HardwareProjectConfig */
export function compileHardwareBomLocal(
  text: string,
  opts: Pick<BomCompileOptions, 'presetId' | 'name'> = {},
): BomCompileResult {
  if (text.trim().length === 0) {
    return {
      config: {
        presetId: opts.presetId ?? 'compiled_bom',
        name: opts.name ?? 'Compiled Hardware BOM',
        wifiEnabled: false,
        signals: [],
      },
      fallbackUsed: true,
      notes: ['本地词典：输入为空，未生成任何信号'],
      rawText: text,
    };
  }

  const notes: string[] = [];
  const wifiEnabled = /wi-?fi|wifi|无线|联网/i.test(text);
  notes.push(wifiEnabled ? '本地词典：检测到 Wi-Fi 开启' : '本地词典：未检测到 Wi-Fi');

  const clauses = text
    .split(/[，,;；。\n]/)
    .map((clause) => clause.trim())
    .filter((clause) => clause.length > 0);

  const drafts: SignalDraft[] = [];
  const usedSignalIds = new Map<string, number>();
  const usedMacroNames = new Map<string, number>();

  const uniqueKey = (base: string, counts: Map<string, number>): string => {
    const count = (counts.get(base) ?? 0) + 1;
    counts.set(base, count);
    return count === 1 ? base : `${base}_${count}`;
  };

  for (const clause of clauses) {
    const kinds = detectKinds(clause);
    if (kinds.length === 0) {
      if (!/^(wi-?fi|wifi|无线|联网)$/i.test(clause)) {
        notes.push(`本地词典：从句 "${clause}" 未匹配到已知外设，已忽略`);
      }
      continue;
    }
    const { valid: gpios, invalid: invalidGpios } = extractGpios(clause);
    if (invalidGpios.length > 0) {
      notes.push(
        `本地词典：从句 "${clause}" 中的 GPIO ${invalidGpios.join(', ')} 超出 ESP32 有效范围 0..${ESP32_GPIO_MAX}`,
      );
    }
    if (gpios.length === 0 && invalidGpios.length > 0) {
      notes.push(`本地词典：从句 "${clause}" 无有效 GPIO，已跳过该从句`);
      continue;
    }
    let gpioCursor = 0;

    for (const kind of kinds) {
      const dualMotor = kind === 'motor' && /双电机|两个电机|双路电机|dual\s*motor/i.test(clause);
      const localDrafts = makeDraft(kind, clause, dualMotor);
      for (const draft of localDrafts) {
        const pin = gpioCursor < gpios.length ? gpios[gpioCursor++] : draft.defaultPin;
        const signalId = uniqueKey(draft.signalId, usedSignalIds);
        const macroName = uniqueKey(draft.macroName, usedMacroNames);
        drafts.push({ ...draft, signalId, macroName, defaultPin: pin });
      }
    }

    if (gpios.length > 0) {
      notes.push(`本地词典：从句 "${clause}" 抽取 GPIO [${gpios.join(', ')}]`);
    }
  }

  const signals: PeripheralPinReq[] = drafts.map((draft) => ({
    signalId: draft.signalId,
    macroName: draft.macroName,
    peripheral: draft.peripheral,
    mode: draft.mode,
    assignedPin: draft.defaultPin,
    pwmFreqHz: draft.pwmFreqHz,
    pwmTimer: draft.pwmTimer,
    logicVoltageV: draft.logicVoltageV,
    powerRail: draft.powerRail,
    peakCurrentMa: draft.peakCurrentMa,
  }));

  if (signals.length === 0) {
    notes.push('本地词典：未识别到外设，返回空信号清单');
  } else {
    notes.push(`本地词典：识别到 ${signals.length} 条信号`);
  }

  return {
    config: {
      presetId: opts.presetId ?? 'compiled_bom',
      name: opts.name ?? 'Compiled Hardware BOM',
      wifiEnabled,
      signals,
    },
    fallbackUsed: true,
    notes,
    rawText: text,
  };
}

async function compileHardwareBomRemote(
  text: string,
  opts: BomCompileOptions,
): Promise<HardwareProjectConfig | null> {
  const endpoint = opts.endpoint ?? 'https://api.openai.com/v1/chat/completions';
  const response = await fetch(endpoint, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Authorization: `Bearer ${opts.apiKey}`,
    },
    body: JSON.stringify({
      model: opts.model ?? 'gpt-4o-mini',
      temperature: 0,
      messages: [
        {
          role: 'system',
          content:
            'You compile a natural-language ESP32 hardware BOM into strict JSON: ' +
            '{"presetId":string,"name":string,"wifiEnabled":boolean,"signals":[{"signalId":string,' +
            '"macroName":string,"peripheral":string,"mode":"PWM"|"OUTPUT"|"INPUT"|"ADC"|"I2C_SDA"|"I2C_SCL",' +
            '"assignedPin":number,"pwmFreqHz":number|null,"pwmTimer":number|null,"logicVoltageV":number,' +
            '"powerRail":"3V3_LDO"|"EXT_5V","peakCurrentMa":number}]}. Reply with JSON only.',
        },
        { role: 'user', content: text },
      ],
    }),
  });
  if (!response.ok) return null;
  const data = (await response.json()) as {
    choices?: Array<{ message?: { content?: string } }>;
  };
  const content = data.choices?.[0]?.message?.content;
  if (!content) return null;
  const parsed = JSON.parse(content) as HardwareProjectConfig;
  if (!parsed || !Array.isArray(parsed.signals)) return null;
  return {
    ...parsed,
    presetId: opts.presetId ?? parsed.presetId ?? 'compiled_bom',
    name: opts.name ?? parsed.name ?? 'Compiled Hardware BOM',
    wifiEnabled: Boolean(parsed.wifiEnabled),
  };
}

/** 自然语言硬件清单 -> HardwareProjectConfig；无 API Key 或远程失败时走零 Key 本地词典降级 */
export async function compileHardwareBom(
  text: string,
  opts: BomCompileOptions = {},
): Promise<BomCompileResult> {
  if (opts.apiKey && opts.apiKey.trim().length > 0) {
    try {
      const remote = await compileHardwareBomRemote(text, opts);
      if (remote) {
        return {
          config: remote,
          fallbackUsed: false,
          notes: ['远程 LLM 编译成功'],
          rawText: text,
        };
      }
    } catch {
      // 远程失败时静默降级到本地确定性词典
    }
  }
  return compileHardwareBomLocal(text, opts);
}
