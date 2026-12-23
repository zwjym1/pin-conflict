import { readFile, stat } from "node:fs/promises";

import { expect, test, type Page } from "@playwright/test";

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

async function conflictTypes(page: Page): Promise<string[]> {
  const types = await page
    .locator(".panel-middle .conflict-card .conflict-type")
    .allTextContents();
  return [...new Set(types.map((text) => text.trim()))].sort();
}

async function expectGreenCleanResult(page: Page): Promise<void> {
  await expect(page.locator(".panel-right .panel-title .badge")).toHaveText("残余冲突 0");
  const banner = page.locator(".panel-right .status-banner");
  await expect(banner).toHaveClass(/is-ok/);
  await expect(banner.locator(".status-title")).toHaveText("无冲突 · 已求解");
  await expect(banner.locator(".badge")).toHaveText("绿色状态");
  const style = await banner.evaluate((el) => {
    const computed = getComputedStyle(el);
    return { bg: computed.backgroundColor, color: computed.color };
  });
  expect(style.bg).toBe("rgb(231, 244, 240)");
  expect(style.color).toBe("rgb(13, 110, 91)");
}

test.describe("PinConflict 无头验收", () => {
  test("三套预设切换：冲突类型正确且重路由后残余冲突为 0 并变绿", async ({ page }) => {
    await openApp(page);

    // 预设 1：五类隐性冲突
    await expect(page.locator('.preset-btn[data-preset-id="preset_1"]')).toHaveClass(/is-active/);
    expect(await conflictTypes(page)).toEqual([
      "INPUT_ONLY_OUTPUT",
      "LDO_OVERCURRENT",
      "STRAPPING_PIN",
      "VOLTAGE_5V_BURN",
      "WIFI_ADC2_CONFLICT",
    ]);
    await expect(page.locator(".panel-middle .conflict-card")).toHaveCount(5);
    await expect(page.locator(".panel-middle .panel-title .badge")).toHaveText("冲突 5");
    await expect(page.locator(".panel-middle .section-label").last()).toHaveText("冲突明细（5 条）");
    await expectGreenCleanResult(page);
    await waitSettled(page);

    // 预设 2：含 Flash 禁区与 PWM Timer 频率冲突
    await page.locator('.preset-btn[data-preset-id="preset_2"]').click();
    await expect(page.locator('.preset-btn[data-preset-id="preset_2"]')).toHaveClass(/is-active/);
    expect(await conflictTypes(page)).toEqual([
      "FLASH_PIN_FORBIDDEN",
      "PWM_TIMER_FREQ_COLLISION",
      "STRAPPING_PIN",
      "WIFI_ADC2_CONFLICT",
    ]);
    const flashCard = page.locator(".panel-middle .conflict-card", {
      has: page.locator(".conflict-type", { hasText: "FLASH_PIN_FORBIDDEN" }),
    });
    await expect(flashCard).toContainText("Flash SPI 禁区");
    await expect(flashCard).toContainText("RELAY_CTRL");
    await expect(flashCard).toContainText("GPIO 6");
    const pwmCard = page.locator(".panel-middle .conflict-card", {
      has: page.locator(".conflict-type", { hasText: "PWM_TIMER_FREQ_COLLISION" }),
    });
    await expect(pwmCard).toContainText("PWM Timer 频率冲突");
    await expect(pwmCard).toContainText("FAN_PWM=25000Hz");
    await expect(pwmCard).toContainText("BUZZER_PWM=2000Hz");
    await expectGreenCleanResult(page);
    await waitSettled(page);

    // 预设 3：五类冲突且重路由后同样归零
    await page.locator('.preset-btn[data-preset-id="preset_3"]').click();
    await expect(page.locator('.preset-btn[data-preset-id="preset_3"]')).toHaveClass(/is-active/);
    expect(await conflictTypes(page)).toEqual([
      "INPUT_ONLY_OUTPUT",
      "LDO_OVERCURRENT",
      "PWM_TIMER_FREQ_COLLISION",
      "STRAPPING_PIN",
      "WIFI_ADC2_CONFLICT",
    ]);
    await expectGreenCleanResult(page);
    await waitSettled(page);

    // 切回预设 1：冲突列表与结果恢复
    await page.locator('.preset-btn[data-preset-id="preset_1"]').click();
    await expect(page.locator('.preset-btn[data-preset-id="preset_1"]')).toHaveClass(/is-active/);
    await expect(page.locator(".panel-middle .conflict-card")).toHaveCount(5);
    expect(await conflictTypes(page)).toEqual([
      "INPUT_ONLY_OUTPUT",
      "LDO_OVERCURRENT",
      "STRAPPING_PIN",
      "VOLTAGE_5V_BURN",
      "WIFI_ADC2_CONFLICT",
    ]);
    await expectGreenCleanResult(page);
  });

  test("pins.h 预览含 #pragma once 与 PIN_ 宏，复制与下载按钮可触发", async ({ page }) => {
    await openApp(page);

    const codeBlock = page.locator(".panel-right pre.code-block");
    const headerText = (await codeBlock.textContent()) ?? "";
    expect(headerText).toContain("#pragma once");
    expect(headerText).toMatch(/^#define PIN_[A-Z0-9_]+\s+\d+/m);
    const pinMacroLines = headerText
      .split("\n")
      .filter((line) => /^#define PIN_/.test(line));
    expect(pinMacroLines).toHaveLength(6);
    expect(headerText).toContain("#define PIN_BOWL_WEIGHT");
    expect(headerText).toContain("#define PIN_FEEDER_SERVO");

    // 复制按钮：写入剪贴板并给出“已复制”反馈
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    const copyButton = page.locator('[data-action="copy"]');
    await expect(copyButton).toHaveText("复制");
    await copyButton.click();
    await expect(copyButton).toHaveText("已复制");
    const clipboardText = await page.evaluate(() => navigator.clipboard.readText());
    // Windows 剪贴板会把 LF 规范化为 CRLF，比较前统一换行符
    expect(clipboardText.replace(/\r\n/g, "\n")).toBe(headerText);

    // 下载按钮：触发 pins.h 下载且文件内容有效
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('[data-action="download"]').click(),
    ]);
    expect(download.suggestedFilename()).toBe("pins.h");
    const filePath = await download.path();
    expect(filePath).toBeTruthy();
    const info = await stat(filePath as string);
    expect(info.size).toBeGreaterThan(100);
    const downloaded = await readFile(filePath as string, "utf8");
    expect(downloaded).toBe(headerText);
  });

  test("自然语言清单走零键降级并重算，切回预设清除降级提示", async ({ page }) => {
    await openApp(page);
    await expect(page.locator(".panel-middle table tbody tr")).toHaveCount(6);

    const bomText = "Wi-Fi 温室：风扇 PWM GPIO16，蜂鸣器 GPIO17，土壤传感器 GPIO27";
    await page.locator("#bom-input").fill(bomText);
    await page.locator('[data-action="compile"]').click();

    const left = page.locator(".panel-left");
    await expect(left).toContainText("编译方式：零 Key 正则词典降级（compileHardwareBomLocal）");
    await expect(left).toContainText("当前数据源：自然语言硬件清单（零 Key 本地编译）");
    await expect(left.locator(".notes")).toContainText("本地词典：检测到 Wi-Fi 开启");
    await expect(left.locator(".notes")).toContainText("本地词典：识别到 3 条信号");
    await expect(page.locator(".preset-btn.is-active")).toHaveCount(0);

    // 重算：3 条信号、2 条冲突，重路由后归零
    await expect(page.locator(".panel-middle table tbody tr")).toHaveCount(3);
    await expect(page.locator(".panel-middle .panel-title .badge")).toHaveText("冲突 2");
    expect(await conflictTypes(page)).toEqual([
      "PWM_TIMER_FREQ_COLLISION",
      "WIFI_ADC2_CONFLICT",
    ]);
    await expectGreenCleanResult(page);
    const codeBlock = page.locator(".panel-right pre.code-block");
    await expect(codeBlock).toContainText("#pragma once");
    await expect(codeBlock).toContainText("#define PIN_SOIL_MOISTURE");
    await expect(codeBlock).toContainText("#define PIN_COOLING_FAN");
    await expect(codeBlock).toContainText("#define PIN_ALARM_BUZZER");
    await waitSettled(page);

    // 切回预设：清除上一次自然语言编译的说明，恢复预设数据源
    await page.locator('.preset-btn[data-preset-id="preset_1"]').click();
    await expect(page.locator(".panel-middle table tbody tr")).toHaveCount(6);
    await expect(left).toContainText("当前数据源：预设 · 智能宠物喂食器");
    await expect(left).not.toContainText("编译方式：");
    await expect(left.locator(".notes")).toHaveCount(0);
  });
});
