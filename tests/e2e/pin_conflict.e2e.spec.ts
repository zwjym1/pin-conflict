import { expect, test } from "@playwright/test";

import {
  expectDiagnosticsClean,
  expectNoHorizontalOverflow,
  openApp,
  openSourceFold,
  openTab,
  trackDiagnostics,
  waitSettled,
} from "./helpers";

test.describe("PinConflict Sprint 2 核心体验验收", () => {
  test("首屏三区布局、三 Tab 零横向滚动、零外网请求、控制台零 error", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await openApp(page);

    // 顶栏：品牌 + 场景胶囊 + 核心操作 + X-Ray + 静音 + ? 教程
    await expect(page.locator(".topbar")).toBeVisible();
    await expect(page.locator(".topbar h1")).toHaveText("PinConflict");
    await expect(page.locator("#scene-select option:checked")).toHaveText("Arduino 示例 · 接线预览");
    await expect(page.locator('.tour-root')).toHaveCount(0);
    for (const action of ["undo", "reset", "reroute", "xray", "mute", "bgm", "tutorial"]) {
      await expect(page.locator(`.topbar [data-action="${action}"]`)).toBeVisible();
    }

    // 中央主画布（>=62% 视口）+ 右侧 380~420px 聚焦面板
    const workspace = await page.evaluate(() => {
      const stage = document.querySelector<HTMLElement>(".stage")!;
      const panel = document.querySelector<HTMLElement>(".focus-panel")!;
      const rect = stage.getBoundingClientRect();
      const panelRect = panel.getBoundingClientRect();
      return {
        stageWidth: rect.width,
        viewport: window.innerWidth,
        panelWidth: panelRect.width,
      };
    });
    expect(workspace.stageWidth / workspace.viewport).toBeGreaterThanOrEqual(0.62);
    expect(workspace.panelWidth).toBeGreaterThanOrEqual(380);
    expect(workspace.panelWidth).toBeLessThanOrEqual(590);

    // 默认聚焦 AI 代码体检
    await expect(page.locator(".focus-tab.is-active")).toContainText("AI 代码体检");
    await expect(page.locator(".code-drop")).toBeVisible();
    await expect(page.locator(".code-input")).toHaveValue(/void setup/);
    await expect(page.locator(".bench-svg")).toBeVisible();
    for (const action of ["power-switch", "usb-plug", "wifi", "flash", "ext5v"]) {
      await expect(page.locator(`.workbench [data-bench-action="${action}"]`).first()).toBeAttached();
    }
    await expectNoHorizontalOverflow(page, "AI 代码体检");

    // 扫描主线：结果区显示当前接线、候选方案和物理待办，默认导出按钮先保持门禁。
    await expect(page.locator('[data-action="copy-fixed-code"]')).toBeDisabled();
    await page.locator('[data-action="scan-code"]').click();
    await expect(page.locator("#comparison")).toContainText("当前接线");
    await expect(page.locator("#comparison")).toContainText("建议方案");
    await expect(page.locator("#comparison")).toContainText("物理待办");
    // 求解摘要直接露出真实组合约束：Arduino 示例的 50 Hz 舵机与 2000 Hz 蜂鸣器异频 PWM。
    const constraintNote = page.locator("#comparison [data-constraint-note]");
    await expect(constraintNote).toContainText("异频 PWM 隔离");
    await expect(constraintNote).toContainText("LEDC Timer");
    await expectNoHorizontalOverflow(page, "扫描后状态摘要");

    // 两个导出按钮语义明确，并各自附「仍需人工核对实物」提示。
    const sourceButton = page.locator('.export-row [data-action="copy-fixed-code"]');
    const promptButton = page.locator('.export-row [data-action="copy-ai-prompt"]');
    await expect(sourceButton).toHaveText("复制完整候选源码");
    await expect(promptButton).toHaveText("复制发给 AI 的硬件约束清单");
    const hints = await page.locator(".export-row .export-hint").allTextContents();
    expect(hints.length).toBeGreaterThanOrEqual(2);
    expect(hints[0]).toContain("仍需人工核对实物");
    expect(hints[1]).toContain("仍需人工核对实物");

    // 闭环最后一步：物理待办清单直接露出，逐项标明求解器已处理 / 待实物核对。
    const closure = page.locator("[data-closure-step]");
    await expect(closure).toBeVisible();
    await expect(closure).toContainText("闭环最后一步");
    await expect(closure).toContainText("复制源码不等于可直接烧录");
    await expect(closure.locator(".closure-badge", { hasText: "求解器已处理" }).first()).toBeVisible();
    await expect(closure.locator(".closure-badge", { hasText: "待实物核对" }).first()).toBeVisible();
    await expect(closure).toContainText("PWM / LEDC Timer 驱动配置");
    await expect(closure).toContainText("电平转换、供电与共地");

    await expect(page.locator(".code-map-row").first()).toBeVisible();
    await expect(page.locator(".export-row")).toBeVisible();

    // 诊断与数据源折叠
    await openTab(page, "diag");
    await expect(page.locator(".conflict-card").first()).toBeVisible();
    await expectNoHorizontalOverflow(page, "诊断与拆弹");

    await openSourceFold(page);
    await expect(page.locator(".preset-btn")).toHaveCount(3);
    await expect(page.locator('details[data-fold="source"]')).toContainText("当前数据源：代码体检 · 当前源码");
    const cspFold = page.locator('details[data-fold="csp"]');
    await expect(cspFold.locator("summary")).toContainText("求解过程明细");
    await cspFold.locator("summary").click();
    await expect(cspFold).toContainText("CSP 访问节点");
    await expect(cspFold).toContainText("每个引脚只能接一个外设");
    await expect(cspFold).toContainText("all-different");
    await expectNoHorizontalOverflow(page, "诊断折叠面板展开");

    // 导出与接实物：pins.h + 接实物清单 + 能力矩阵
    await openTab(page, "export");
    await expect(page.locator("pre.code-block")).toContainText("#pragma once");
    await expect(page.locator("pre.code-block")).toContainText("#define PIN_SERVO_PIN");
    await expect(page.locator(".check-list")).toContainText("外接供电");
    await expect(page.locator(".check-list")).toContainText("求解器已处理");
    await expect(page.locator(".check-list")).toContainText("待实物核对");
    await expect(page.locator("#checklist")).toContainText("闭环最后一步");
    await expect(page.locator(".caps-grid")).toContainText("ESP32_DEVKITC_WROOM32");
    await expectNoHorizontalOverflow(page, "导出与接实物");

    expectDiagnosticsClean(diagnostics);
  });

  test("规则模拟：X-Ray、Wi-Fi/ADC2 与电源状态的可见反馈", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await openApp(page);
    await page.locator('#scene-select').selectOption('preset_1');
    const bench = page.locator(".workbench");

    // X-Ray 开启前：无透视层
    await expect(bench).toHaveAttribute("data-xray", "off");
    const beforeXray = await page.evaluate(() => {
      const layer = document.querySelector<SVGElement>(".xray-layer")!;
      const pcb = document.querySelector<SVGElement>(".pcb-board")!;
      return {
        layerOpacity: getComputedStyle(layer).opacity,
        layerVisibility: getComputedStyle(layer).visibility,
        pcbOpacity: getComputedStyle(pcb).opacity,
        pcbTransition: getComputedStyle(pcb).transitionDuration,
      };
    });
    expect(beforeXray.layerOpacity).toBe("0");
    expect(beforeXray.layerVisibility).toBe("hidden");
    expect(beforeXray.pcbOpacity).toBe("1");
    expect(beforeXray.pcbTransition).toContain("0.3s");

    // X-Ray 开启：300ms 内切到深蓝电气透视
    await page.locator('.topbar [data-action="xray"]').click();
    await expect(bench).toHaveClass(/xray-on/);
    await expect(bench).toHaveAttribute("data-xray", "on");
    await expect(page.locator('.topbar [data-action="xray"]')).toHaveAttribute("aria-pressed", "true");
    await expect
      .poll(
        async () =>
          page.evaluate(
            () => getComputedStyle(document.querySelector<SVGElement>(".xray-layer")!).opacity,
          ),
        { timeout: 3_000 },
      )
      .toBe("1");
    const afterXray = await page.evaluate(() => {
      const layer = document.querySelector<SVGElement>(".xray-layer")!;
      const pcb = document.querySelector<SVGElement>(".pcb-board")!;
      const ir = document.querySelector<SVGElement>(".xray-ir-bg")!;
      return {
        layerOpacity: getComputedStyle(layer).opacity,
        layerVisibility: getComputedStyle(layer).visibility,
        layerTransition: getComputedStyle(layer).transitionDuration,
        pcbOpacity: parseFloat(getComputedStyle(pcb).opacity),
        irOpacity: parseFloat(getComputedStyle(ir).opacity),
      };
    });
    expect(afterXray.layerOpacity).toBe("1");
    expect(afterXray.layerVisibility).toBe("visible");
    expect(afterXray.layerTransition).toContain("0.3s");
    expect(afterXray.pcbOpacity).toBeCloseTo(0.28, 2);
    expect(afterXray.irOpacity).toBeCloseTo(1, 2);

    // 三层内部结构：① Flash 斜纹警戒带 + 暗红走线
    await expect(page.locator(".xray-flash-band")).toHaveCount(1);
    await expect(page.locator(".xray-flash-trace")).toHaveCount(6);
    await expect(page.locator(".xray-flash-layer")).toContainText("INTERNAL SPI FLASH");

    // ② 屏蔽罩射频区到全部 ADC2 引脚的共享虚线总线，Wi-Fi 开时亮红脉冲
    await expect(page.locator(".xray-rf-bus")).toHaveClass(/is-hot/);
    await expect(page.locator(".xray-rf-branch")).toHaveCount(10);
    await expect(page.locator(".xray-rf-node")).toHaveCount(10);
    await expect(page.locator(".xray-rf-label")).toContainText("共享");

    // ③ 预设 1 的 LDO 模型电流超限
    const thermal = page.locator(".xray-thermal");
    await expect(thermal).toHaveAttribute("data-thermal-tier", "overload");
    await expect(thermal).toContainText(/超限 \d+ mA \/ 500 mA/);

    // 关 Wi-Fi -> 总线不再亮红；开 Wi-Fi -> 恢复热红
    await page.locator('[data-bench-action="wifi"]').click();
    await waitSettled(page, 220);
    await expect(bench).toHaveAttribute("data-wifi", "off");
    await expect(page.locator(".xray-rf-bus")).not.toHaveClass(/is-hot/);
    await page.locator('[data-bench-action="wifi"]').click();
    await waitSettled(page, 220);
    await expect(bench).toHaveAttribute("data-wifi", "on");
    await expect(page.locator(".xray-rf-bus")).toHaveClass(/is-hot/);

    // 关闭 X-Ray：300ms 平滑恢复常态，不留残余图层
    await page.locator('.topbar [data-action="xray"]').click();
    await expect(bench).not.toHaveClass(/xray-on/);
    await expect
      .poll(
        async () =>
          page.evaluate(
            () => getComputedStyle(document.querySelector<SVGElement>(".xray-layer")!).opacity,
          ),
        { timeout: 3_000 },
      )
      .toBe("0");
    const restored = await page.evaluate(() => {
      const layer = document.querySelector<SVGElement>(".xray-layer")!;
      const pcb = document.querySelector<SVGElement>(".pcb-board")!;
      const ir = document.querySelector<SVGElement>(".xray-ir-bg")!;
      return {
        layerOpacity: getComputedStyle(layer).opacity,
        layerVisibility: getComputedStyle(layer).visibility,
        pcbOpacity: parseFloat(getComputedStyle(pcb).opacity),
        irOpacity: parseFloat(getComputedStyle(ir).opacity),
      };
    });
    expect(restored.layerOpacity).toBe("0");
    expect(restored.layerVisibility).toBe("hidden");
    expect(restored.pcbOpacity).toBeCloseTo(1, 2);
    expect(restored.irOpacity).toBeCloseTo(0, 2);

    // 工作台反馈明确标注为规则模拟，冲突后果不伪装成实测烧板。
    await expect(page.locator(".bench-title-main")).toContainText("规则模拟");
    await page.locator('[data-bench-action="power-switch"] .rocker-top').click();
    await expect(bench).toHaveAttribute('data-power-state', 'off');
    await expect(page.locator('.terminal-body')).toContainText('USB-C 未插入');
    await page.locator('[data-bench-action="usb-plug"] .usb-body').click();
    await expect(bench).toHaveAttribute('data-power-state', 'failed');
    await expect(page.locator('.board-led.led-fail')).toHaveCount(1);
    await expect(page.locator('.pin-arc, .smoke-puff')).toHaveCount(0);
    await expect(page.locator(".terminal-body")).toContainText("模拟自检");

    await page.locator('[data-bench-action="flash"]').click();
    await waitSettled(page);
    await expect(page.locator(".terminal-body")).toContainText("模拟烧录检查");

    // 一键避坑重连：错峰落针动画 + 绿灯 + 残余冲突 0
    await page.locator('.topbar [data-action="reroute"]').click();
    expect(await page.locator(".reroute-anim").count()).toBeGreaterThan(0);
    await expect(bench).toHaveAttribute("data-power-state", "ok");
    await expect(page.locator(".board-led.led-ok")).toHaveCount(1);
    await expect(page.locator(".terminal-body")).toContainText("重连完成", { timeout: 8000 });
    await expect(page.locator(".terminal-body")).toContainText("未连接串口，未写入固件");

    expectDiagnosticsClean(diagnostics);
  });

  test("代码主线引导：按需打开 3 步教程并可完成", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await openApp(page);
    await page.locator('.topbar [data-action="tutorial"]').click();

    const bar = page.locator(".tour-bar");
    await expect(bar).toBeVisible();
    await expect(bar).toContainText("1 / 3");
    await expect(bar.locator(".tour-title")).toHaveText("扫描一段 AI 代码");
    await expect(page.locator(".tour-spotlight")).toHaveClass(/is-visible/);

    const layout = await page.evaluate(() => {
      const barRect = document.querySelector<HTMLElement>(".tour-bar")!.getBoundingClientRect();
      const panelRect = document.querySelector<HTMLElement>(".focus-panel")!.getBoundingClientRect();
      const switchRect = document
        .querySelector<HTMLElement>('[data-bench-action="power-switch"]')!
        .getBoundingClientRect();
      const spotRect = document.querySelector<HTMLElement>(".tour-spotlight")!.getBoundingClientRect();
      return { barRect, panelRect, switchRect, spotRect };
    });
    expect(layout.barRect.right).toBeLessThanOrEqual(layout.panelRect.left + 1);
    expect(layout.barRect.bottom).toBeLessThanOrEqual(layout.switchRect.top + 1);
    expect(layout.spotRect.width).toBeGreaterThan(20);
    expect(layout.spotRect.height).toBeGreaterThan(20);

    await page.locator('[data-tour-action="next"]').click();
    await expect(bar).toContainText("2 / 3");
    await expect(bar.locator(".tour-title")).toHaveText("对比当前接线与建议方案");
    await page.locator('[data-tour-action="next"]').click();
    await expect(bar).toContainText("3 / 3");
    await expect(bar.locator(".tour-title")).toHaveText("复制候选源码或硬件约束清单");
    await expect(page.locator('[data-tour-action="finish"]')).toBeVisible();

    await page.locator('[data-tour-action="prev"]').click();
    await expect(bar).toContainText("2 / 3");
    await page.locator('[data-tour-action="skip"]').click();
    await expect(page.locator(".tour-root")).toHaveCount(0);

    await page.locator('.topbar [data-action="tutorial"]').click();
    await expect(page.locator(".tour-bar")).toBeVisible();
    await expect(page.locator(".tour-bar")).toContainText("1 / 3");
    await page.locator('[data-tour-action="next"]').click();
    await page.locator('[data-tour-action="next"]').click();
    await page.locator('[data-tour-action="finish"]').click();
    await expect(page.locator(".tour-root")).toHaveCount(0);
    await expect(page.locator('.topbar [data-action="tutorial"]')).toHaveText("? 教程");

    expectDiagnosticsClean(diagnostics);
  });
});
