import { readFile, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";

import { expect, test, type Page } from "@playwright/test";

const SAMPLE_PATH = fileURLToPath(
  new URL("../../docs/sample-custom-bom.json", import.meta.url),
);

async function waitSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(120);
}

async function openApp(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator("h1")).toHaveText("PinConflict");
  await expect(page.locator(".preset-btn")).toHaveCount(3);
  await waitSettled(page);
}

async function importPastedJson(page: Page, text: string): Promise<void> {
  await page.locator("#custom-json-input").fill(text);
  await page.locator('[data-action="import-custom"]').click();
  await waitSettled(page);
}

async function conflictTypes(page: Page): Promise<string[]> {
  const types = await page
    .locator(".panel-middle .conflict-card .conflict-type")
    .allTextContents();
  return [...new Set(types.map((text) => text.trim()))].sort();
}

test.describe("PinConflict 自定义硬件清单导入验收", () => {
  test("粘贴导入 → 检测 → 重路由 → 导出 pins.h → 切回内置预设", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await openApp(page);

    const sampleText = await readFile(SAMPLE_PATH, "utf8");
    await importPastedJson(page, sampleText);

    const topbar = page.locator(".topbar");
    await expect(topbar.locator(".custom-config-badge")).toHaveText("自定义配置");
    await expect(topbar.locator(".topbar-meta")).toContainText("ESP32_CUSTOM_ENV_NODE");
    await expect(topbar.locator(".topbar-meta")).toContainText("LDO 480 mA");

    const left = page.locator(".panel-left");
    await expect(left).toContainText("当前数据源：自定义配置 · 自定义环境监测节点");
    await expect(left.locator(".import-errors")).toHaveCount(0);
    await expect(page.locator(".preset-btn.is-active")).toHaveCount(0);

    const middle = page.locator(".panel-middle");
    await expect(middle.locator("table tbody tr")).toHaveCount(6);
    await expect(middle.locator(".panel-title .badge")).toHaveText("冲突 6");
    expect(await conflictTypes(page)).toEqual([
      "INPUT_ONLY_OUTPUT",
      "LDO_OVERCURRENT",
      "PWM_TIMER_FREQ_COLLISION",
      "STRAPPING_PIN",
      "VOLTAGE_5V_BURN",
      "WIFI_ADC2_CONFLICT",
    ]);

    const right = page.locator(".panel-right");
    await expect(right.locator(".panel-title .badge")).toHaveText("残余冲突 0");
    await expect(right.locator(".status-banner")).toHaveClass(/is-ok/);
    await expect(right.locator(".status-banner .status-title")).toHaveText("无冲突 · 已求解");
    await expect(right.locator("table tbody tr")).toHaveCount(6);

    const codeBlock = right.locator("pre.code-block");
    const headerText = (await codeBlock.textContent()) ?? "";
    expect(headerText).toContain("#pragma once");
    expect(headerText).toContain("#define PIN_CUSTOM_SERVO");
    expect(headerText).toContain("#define PIN_CUSTOM_SOIL_ADC");
    expect(headerText).toContain("#define PIN_CUSTOM_BUZZER");
    expect(headerText).toContain("ESP32_CUSTOM_ENV_NODE");

    // 导出 pins.h
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      right.locator('[data-action="download"]').click(),
    ]);
    expect(download.suggestedFilename()).toBe("pins.h");
    const filePath = await download.path();
    expect(filePath).toBeTruthy();
    const info = await stat(filePath as string);
    expect(info.size).toBeGreaterThan(100);
    const downloaded = await readFile(filePath as string, "utf8");
    expect(downloaded).toBe(headerText);

    // 切回内置预设：清除自定义标记与能力矩阵覆盖
    await page.locator('.preset-btn[data-preset-id="preset_1"]').click();
    await expect(page.locator('.preset-btn[data-preset-id="preset_1"]')).toHaveClass(/is-active/);
    await expect(topbar.locator(".custom-config-badge")).toHaveCount(0);
    await expect(topbar.locator(".topbar-meta")).toContainText("ESP32_DEVKITC_WROOM32");
    await expect(topbar.locator(".topbar-meta")).toContainText("LDO 500 mA");
    await expect(left).toContainText("当前数据源：预设 · 智能宠物喂食器");
    await expect(middle.locator("table tbody tr")).toHaveCount(6);
    await expect(middle.locator(".panel-title .badge")).toHaveText("冲突 5");
    await expect(right.locator(".status-banner")).toHaveClass(/is-ok/);
    await expect(right.locator(".panel-title .badge")).toHaveText("残余冲突 0");
    expect(pageErrors).toEqual([]);
  });

  test("选择本地 JSON 文件导入，校验失败不改变当前配置", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await openApp(page);

    const left = page.locator(".panel-left");
    const middle = page.locator(".panel-middle");
    const right = page.locator(".panel-right");
    const topbar = page.locator(".topbar");

    // 文件导入
    await page.locator("#custom-json-file").setInputFiles(SAMPLE_PATH);
    await expect(topbar.locator(".custom-config-badge")).toHaveText("自定义配置");
    await expect(middle.locator("table tbody tr")).toHaveCount(6);
    await expect(left).toContainText("当前数据源：自定义配置 · 自定义环境监测节点");
    await waitSettled(page);

    // 先切到内置预设 2，记录当前配置
    await page.locator('.preset-btn[data-preset-id="preset_2"]').click();
    await expect(page.locator('.preset-btn[data-preset-id="preset_2"]')).toHaveClass(/is-active/);
    await expect(middle.locator(".panel-title .badge")).toHaveText("冲突 4");
    await expect(left).toContainText("当前数据源：预设 · 物联网温室监控站");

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
    await importPastedJson(page, invalidJson);

    const errors = left.locator(".import-errors");
    await expect(errors).toBeVisible();
    await expect(errors).toContainText("导入失败");
    await expect(errors).toContainText("signals[0].assignedPin");
    await expect(errors).toContainText("0–39");

    // 当前配置完全未改变
    await expect(topbar.locator(".custom-config-badge")).toHaveCount(0);
    await expect(left).toContainText("当前数据源：预设 · 物联网温室监控站");
    await expect(page.locator('.preset-btn[data-preset-id="preset_2"]')).toHaveClass(/is-active/);
    await expect(middle.locator("table tbody tr")).toHaveCount(6);
    await expect(middle.locator(".panel-title .badge")).toHaveText("冲突 4");
    await expect(right.locator(".panel-title .badge")).toHaveText("残余冲突 0");
    await expect(right.locator(".status-banner")).toHaveClass(/is-ok/);

    // 空输入与非 JSON 同样拒绝且不改变配置
    await importPastedJson(page, "");
    await expect(errors).toContainText("输入为空");
    await expect(middle.locator("table tbody tr")).toHaveCount(6);
    await expect(left).toContainText("当前数据源：预设 · 物联网温室监控站");

    await importPastedJson(page, "not a json {{{");
    await expect(errors).toContainText("JSON");
    await expect(middle.locator("table tbody tr")).toHaveCount(6);
    await expect(left).toContainText("当前数据源：预设 · 物联网温室监控站");
    expect(pageErrors).toEqual([]);
  });

  test("边界：仅能力矩阵无信号被拒绝；信号数超引脚容量走无解面板", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await openApp(page);

    const left = page.locator(".panel-left");
    const middle = page.locator(".panel-middle");
    const right = page.locator(".panel-right");
    const topbar = page.locator(".topbar");

    await importPastedJson(
      page,
      JSON.stringify({ boardCapabilities: { board: "ONLY_CAPS", ldoSafeMa: 300 } }),
    );
    const errors = left.locator(".import-errors");
    await expect(errors).toBeVisible();
    await expect(errors).toContainText("signals");
    await expect(errors).toContainText("缺少 signals");
    await expect(topbar.locator(".custom-config-badge")).toHaveCount(0);
    await expect(left).toContainText("当前数据源：预设 · 智能宠物喂食器");
    await expect(middle.locator(".panel-title .badge")).toHaveText("冲突 5");

    const overflowSignals = Array.from({ length: 16 }, (_, index) => ({
      signalId: `OUT_${index}`,
      macroName: `PIN_OUT_${index}`,
      peripheral: "PWM_Fan",
      mode: "OUTPUT",
      assignedPin: 4,
      pwmFreqHz: null,
      pwmTimer: null,
      logicVoltageV: 3.3,
      powerRail: "EXT_5V",
      peakCurrentMa: 10,
    }));
    await importPastedJson(
      page,
      JSON.stringify({
        presetId: "custom_overflow",
        name: "超容量自定义配置",
        wifiEnabled: false,
        signals: overflowSignals,
      }),
    );

    await expect(left.locator(".import-errors")).toHaveCount(0);
    await expect(topbar.locator(".custom-config-badge")).toHaveText("自定义配置");
    await expect(left).toContainText("当前数据源：自定义配置 · 超容量自定义配置");
    await expect(middle.locator("table tbody tr")).toHaveCount(16);

    await expect(right.locator(".panel-title .badge")).toHaveText("无可行解");
    const banner = right.locator(".status-banner");
    await expect(banner).toHaveClass(/is-bad/);
    await expect(banner.locator(".status-title")).toHaveText("无可行解 · 约束不可满足");
    await expect(banner.locator(".status-sub")).toContainText("16 条信号");
    await expect(banner.locator(".status-sub")).toContainText("可用引脚仅 15 个");
    const unsatBox = right.locator(".unsat-box");
    await expect(unsatBox).toContainText("冲突信号（16）");
    await expect(unsatBox).toContainText("资源需求：需要 16，可用 15");
    await expect(right.locator("table")).toHaveCount(0);
    await expect(right.locator("pre.code-block")).toContainText("求解失败，未生成 pins.h");
    await expect(right.locator('[data-action="copy"]')).toBeDisabled();
    await expect(right.locator('[data-action="download"]')).toBeDisabled();
    expect(pageErrors).toEqual([]);
  });
});
