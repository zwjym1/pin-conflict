import { expect, test, type Page } from "@playwright/test";

const SAFE_OUTPUT_PINS = [4, 13, 14, 16, 17, 18, 19, 21, 22, 23, 25, 26, 27, 32, 33];

async function waitSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(100);
}

async function openApp(page: Page): Promise<void> {
  await page.goto("/");
  await expect(page.locator("h1")).toHaveText("PinConflict");
  await expect(page.locator(".preset-btn")).toHaveCount(3);
  await waitSettled(page);
}

async function compileBom(page: Page, text: string): Promise<void> {
  await page.locator("#bom-input").fill(text);
  await page.locator('[data-action="compile"]').click();
  await waitSettled(page);
}

test.describe("PinConflict 边界与异常验收", () => {
  test("无解场景：16 条输出信号超出安全引脚容量时展示无可行解与冲突集", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await openApp(page);

    const text = Array.from({ length: 16 }, () => "风扇 PWM GPIO16").join("，");
    await compileBom(page, text);

    const left = page.locator(".panel-left");
    const right = page.locator(".panel-right");
    await expect(left.locator(".notes")).toContainText("本地词典：识别到 16 条信号");

    await expect(right.locator(".panel-title .badge")).toHaveText("无可行解");
    const banner = right.locator(".status-banner");
    await expect(banner).toHaveClass(/is-bad/);
    await expect(banner.locator(".status-title")).toHaveText("无可行解 · 约束不可满足");
    await expect(banner.locator(".status-sub")).toContainText("无可行解：16 条信号");
    await expect(banner.locator(".status-sub")).toContainText("可用引脚仅 15 个");
    await expect(banner.locator(".badge")).toHaveText("无可行解");

    const unsatBox = right.locator(".unsat-box");
    await expect(unsatBox).toContainText("冲突信号（16）");
    await expect(unsatBox).toContainText("FAN_PWM");
    await expect(unsatBox).toContainText("资源需求：需要 16，可用 15");
    await expect(unsatBox.locator(".unsat-constraints")).toContainText(
      "alldiff:FAN_PWM:FAN_PWM_2",
    );

    // 不展示任何重路由后非法引脚，不生成 pins.h，导出按钮禁用
    await expect(right.locator("table")).toHaveCount(0);
    await expect(right.locator(".empty")).toContainText("无可行解，未生成重路由引脚分配");
    await expect(right.locator("pre.code-block")).toContainText("求解失败，未生成 pins.h");
    await expect(right.locator('[data-action="copy"]')).toBeDisabled();
    await expect(right.locator('[data-action="download"]')).toBeDisabled();
    expect(pageErrors).toEqual([]);
  });

  test("非法输入：空文本 / 仅 ESP32 / 未知元件 / 重复声明 / 越界 GPIO", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await openApp(page);

    const left = page.locator(".panel-left");
    const middle = page.locator(".panel-middle");
    const right = page.locator(".panel-right");

    // 空文本
    await compileBom(page, "");
    await expect(left.locator(".notes")).toContainText("本地词典：输入为空，未生成任何信号");
    await expect(middle.getByText("当前清单未识别到任何信号")).toBeVisible();
    await expect(right.locator(".panel-title .badge")).toHaveText("未识别信号");
    const emptyBanner = right.locator(".status-banner");
    await expect(emptyBanner).toHaveClass(/is-empty/);
    await expect(emptyBanner.locator(".status-title")).toHaveText("未识别到外设信号");
    await expect(emptyBanner.locator(".badge")).toHaveText("待补充");
    await expect(right.locator(".empty")).toContainText("未识别到外设信号，未生成引脚分配");
    await expect(right.locator("pre.code-block")).toContainText("未识别到外设信号，未生成 pins.h");
    await expect(right.locator('[data-action="copy"]')).toBeDisabled();
    await expect(right.locator('[data-action="download"]')).toBeDisabled();

    // 仅写 ESP32
    await compileBom(page, "ESP32");
    await expect(left.locator(".notes")).toContainText('从句 "ESP32" 未匹配到已知外设');
    await expect(left.locator(".notes")).toContainText("本地词典：未识别到外设");
    await expect(middle.locator("table tbody tr")).toHaveCount(0);

    // 不存在的元件名
    await compileBom(page, "量子纠缠咖啡机 GPIO16");
    await expect(left.locator(".notes")).toContainText(
      '从句 "量子纠缠咖啡机 GPIO16" 未匹配到已知外设',
    );
    await expect(middle.locator("table tbody tr")).toHaveCount(0);
    await expect(right.locator(".status-banner")).toHaveClass(/is-empty/);

    // 同一外设重复声明：自动生成唯一 signalId / 宏名
    await compileBom(page, "风扇 PWM GPIO16，风扇 PWM GPIO17");
    await expect(left.locator(".notes")).toContainText("本地词典：识别到 2 条信号");
    const rows = middle.locator("table tbody tr");
    await expect(rows).toHaveCount(2);
    await expect(rows.nth(0)).toContainText("FAN_PWM");
    await expect(rows.nth(1)).toContainText("FAN_PWM_2");
    const duplicatedCode = right.locator("pre.code-block");
    await expect(duplicatedCode).toContainText("#define PIN_COOLING_FAN 16");
    await expect(duplicatedCode).toContainText("#define PIN_COOLING_FAN_2 17");
    await expect(right.locator(".status-banner")).toHaveClass(/is-ok/);

    // 越界引脚 GPIO 99：显式告警并跳过，不静默回退到默认引脚
    await compileBom(page, "风扇 PWM GPIO99");
    await expect(left.locator(".notes")).toContainText(
      "GPIO 99 超出 ESP32 有效范围 0..39",
    );
    await expect(left.locator(".notes")).toContainText("无有效 GPIO，已跳过该从句");
    await expect(middle.locator("table tbody tr")).toHaveCount(0);
    await expect(middle.getByText("当前清单未识别到任何信号")).toBeVisible();
    await expect(right.locator("pre.code-block")).not.toContainText("PIN_COOLING_FAN");
    await expect(right.locator(".status-banner")).toHaveClass(/is-empty/);
    expect(pageErrors).toEqual([]);
  });

  test("边界：单信号、恰好占满 15 个合法引脚、5V 逻辑信号全部分压", async ({ page }) => {
    const pageErrors: string[] = [];
    page.on("pageerror", (error) => pageErrors.push(error.message));
    await openApp(page);

    const left = page.locator(".panel-left");
    const middle = page.locator(".panel-middle");
    const right = page.locator(".panel-right");

    // 单个信号
    await compileBom(page, "风扇 PWM GPIO16");
    await expect(middle.locator("table tbody tr")).toHaveCount(1);
    await expect(middle.locator(".panel-title .badge")).toHaveText("冲突 0");
    await expect(right.locator(".status-banner")).toHaveClass(/is-ok/);
    await expect(right.locator(".panel-title .badge")).toHaveText("残余冲突 0");
    await expect(right.locator("table tbody tr")).toHaveCount(1);
    await expect(right.locator("pre.code-block")).toContainText("#define PIN_COOLING_FAN 16");

    // 恰好占满 15 个安全输出引脚
    const fullText = SAFE_OUTPUT_PINS.map((pin) => `风扇 PWM GPIO${pin}`).join("，");
    await compileBom(page, fullText);
    await expect(left.locator(".notes")).toContainText("本地词典：识别到 15 条信号");
    await expect(middle.locator("table tbody tr")).toHaveCount(15);
    await expect(right.locator(".status-banner")).toHaveClass(/is-ok/);
    await expect(right.locator(".panel-title .badge")).toHaveText("残余冲突 0");
    await expect(right.locator("table tbody tr")).toHaveCount(15);
    const fullCode = (await right.locator("pre.code-block").textContent()) ?? "";
    expect((fullCode.match(/^#define PIN_COOLING_FAN(_\d+)? \d+/gm) ?? []).length).toBe(15);
    for (const pin of SAFE_OUTPUT_PINS) {
      await expect(right.locator("table tbody")).toContainText(String(pin));
    }

    // 全部 5V 逻辑信号均输出分压建议
    await compileBom(page, "HC-SR04 超声波 GPIO18 GPIO19，HC-SR04 超声波 GPIO4 GPIO13");
    await expect(middle.locator("table tbody tr")).toHaveCount(4);
    await expect(middle.locator(".panel-title .badge")).toHaveText("冲突 2");
    await expect(right.locator(".status-banner")).toHaveClass(/is-ok/);
    await expect(right.locator(".fix-list li")).toHaveCount(2);
    await expect(right.locator(".fix-list")).toContainText("PIN_SONAR_ECHO 分压修正：5V → 3.3V");
    await expect(right.locator(".fix-list")).toContainText("PIN_SONAR_ECHO_2 分压修正：5V → 3.3V");
    const dividerCode = (await right.locator("pre.code-block").textContent()) ?? "";
    expect(dividerCode).toContain("/* PIN_SONAR_ECHO: 5V -> 3.3V */");
    expect(dividerCode).toContain("/* PIN_SONAR_ECHO_2: 5V -> 3.3V */");
    expect((dividerCode.match(/voltage_divider_applied/g) ?? []).length).toBe(2);
    expect(pageErrors).toEqual([]);
  });
});
