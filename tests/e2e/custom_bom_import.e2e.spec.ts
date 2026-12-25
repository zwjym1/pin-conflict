import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

import {
  expectDiagnosticsClean,
  expectNoHorizontalOverflow,
  openApp,
  openSourceFold,
  openTab,
  trackDiagnostics,
  waitSettled,
} from "./helpers";

const SAMPLE_PATH = fileURLToPath(
  new URL("../../docs/sample-custom-bom.json", import.meta.url),
);

async function conflictTypes(page: Page): Promise<string[]> {
  const types = await page.locator(".conflict-card .conflict-type").allTextContents();
  return [...new Set(types.map((text) => text.trim()))].sort();
}

test.describe("PinConflict 预设 / 自定义导入 / 边界验收", () => {
  test("场景胶囊与预设切换：冲突类型、Diff 与 pins.h 严格对齐内核", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await openApp(page);

    await page.locator('#scene-select').selectOption('preset_1');
    await openSourceFold(page);
    await expect(page.locator('.preset-btn[data-preset-id="preset_1"]')).toHaveClass(/is-active/);
    await expect(page.locator(".conflict-card")).toHaveCount(5);
    expect(await conflictTypes(page)).toEqual([
      "INPUT_ONLY_OUTPUT",
      "LDO_OVERCURRENT",
      "STRAPPING_PIN",
      "VOLTAGE_5V_BURN",
      "WIFI_ADC2_CONFLICT",
    ]);
    await expect(page.locator(".status-banner .verified-count")).toHaveText("0 项残余");
    await expect(page.locator(".status-banner .risk-count")).toHaveText("5 项风险");
    await expect(page.locator(".status-banner .status-sub")).toContainText("未修改实物");
    expect(await page.locator(".diff-row.is-changed").count()).toBeGreaterThan(0);
    await expect(page.locator(".fix-list")).toContainText("迁移至 EXT_5V：SERVO_PWM");
    await expect(page.locator(".fix-list")).toContainText("PIN_SONAR_ECHO 分压修正：5V → 3.3V");
    await expectNoHorizontalOverflow(page, "预设 1 诊断");

    // 预设 2：Flash 禁区 + PWM Timer 频率冲突
    await page.locator('.preset-btn[data-preset-id="preset_2"]').click();
    await waitSettled(page, 220);
    await expect(page.locator('.preset-btn[data-preset-id="preset_2"]')).toHaveClass(/is-active/);
    expect(await conflictTypes(page)).toEqual([
      "FLASH_PIN_FORBIDDEN",
      "PWM_TIMER_FREQ_COLLISION",
      "STRAPPING_PIN",
      "WIFI_ADC2_CONFLICT",
    ]);
    const flashCard = page.locator(".conflict-card", {
      has: page.locator(".conflict-type", { hasText: "FLASH_PIN_FORBIDDEN" }),
    });
    await expect(flashCard).toContainText("Flash SPI 禁区");
    await expect(flashCard).toContainText("RELAY_CTRL");
    await expect(flashCard).toContainText("GPIO 6");
    const pwmCard = page.locator(".conflict-card", {
      has: page.locator(".conflict-type", { hasText: "PWM_TIMER_FREQ_COLLISION" }),
    });
    await expect(pwmCard).toContainText("PWM Timer 频率冲突");
    await expect(pwmCard).toContainText("FAN_PWM=25000Hz");
    await expect(pwmCard).toContainText("BUZZER_PWM=2000Hz");
    await expect(page.locator(".status-banner .verified-count")).toHaveText("0 项残余");

    // 场景胶囊（顶栏）切换 -> 预设 3
    await page.locator("#scene-select").selectOption("preset_3");
    await waitSettled(page, 220);
    await expect(page.locator("#scene-select")).toHaveValue("preset_3");
    await expect(page.locator(".conflict-card")).toHaveCount(5);
    await expect(page.locator(".status-banner .verified-count")).toHaveText("0 项残余");

    // 导出 Tab：pins.h 与内核结果一致，可复制 / 下载
    await openTab(page, "export");
    const headerText = (await page.locator("pre.code-block").textContent()) ?? "";
    expect(headerText).toContain("#pragma once");
    expect(headerText).toMatch(/^#define PIN_[A-Z0-9_]+\s+\d+/m);
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('[data-action="download"]').click(),
    ]);
    expect(download.suggestedFilename()).toBe("pins.h");
    const filePath = await download.path();
    expect(filePath).toBeTruthy();
    const info = await stat(filePath as string);
    expect(info.size).toBeGreaterThan(100);
    expect(await readFile(filePath as string, "utf8")).toBe(headerText);
    await expectNoHorizontalOverflow(page, "预设导出");

    expectDiagnosticsClean(diagnostics);
  });

  test("自定义 JSON 文件导入、校验失败不改变当前配置、切回预设有序清理", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await openApp(page);
    await openSourceFold(page);
    const sourceFold = page.locator('details[data-fold="source"]');

    // 选择本地 JSON 文件导入
    await page.locator("#custom-json-file").setInputFiles(SAMPLE_PATH);
    await expect(page.locator(".topbar .custom-config-badge")).toHaveText("自定义配置");
    await expect(sourceFold).toContainText("当前数据源：自定义配置 · 自定义环境监测节点");
    await expect(page.locator(".conflict-card")).toHaveCount(6);
    expect(await conflictTypes(page)).toEqual([
      "INPUT_ONLY_OUTPUT",
      "LDO_OVERCURRENT",
      "PWM_TIMER_FREQ_COLLISION",
      "STRAPPING_PIN",
      "VOLTAGE_5V_BURN",
      "WIFI_ADC2_CONFLICT",
    ]);

    await openTab(page, "export");
    await expect(page.locator(".caps-grid")).toContainText("ESP32_CUSTOM_ENV_NODE");
    await expect(page.locator(".caps-grid")).toContainText("480 mA");
    const customHeader = (await page.locator("pre.code-block").textContent()) ?? "";
    expect(customHeader).toContain("#pragma once");
    expect(customHeader).toContain("#define PIN_CUSTOM_SERVO");
    expect(customHeader).toContain("#define PIN_CUSTOM_SOIL_ADC");
    expect(customHeader).toContain("ESP32_CUSTOM_ENV_NODE");

    // 切回预设 2，再粘贴非法 JSON：报错但不改变当前配置
    await openSourceFold(page);
    await page.locator('.preset-btn[data-preset-id="preset_2"]').click();
    await waitSettled(page, 220);
    await expect(page.locator(".topbar .custom-config-badge")).toHaveCount(0);
    await expect(sourceFold).toContainText("当前数据源：预设 · 物联网温室监控站");
    await expect(page.locator(".conflict-card")).toHaveCount(4);

    const invalidJson = JSON.stringify({
      presetId: "bad_custom",
      name: "非法配置",
      wifiEnabled: false,
      signals: [
        {
          signalId: "LED_OUT",
          macroName: "PIN_LED_OUT",
          peripheral: "Status_LED",
          mode: "OUTPUT",
          assignedPin: 99,
          pwmFreqHz: null,
          pwmTimer: null,
          logicVoltageV: 3.3,
          powerRail: "EXT_5V",
          peakCurrentMa: 10,
        },
      ],
    });
    await page.locator("#custom-json-input").fill(invalidJson);
    await page.locator('[data-action="import-custom"]').click();
    await waitSettled(page, 160);
    const errors = page.locator(".import-errors");
    await expect(errors).toBeVisible();
    await expect(errors).toContainText("导入失败");
    await expect(errors).toContainText("signals[0].assignedPin");
    await expect(errors).toContainText("0–39");
    await expect(page.locator(".topbar .custom-config-badge")).toHaveCount(0);
    await expect(sourceFold).toContainText("当前数据源：预设 · 物联网温室监控站");
    await expect(page.locator(".conflict-card")).toHaveCount(4);

    // 空输入与非 JSON 同样拒绝且配置不变
    await page.locator("#custom-json-input").fill("");
    await page.locator('[data-action="import-custom"]').click();
    await waitSettled(page, 120);
    await expect(errors).toContainText("输入为空");
    await expect(page.locator(".conflict-card")).toHaveCount(4);

    await page.locator("#custom-json-input").fill("not a json {{{");
    await page.locator('[data-action="import-custom"]').click();
    await waitSettled(page, 120);
    await expect(errors).toContainText("JSON");
    await expect(sourceFold).toContainText("当前数据源：预设 · 物联网温室监控站");

    // 切回内置预设 1：清除自定义标记与能力矩阵覆盖
    await page.locator('.preset-btn[data-preset-id="preset_1"]').click();
    await waitSettled(page, 220);
    await expect(page.locator(".topbar .custom-config-badge")).toHaveCount(0);
    await expect(sourceFold).toContainText("当前数据源：预设 · 智能宠物喂食器");
    await expect(page.locator(".conflict-card")).toHaveCount(5);
    await openTab(page, "export");
    await expect(page.locator(".caps-grid")).toContainText("ESP32_DEVKITC_WROOM32");
    await expect(page.locator(".caps-grid")).toContainText("500 mA");

    expectDiagnosticsClean(diagnostics);
  });

  test("自然语言清单零 Key 降级编译，无解边界展示冲突集并禁用导出", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await openApp(page);
    await openSourceFold(page);
    const sourceFold = page.locator('details[data-fold="source"]');

    const bomText = "Wi-Fi 温室：风扇 PWM GPIO16，蜂鸣器 GPIO17，土壤传感器 GPIO27";
    await page.locator("#bom-input").fill(bomText);
    await page.locator('[data-action="compile"]').click();
    await waitSettled(page, 260);
    await expect(sourceFold).toContainText("当前数据源：自然语言硬件清单（零 Key 本地编译）");
    await expect(sourceFold).toContainText("编译方式：零 Key 正则词典降级（compileHardwareBomLocal）");
    await expect(sourceFold.locator(".notes")).toContainText("本地词典：检测到 Wi-Fi 开启");
    await expect(sourceFold.locator(".notes")).toContainText("本地词典：识别到 3 条信号");
    await expect(page.locator(".preset-btn.is-active")).toHaveCount(0);
    await expect(page.locator(".conflict-card")).toHaveCount(2);
    expect(await conflictTypes(page)).toEqual([
      "PWM_TIMER_FREQ_COLLISION",
      "WIFI_ADC2_CONFLICT",
    ]);
    await expect(page.locator(".status-banner .verified-count")).toHaveText("0 项残余");
    await expectNoHorizontalOverflow(page, "自然语言编译诊断");

    await openTab(page, "export");
    const codeBlock = page.locator("pre.code-block");
    await expect(codeBlock).toContainText("#pragma once");
    await expect(codeBlock).toContainText("#define PIN_SOIL_MOISTURE");
    await expect(codeBlock).toContainText("#define PIN_COOLING_FAN");
    await expect(codeBlock).toContainText("#define PIN_ALARM_BUZZER");
    await expect(page.locator(".check-list")).toContainText("上电前自检");

    // 无解边界：16 条输出信号超过 15 个安全引脚
    await openSourceFold(page);
    const overflowBom = Array.from({ length: 16 }, () => "风扇 PWM GPIO16").join("，");
    await page.locator("#bom-input").fill(overflowBom);
    await page.locator('[data-action="compile"]').click();
    await waitSettled(page, 300);
    await expect(sourceFold.locator(".notes")).toContainText("本地词典：识别到 16 条信号");
    const banner = page.locator(".status-banner");
    await expect(banner.locator('.risk-column').nth(1)).toContainText('无解');
    await expect(banner.locator('.verified-count')).toHaveCount(0);
    await expect(banner.locator(".status-sub")).toContainText("16 条信号");
    await expect(banner.locator(".status-sub")).toContainText("可用引脚仅 15 个");
    await expect(page.locator('[data-action="reroute"]')).toBeDisabled();
    const unsatBox = page.locator(".unsat-box");
    await expect(unsatBox).toContainText("冲突信号（16）");
    await expect(unsatBox).toContainText("FAN_PWM");
    await expect(unsatBox).toContainText("资源需求：需要 16，可用 15");
    await expect(unsatBox.locator(".unsat-constraints")).toContainText("alldiff:FAN_PWM:FAN_PWM_2");
    await expect(page.locator(".diff-list .empty, .tab-pane .empty").first()).toContainText("无可行解，未生成重路由引脚分配");
    await expectNoHorizontalOverflow(page, "无解边界诊断");

    await openTab(page, "export");
    await expect(page.locator("pre.code-block")).toContainText("当前方案未通过导出校验");
    await expect(page.locator('.export-row button:enabled')).toHaveCount(0);
    await expect(page.locator('[data-action="copy"]')).toBeDisabled();
    await expect(page.locator('[data-action="download"]')).toBeDisabled();
    await expectNoHorizontalOverflow(page, "无解边界导出");

    expectDiagnosticsClean(diagnostics);
  });
});
