// 保存为 scripts/generate_pin_conflict_presets.mjs 并执行: node scripts/generate_pin_conflict_presets.mjs
import fs from 'node:fs';
import path from 'node:path';

const sig = (signalId, macroName, peripheral, mode, assignedPin, opts = {}) => ({
  signalId,
  macroName,
  peripheral,
  mode,
  assignedPin,
  pwmFreqHz: opts.pwmFreqHz ?? null,
  pwmTimer: opts.pwmTimer ?? null,
  logicVoltageV: opts.logicVoltageV ?? 3.3,
  powerRail: opts.powerRail ?? '3V3_LDO',
  peakCurrentMa: opts.peakCurrentMa ?? 10.0,
});

const payload = {
  project: 'pin_conflict',
  kernel: 'kernel_b',
  boardCapabilities: {
    board: 'ESP32_DEVKITC_WROOM32',
    ldoSafeMa: 500.0,
    wifiTxPeakMa: 240.0,
    logicMaxV: 3.3,
    flashForbiddenPins: [6, 7, 8, 9, 10, 11],
    inputOnlyPins: [34, 35, 36, 39],
    strappingPins: {
      '0': 'BOOT mode strapping (must be HIGH on normal boot)',
      '2': 'Flashing strapping (must be LOW/floating during upload)',
      '12': 'MTDI flash voltage strapping (HIGH sets 1.8V flash -> boot failure!)',
      '15': 'MTDO boot log strapping',
    },
    adc1Pins: [32, 33, 34, 35, 36, 39],
    adc2Pins: [0, 2, 4, 12, 13, 14, 15, 25, 26, 27],
    safeOutputPins: [4, 13, 14, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33],
  },
  presets: [
    {
      presetId: 'preset_1',
      name: '智能宠物喂食器 (Wi-Fi+舵机+OLED+超声)',
      wifiEnabled: true,
      expectedConflictTypes: ['INPUT_ONLY_OUTPUT', 'STRAPPING_PIN', 'WIFI_ADC2_CONFLICT', 'VOLTAGE_5V_BURN', 'LDO_OVERCURRENT'],
      signals: [
        sig('SERVO_PWM', 'PIN_FEEDER_SERVO', 'SG90_Servo', 'PWM', 34, { pwmFreqHz: 50, pwmTimer: 0, peakCurrentMa: 450.0 }),
        sig('OLED_SDA', 'PIN_OLED_SDA', 'SSD1306_OLED', 'I2C_SDA', 12, { peakCurrentMa: 25.0 }),
        sig('OLED_SCL', 'PIN_OLED_SCL', 'SSD1306_OLED', 'I2C_SCL', 22, { peakCurrentMa: 0.0 }),
        sig('BOWL_ADC', 'PIN_BOWL_WEIGHT', 'Weight_Sensor', 'ADC', 14, { peakCurrentMa: 15.0 }),
        sig('TRIG_OUT', 'PIN_SONAR_TRIG', 'HC_SR04', 'OUTPUT', 18, { powerRail: 'EXT_5V', peakCurrentMa: 15.0 }),
        sig('ECHO_IN', 'PIN_SONAR_ECHO', 'HC_SR04', 'INPUT', 19, { logicVoltageV: 5.0, powerRail: 'EXT_5V', peakCurrentMa: 0.0 }),
      ],
    },
    {
      presetId: 'preset_2',
      name: '物联网温室监控站 (Wi-Fi+风扇+蜂鸣器+土壤ADC)',
      wifiEnabled: true,
      expectedConflictTypes: ['WIFI_ADC2_CONFLICT', 'PWM_TIMER_FREQ_COLLISION', 'FLASH_PIN_FORBIDDEN', 'STRAPPING_PIN'],
      signals: [
        sig('SOIL_ADC', 'PIN_SOIL_MOISTURE', 'Soil_Sensor', 'ADC', 27, { peakCurrentMa: 10.0 }),
        sig('FAN_PWM', 'PIN_COOLING_FAN', 'PWM_Fan', 'PWM', 16, { pwmFreqHz: 25000, pwmTimer: 0, powerRail: 'EXT_5V', peakCurrentMa: 200.0 }),
        sig('BUZZER_PWM', 'PIN_ALARM_BUZZER', 'Passive_Buzzer', 'PWM', 17, { pwmFreqHz: 2000, pwmTimer: 0, peakCurrentMa: 30.0 }),
        sig('RELAY_CTRL', 'PIN_PUMP_RELAY', 'Relay_5V', 'OUTPUT', 6, { powerRail: 'EXT_5V', peakCurrentMa: 70.0 }),
        sig('OLED_SDA', 'PIN_OLED_SDA', 'SSD1306_OLED', 'I2C_SDA', 21, { peakCurrentMa: 25.0 }),
        sig('OLED_SCL', 'PIN_OLED_SCL', 'SSD1306_OLED', 'I2C_SCL', 0, { peakCurrentMa: 0.0 }),
      ],
    },
    {
      presetId: 'preset_3',
      name: '桌面 AI 语音小车 (Wi-Fi+双电机+云台舵机+电量ADC)',
      wifiEnabled: true,
      expectedConflictTypes: ['INPUT_ONLY_OUTPUT', 'PWM_TIMER_FREQ_COLLISION', 'WIFI_ADC2_CONFLICT', 'STRAPPING_PIN', 'LDO_OVERCURRENT'],
      signals: [
        sig('MOTOR_L', 'PIN_MOTOR_L_PWM', 'DC_Motor_L', 'PWM', 35, { pwmFreqHz: 20000, pwmTimer: 1, powerRail: 'EXT_5V', peakCurrentMa: 600.0 }),
        sig('MOTOR_R', 'PIN_MOTOR_R_PWM', 'DC_Motor_R', 'PWM', 25, { pwmFreqHz: 20000, pwmTimer: 1, powerRail: 'EXT_5V', peakCurrentMa: 600.0 }),
        sig('PAN_SERVO', 'PIN_PAN_SERVO', 'MG90S_Servo', 'PWM', 23, { pwmFreqHz: 50, pwmTimer: 1, peakCurrentMa: 350.0 }),
        sig('BATT_ADC', 'PIN_BATT_SENSE', 'Voltage_Divider', 'ADC', 26, { peakCurrentMa: 5.0 }),
        sig('OLED_SDA', 'PIN_OLED_SDA', 'SSD1306_OLED', 'I2C_SDA', 12, { peakCurrentMa: 25.0 }),
        sig('OLED_SCL', 'PIN_OLED_SCL', 'SSD1306_OLED', 'I2C_SCL', 22, { peakCurrentMa: 0.0 }),
      ],
    },
  ],
};

fs.mkdirSync('data', { recursive: true });
fs.writeFileSync(path.join('data', 'pin_conflict_presets_payload.json'), JSON.stringify(payload, null, 2), 'utf-8');
console.log('Generated data/pin_conflict_presets_payload.json successfully.');
