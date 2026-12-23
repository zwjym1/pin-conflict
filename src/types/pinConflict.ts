export type PinMode = 'PWM' | 'OUTPUT' | 'INPUT' | 'ADC' | 'I2C_SDA' | 'I2C_SCL';

export type PowerRail = '3V3_LDO' | 'EXT_5V';

export type ConflictType =
  | 'FLASH_PIN_FORBIDDEN'
  | 'INPUT_ONLY_OUTPUT'
  | 'STRAPPING_PIN'
  | 'WIFI_ADC2_CONFLICT'
  | 'VOLTAGE_5V_BURN'
  | 'PIN_DUPLICATE'
  | 'PWM_TIMER_FREQ_COLLISION'
  | 'LDO_OVERCURRENT';

export interface PeripheralPinReq {
  signalId: string;
  macroName: string;
  peripheral: string;
  mode: PinMode;
  assignedPin: number;
  pwmFreqHz: number | null;
  pwmTimer: number | null;
  logicVoltageV: number;
  powerRail: PowerRail;
  peakCurrentMa: number;
  /** 是否已通过外部电阻分压将逻辑电平降至 3.3V 安全范围 */
  voltageDividerApplied?: boolean;
}

export interface BoardCapabilities {
  board: string;
  ldoSafeMa: number;
  wifiTxPeakMa: number;
  logicMaxV: number;
  flashForbiddenPins: number[];
  inputOnlyPins: number[];
  strappingPins: Record<string, string>;
  adc1Pins: number[];
  adc2Pins: number[];
  safeOutputPins: number[];
}

export interface HardwareProjectConfig {
  presetId: string;
  name: string;
  wifiEnabled: boolean;
  expectedConflictTypes?: ConflictType[];
  signals: PeripheralPinReq[];
}

export interface PinConflictItem {
  conflictType: ConflictType;
  severity: 'critical' | 'error' | 'warning';
  signalIds: string[];
  pins: number[];
  message: string;
  suggestion: string;
}

export interface PinConflictPresetPayload {
  project: string;
  kernel: string;
  boardCapabilities: BoardCapabilities;
  presets: HardwareProjectConfig[];
}

export interface CspSolveStats {
  nodesVisited: number;
  backtracks: number;
  prunedValues: number;
}

export interface PwmTimerAssignment {
  signalId: string;
  macroName: string;
  pwmFreqHz: number;
  pwmTimer: number;
}

export interface VoltageDividerFix {
  signalId: string;
  macroName: string;
  fromV: number;
  toV: number;
  suggestion: string;
}

export type PinUnsatKind = 'PIN_CAPACITY' | 'PWM_TIMER_CAPACITY' | 'CSP_UNSAT';

export interface PinUnsatInfo {
  kind: PinUnsatKind;
  message: string;
  /** 导致无解的核心信号集合（容量不足时为霍尔见证子集） */
  signalIds: string[];
  /** 导致无解的约束 ID 集合 */
  constraintIds: string[];
  required: number;
  available: number;
}

export interface PinRerouteResult {
  presetId: string;
  name: string;
  preConflicts: PinConflictItem[];
  postConflicts: PinConflictItem[];
  reroutedConfig: HardwareProjectConfig;
  pinAssignments: Record<string, number>;
  macroAssignments: Record<string, number>;
  pwmTimers: PwmTimerAssignment[];
  migratedTo5V: string[];
  voltageDividerFixes: VoltageDividerFix[];
  pinsHeader: string;
  solved: boolean;
  solveMs: number;
  solverStats: CspSolveStats;
  musConstraintIds: string[];
  /** 无可行解时的明确诊断；可行时为 null */
  unsat: PinUnsatInfo | null;
}
