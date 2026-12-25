import { readFile } from "node:fs/promises";

import { expect, test } from "@playwright/test";

import {
  expectDiagnosticsClean,
  expectNoHorizontalOverflow,
  openApp,
  trackDiagnostics,
  waitSettled,
} from "./helpers";

const DROPPED_INO = `#include <WiFi.h>
const int RELAY_PIN = 6;
const int SERVO_PIN = 34;
const int LED_PIN = 2;
void setup() {
  pinMode(RELAY_PIN, OUTPUT);
  pinMode(LED_PIN, OUTPUT);
  WiFi.begin("lab", "12345678");
  ledcSetup(0, 50, 12);
  ledcAttachPin(SERVO_PIN, 0);
}
void loop() {}
`;

test.describe("PinConflict AI 代码体检舱验收", () => {
  test("拖入本地 .ino 松手即解析，代码行与 SVG 引脚双向高亮", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openApp(page);

    // 通过真实 DataTransfer 拖拽本地文件到代码区
    const dataTransfer = await page.evaluateHandle(
      ({ name, text }) => {
        const dt = new DataTransfer();
        dt.items.add(new File([text], name, { type: "text/plain" }));
        return dt;
      },
      { name: "danger_sketch.ino", text: DROPPED_INO },
    );
    const dropZone = page.locator(".code-drop");
    await dropZone.dispatchEvent("dragenter", { dataTransfer });
    await dropZone.dispatchEvent("dragover", { dataTransfer });
    await dropZone.dispatchEvent("drop", { dataTransfer });
    await expect(page.locator(".code-file-name")).toHaveText("danger_sketch.ino");
    await expect(page.locator(".code-diag").first()).toBeVisible();
    await expect(page.locator("#scene-select")).toContainText("danger_sketch.ino");

    // 解析结果：3 条信号、至少 3 条行号定位、代码行视图、映射列表
    await expect(page.locator(".code-map-row")).toHaveCount(3);
    expect(await page.locator(".code-diag").count()).toBeGreaterThanOrEqual(3);
    expect(await page.locator(".code-line").count()).toBeGreaterThanOrEqual(10);
    await expectNoHorizontalOverflow(page, "拖入代码解析后");

    // 悬停报错代码行（诊断项）-> SVG 对应引脚脉冲高亮
    const diag6 = page.locator('.code-diag[data-line-pin="6"]').first();
    await diag6.hover();
    await expect(page.locator('.workbench .pin[data-pin="6"]')).toHaveClass(/is-pulse/);

    // 点击板上冲突红脚 GPIO6 -> 代码区滚动并高亮肇事行 + 选中 textarea 对应行
    await page.locator('.workbench .pin[data-pin="6"]').click({ force: true });
    await expect(page.locator(".code-line.is-culprit")).toBeVisible();
    await expect(page.locator('.code-diag[data-diag-line="6"]')).toHaveClass(/is-culprit/);
    const selected = await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>("#code-bench-input");
      return ta ? ta.value.slice(ta.selectionStart, ta.selectionEnd) : "";
    });
    expect(selected).toContain("RELAY_PIN");
    await expect(page.locator(".code-view .code-line.is-culprit")).toContainText("RELAY_PIN");

    // 点击代码行 -> 反向下游定位脉冲对应引脚
    await page.locator('.code-view .code-line[data-line-pin="34"]').last().click();
    await expect(page.locator('.workbench .pin[data-pin="34"]')).toHaveClass(/is-pulse/);
    const selectedServo = await page.evaluate(() => {
      const ta = document.querySelector<HTMLTextAreaElement>("#code-bench-input");
      return ta ? ta.value.slice(ta.selectionStart, ta.selectionEnd) : "";
    });
    expect(selectedServo).toContain("SERVO_PIN");

    expectDiagnosticsClean(diagnostics);
  });

  test("一键复制修复后完整代码 + 复制给 AI 的硬件护栏 Prompt + 导出 Patch", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openApp(page);

    await page.locator('[data-action="sample-arduino"]').click();
    await expect(page.locator(".code-map-row")).toHaveCount(6);
    await expect(page.locator(".code-diag").first()).toBeVisible();

    // 修复后完整代码：原地替换危险引脚 + 分压/外接供电注释
    const fixedButton = page.locator('[data-action="copy-fixed-code"]').first();
    await expect(fixedButton).toBeEnabled();
    await fixedButton.click();
    await expect(fixedButton).toContainText("已复制");
    const fixed = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
    expect(fixed).toContain("PinConflict 候选代码 · 未经实物验证");
    expect(fixed).toContain("仅改写 GPIO；PWM Timer 配置、接线和供电均需手动处理");
    expect(fixed).toContain("模型假设");
    expect(fixed).toMatch(/const int RELAY_PIN = (?!6\b)\d+;/);
    expect(fixed).toMatch(/const int OLED_SDA = (?!12\b)\d+;/);
    expect(fixed).toContain("#include <WiFi.h>");
    expect(fixed).toContain("外接供电");
    expect(fixed).toContain("void loop()");

    // 硬件护栏 Prompt：锁定合法解 GPIO + 禁用规则
    const promptButton = page.locator('[data-action="copy-ai-prompt"]').first();
    await expect(promptButton).toBeEnabled();
    await promptButton.click();
    await expect(promptButton).toContainText("已复制");
    const prompt = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
    expect(prompt).toContain("# ESP32 硬件护栏约束");
    expect(prompt).toContain("已锁定引脚分配");
    expect(prompt).toContain("Flash SPI 禁区");
    expect(prompt).toContain("GPIO 6, 7, 8, 9, 10, 11");
    expect(prompt).toContain("Strapping 启动引脚");
    expect(prompt).toContain("只读输入引脚");
    expect(prompt).toContain("Wi-Fi 与 ADC2");
    expect(prompt).toContain("PWM Timer");
    expect(prompt).toContain("RELAY_PIN");
    expect(prompt).toContain("SERVO_PIN");
    // 护栏里锁定的引脚应与内核重路由结果一致（不再出现 Flash 引脚 6）
    const relayRow = prompt.split("\n").find((line) => line.includes("RELAY_PIN") && line.startsWith("|"));
    expect(relayRow).toBeTruthy();
    expect(relayRow).not.toMatch(/\| GPIO 6 \|/);

    // 导出代码 Patch
    const [download] = await Promise.all([
      page.waitForEvent("download"),
      page.locator('[data-action="export-patch"]').first().click(),
    ]);
    expect(download.suggestedFilename()).toBe("pin-conflict-fix.patch");
    const patchPath = await download.path();
    expect(patchPath).toBeTruthy();
    const patchText = await readFile(patchPath as string, "utf8");
    expect(patchText).toContain("--- a/sketch.ino");
    expect(patchText).toContain("+++ b/sketch.ino");
    expect(patchText).toContain("pins.h");

    expectDiagnosticsClean(diagnostics);
  });

  test("MicroPython 示例：扫描可定位、修复代码使用 # 注释并可复制", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await page.context().grantPermissions(["clipboard-read", "clipboard-write"]);
    await openApp(page);

    await page.locator('[data-action="sample-micropython"]').click();
    await waitSettled(page, 260);
    expect(await page.locator(".code-map-row").count()).toBeGreaterThanOrEqual(4);
    await expect(page.locator(".code-summary")).toContainText("条信号");

    const fixedButton = page.locator('[data-action="copy-fixed-code"]').first();
    await expect(fixedButton).toBeEnabled();
    await fixedButton.click();
    await expect(fixedButton).toContainText("已复制");
    const fixed = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, "\n");
    expect(fixed).toContain("# ===== PinConflict 候选代码 · 未经实物验证");
    expect(fixed).toContain("import network");
    expect(fixed).toMatch(/relay = Pin\((?!6\b)\d+, Pin\.OUT\)/);
    expect(fixed).toMatch(/led = Pin\((?!2\b)\d+, Pin\.OUT\)/);
    expect(fixed).toContain("i2c = I2C(scl=Pin(");

    expectDiagnosticsClean(diagnostics);
  });
});
