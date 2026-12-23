# E2E 验收与截帧缺陷记录

- 验收方式：Playwright（Chromium headless，1920×1080 与 1440×900 双视口）
- 用例文件：`tests/e2e/pin_conflict.e2e.spec.ts`
- 截帧脚本：`scripts/capture_shots.ts`（`npm run shots`，输出 `verify_shots/`）
- 内核口径与原有 6 条单测期望值未改动。

## 已修复

| 编号 | 发现 | 根因 | 修复与验证 |
|---|---|---|---|
| F-01 | 新增 E2E 用例后被 Vitest 默认 `*.spec.ts` 规则收集，`npm test` 会执行 Playwright 用例并报错 | `vitest.config.ts` 未排除 `tests/e2e/**` | 在 `vitest.config.ts` 设置 `include: ['tests/**/*.spec.ts']` 与 `exclude: ['tests/e2e/**', ...]`；`npm test` 恢复原有 6 条单测全绿 |
| F-02 | 自然语言清单编译后切回预设，左栏仍保留上一次编译的 `.notes` 与“编译方式：零 Key 正则词典降级”提示，与“当前数据源：预设”矛盾 | `selectPreset` 未清理 `bomNotes` / `bomFallback` 状态 | `src/ui/main.ts` 的 `selectPreset` 清空两项状态；E2E 增加切回预设后提示消失断言并通过 |
| F-03 | 1440 视口下中栏引脚表数值列词内断行：`3V3_LDO` 被拆成 `3V3_L` / `DO`，`50 Hz / T0`、`25000 Hz / T0` 多行折断 | 9 列表格受列宽挤压，数值单元格未禁止换行 | 为引脚 / 模式 / PWM / 电平 / 供电轨 / 峰值电流单元格增加 `.cell-nowrap`，同时把中栏栅格比例调为 `1.15fr`、单元格内边距收紧为 `5px`；重截 `verify_shots/` 确认数值不再断词 |
| F-04 | 并行验收时 E2E 访问 4175 端口得到“反例实验室 · Counterexample Lab”，用例全部失败 | 固定端口与工作区内其他项目的 dev server 冲突，且 `reuseExistingServer: true` 静默复用了错误应用 | `playwright.config.ts` 改用独立端口 4317 并关闭复用（`reuseExistingServer: false`）；截帧脚本改用端口 4318 并增加 `h1 === PinConflict` 校验 |
| F-05 | 复制按钮的剪贴板内容与 `pins.h` 预览逐字比较失败（每行多出空白差异） | Windows 剪贴板会把 LF 规范化为 CRLF，属于平台行为，应用写入内容本身正确 | E2E 断言比较前将 `\r\n` 归一化为 `\n`；按钮“已复制”反馈与内容一致性校验通过 |
| F-06 | 容量溢出无解场景（16 条输出信号争抢 15 个安全引脚）调用 `reroutePins` 长时间卡死 | CSP 求解器只检查已赋值约束，无前向检查 / 全局 all-diff，证明 16 变量 15 值无解需枚举海量排列 | `src/core/pinRerouter.ts` 在进入求解器前做二分图最大匹配 + 交替可达求霍尔见证子集，并按不同频率 PWM 种类数 > 4 预检 Timer 容量；命中后直接返回 `unsat` 诊断。16 信号容量无解与 5 频率 Timer 无解均毫秒级返回，单测断言 `solveMs < 500` |
| F-07 | 无解时 `reroutedConfig` 仍返回原始配置（含 Flash/Strapping/重复等非法引脚），且 UI 只显示“仍有残余冲突”，不列出无解约束 | 求解失败分支直接复用入参 `config`，UI 未消费 `musConstraintIds` | 无解时返回空 `reroutedConfig.signals`、空 `pinAssignments`/`macroAssignments`、空 `pinsHeader`；新增 `PinUnsatInfo`（kind / message / signalIds / constraintIds / required / available）；UI 展示“无可行解 · 约束不可满足”、冲突信号、资源需求与约束集，隐藏重路由表并禁用复制/下载 |
| F-08 | 空文本或仅写 `ESP32` 时仍显示绿色“无冲突 · 已求解”，并生成看似有效的 `pins.h` | 空信号列表被 CSP 视为可满足，UI 缺少空态分支 | 内核空信号列表 `solved=false`；BOM 编译器为空输入、未识别从句输出明确 notes；UI 增加“未识别到外设信号”警告横幅与空态说明，禁用导出按钮并显示未生成 `pins.h` |
| F-09 | `GPIO 99` / `GPIO 100` 越界引脚被静默过滤并回退到默认引脚，用户无从得知 | `GPIO_PATTERN` 只匹配 1–2 位数字，`extractGpios` 过滤越界值但不记录告警 | 改为匹配完整数字并区分有效/越界；越界时写入 notes 告警，若从句无有效 GPIO 则跳过该从句，不静默套用默认引脚；混合有效/越界时保留有效 GPIO 并告警 |
| F-10 | 宏名重复、为空或含非法字符时 `pins.h` 生成重复/非法 `#define` | `generatePinsHeader` 直接拼接 `signal.macroName` | 新增 `normalizeMacroName`：清洗非法字符、空名补 `PIN_SIGNAL_n`、数字开头补 `PIN_`、重复名追加 `_2` 后缀；`reroutedConfig.signals` 与 `macroAssignments` 同步使用规范化宏名，4 条极端宏名生成 4 条唯一合法 C 宏 |

## 未修复

| 编号 | 事项 | 原因 / 现状 |
|---|---|---|
| U-01 | 通用 `CspSolver` 未实现全局 all-different / 前向检查，若直接以病态不可满足实例调用仍可能指数回溯 | 当前 `reroutePins` 的约束模型（引脚互异 + PWM 频率隔离）已由二分图匹配与频率计数在求解前完整判定无解，产品路径不再触发；通用求解器改造影响面较大，留待后续 |
| U-02 | Timer 容量无解无法通过 UI 的自然语言 BOM 词典触发 | 内置词典仅有 50Hz / 2kHz / 20kHz / 25kHz 四种频率，无法构造第 5 种；内核单测已覆盖 5 频率无解返回，UI 无解分支由 16 信号容量场景 E2E 覆盖 |

## 待定

| 编号 | 事项 | 说明 / 后续建议 |
|---|---|---|
| P-01 | 1440 下中栏 9 列表格宽度仍略超容器（约 632px vs 587px） | 已通过 `.table-wrap` 横向滚动承载并消除词内断行；是否精简列、调整字号或改为卡片化展示待产品确认 |
| P-02 | 1920×1080 整页内容高度恰等于视口高度，无法通过滚动区分阶段画面 | 截帧脚本阶段 2/3 改为右侧结果区与 `pins.h` 区的局部裁剪帧，两个视口下三阶段画面均可区分 |
| P-03 | 紧凑断点（< 1100px 单列）未纳入自动验收 | 本次强制验收范围为 1920×1080 与 1440×900，建议后续补一条紧凑视口回归用例 |

## 验收覆盖摘要

- 三套预设切换：预设 1 五类冲突（`INPUT_ONLY_OUTPUT` / `LDO_OVERCURRENT` / `STRAPPING_PIN` / `VOLTAGE_5V_BURN` / `WIFI_ADC2_CONFLICT`）；预设 2 含 `FLASH_PIN_FORBIDDEN`（`RELAY_CTRL` / GPIO 6）与 `PWM_TIMER_FREQ_COLLISION`（`FAN_PWM=25000Hz` 与 `BUZZER_PWM=2000Hz`）；预设 3 五类冲突；三套预设重路由后残余冲突均为 0，状态横幅为绿色（`is-ok` 且背景/文字色为绿色 token）。
- `pins.h` 预览：含 `#pragma once` 与 6 条 `#define PIN_*` 宏；复制按钮写入剪贴板并反馈“已复制”；下载按钮触发 `pins.h` 下载，文件内容与预览一致。
- 自然语言清单：输入“Wi-Fi 温室：风扇 PWM GPIO16，蜂鸣器 GPIO17，土壤传感器 GPIO27”走零键本地词典降级，重算为 3 条信号 / 2 条冲突，重路由后 0 冲突；切回预设清除降级提示并恢复 6 条信号。
- 截帧：`verify_shots/` 下 8 张（4 阶段 × 2 视口），覆盖冲突检出、重路由后 0 冲突、`pins.h` 展示与自然语言降级重算。

## 边界与异常验收摘要（新增）

- 单测 `tests/pin_conflict_edge.spec.ts`（8 条）：
  - 容量无解：16 条输出信号 > 15 个安全输出引脚，返回 `PIN_CAPACITY`，`required=16`、`available=15`、16 个冲突信号、120 条 `alldiff:*` 约束，无非法引脚 / 部分解；7 条 ADC 信号在 Wi-Fi 下 > 6 个 ADC1 引脚同样返回容量无解。
  - Timer 无解：5 种不同频率 PWM > 4 个 LEDC Timer，返回 `PWM_TIMER_CAPACITY`，5 个冲突信号、10 条 `timer_isolation:*` 约束；4 种频率可解且 4 个 Timer 互异。
  - 边界：单个信号（冲突引脚可重路由、安全引脚保持不变）；恰好占满 15 个合法输出引脚全部求解且互异；2 条 5V 输入信号全部生成分压修正建议并写入 `pins.h`。
  - 极端宏名：重复 / 空 / 数字开头 / 含空格宏名规范化为 `PIN_DUP`、`PIN_DUP_2`、`PIN_SIGNAL_3`、`PIN_9BAD_NAME`，`#define` 全部合法且唯一。
  - 非法 BOM：空文本、仅 `ESP32`、未知元件、重复声明（自动生成唯一 `signalId` / 宏名）、`GPIO 99` / `GPIO 100` 越界告警并跳过、混合有效/越界引脚告警。
- E2E `tests/e2e/pin_conflict_edge.e2e.spec.ts`（3 条 × 2 视口）：覆盖 16 信号容量无解 UI 展示与导出禁用、5 类非法 BOM 输入的空态/告警/重复声明/越界处理、单信号 / 满 15 引脚 / 5V 全分压边界；页面无 `pageerror`。
