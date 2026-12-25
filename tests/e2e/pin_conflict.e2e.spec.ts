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
    await expect(page.locator("#scene-select")).toHaveValue("preset_1");
    for (const action of ["undo", "reset", "reroute", "xray", "mute", "tutorial"]) {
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
    expect(workspace.panelWidth).toBeLessThanOrEqual(420);

    // 默认聚焦 AI 代码体检
    await expect(page.locator(".focus-tab.is-active")).toContainText("AI 代码体检");
    await expect(page.locator(".code-drop")).toBeVisible();
    await expect(page.locator(".code-input")).toHaveValue(/void setup/);
    await expect(page.locator(".bench-svg")).toBeVisible();
    for (const action of ["power-switch", "usb-plug", "wifi", "flash", "ext5v"]) {
      await expect(page.locator(`.workbench [data-bench-action="${action}"]`).first()).toBeAttached();
    }
    await expectNoHorizontalOverflow(page, "AI 代码体检");

    // 诊断与拆弹：5 张冲突卡 + 旧→新 Diff + 折叠数据源
    await openTab(page, "diag");
    await expect(page.locator(".conflict-card")).toHaveCount(5);
    expect(await page.locator(".diff-row.is-changed").count()).toBeGreaterThan(0);
    await expect(page.locator(".status-banner")).toHaveClass(/is-ok/);
    await expectNoHorizontalOverflow(page, "诊断与拆弹");

    await openSourceFold(page);
    await expect(page.locator(".preset-btn")).toHaveCount(3);
    await expect(page.locator('details[data-fold="source"]')).toContainText("当前数据源：预设 · 智能宠物喂食器");
    const cspFold = page.locator('details[data-fold="csp"]');
    await cspFold.locator("summary").click();
    await expect(cspFold).toContainText("CSP 访问节点");
    await expectNoHorizontalOverflow(page, "诊断折叠面板展开");

    // 导出与接实物：pins.h + 接实物清单 + 能力矩阵
    await openTab(page, "export");
    await expect(page.locator("pre.code-block")).toContainText("#pragma once");
    await expect(page.locator("pre.code-block")).toContainText("#define PIN_FEEDER_SERVO");
    await expect(page.locator(".check-list")).toContainText("外接供电");
    await expect(page.locator(".caps-grid")).toContainText("ESP32_DEVKITC_WROOM32");
    await expectNoHorizontalOverflow(page, "导出与接实物");

    expectDiagnosticsClean(diagnostics);
  });

  test("上电烧板 → 一键避坑重连 → X-Ray 三层透视 300ms 切换与恢复", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await openApp(page);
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
    await page.waitForTimeout(380);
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
    await expect(page.locator(".xray-rf-label")).toContainText("抢占中");

    // ③ AMS1117 动态热成像：预设 1 初始 LDO 过载 -> overload
    const thermal = page.locator(".xray-thermal");
    await expect(thermal).toHaveAttribute("data-thermal-tier", "overload");
    await expect(thermal).toContainText(/过载 \d+ mA \/ 500 mA/);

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
    await page.waitForTimeout(360);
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

    // 上电看烧板：先拨开关但未插 USB 不上电，再插 USB 触发自检失败
    await page.locator('[data-bench-action="power-switch"] .rocker-top').click();
    await waitSettled(page);
    await expect(bench).toHaveAttribute("data-power-state", "off");
    await expect(page.locator(".terminal-body")).toContainText("USB-C 未插入");
    await page.locator('[data-bench-action="usb-plug"] .usb-body').click();
    await waitSettled(page, 260);
    await expect(bench).toHaveAttribute("data-power-state", "failed");
    expect(await page.locator(".pin-arc").count()).toBeGreaterThan(0);
    expect(await page.locator(".smoke-puff").count()).toBeGreaterThan(0);
    await expect(page.locator(".board-led.led-fail")).toHaveCount(1);
    await expect(page.locator(".terminal-body")).toContainText("POST FAIL");

    // 模拟烧录：Strapping GPIO12 拉死 -> 精确 fatal 文案
    await page.locator('[data-bench-action="flash"]').click();
    await waitSettled(page);
    await expect(page.locator(".terminal-body")).toContainText(
      "A fatal error occurred: Failed to connect to ESP32: Wrong boot mode detected",
    );

    // 一键避坑重连：错峰落针动画 + 绿灯 + 残余冲突 0
    await page.locator('.topbar [data-action="reroute"]').click();
    expect(await page.locator(".reroute-anim").count()).toBeGreaterThan(0);
    await expect(bench).toHaveAttribute("data-power-state", "ok");
    await expect(page.locator(".board-led.led-ok")).toHaveCount(1);
    await expect(page.locator(".pin-arc")).toHaveCount(0);
    await expect(page.locator(".terminal-body")).toContainText("重连完成", { timeout: 8000 });

    // 重连后热成像随 LDO 电流下降，不再过载
    await page.locator('.topbar [data-action="xray"]').click();
    await page.waitForTimeout(360);
    await expect(page.locator(".xray-thermal")).not.toHaveAttribute("data-thermal-tier", "overload");
    await expect(page.locator(".xray-thermal")).toContainText(/安全 \d+ mA \/ 500 mA/);
    await page.locator('.topbar [data-action="xray"]').click();
    await page.waitForTimeout(340);

    expectDiagnosticsClean(diagnostics);
  });

  test("首次引导：3 步聚光灯、可跳过、localStorage 记忆、? 教程 随时重看", async ({ page }) => {
    const diagnostics = trackDiagnostics(page);
    await openApp(page, { skipTour: false });

    // 首次访问自动浮出 3 步引导，且不遮挡右侧面板 / 电源关键操作区
    const bar = page.locator(".tour-bar");
    await expect(bar).toBeVisible();
    await expect(bar).toContainText("1 / 3");
    await expect(bar.locator(".tour-title")).toHaveText("上电看烧板");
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

    // 下一步 -> 2/3 一键避坑重连；下一步 -> 3/3 X-Ray 与复制修复代码
    await page.locator('[data-tour-action="next"]').click();
    await expect(bar).toContainText("2 / 3");
    await expect(bar.locator(".tour-title")).toHaveText("点一键避坑重连");
    await page.waitForTimeout(320);
    const spot2 = await page.locator(".tour-spotlight").boundingBox();
    const rerouteBox = await page.locator('.topbar [data-action="reroute"]').boundingBox();
    expect(spot2 && rerouteBox && spot2.x < rerouteBox.x && spot2.x + spot2.width > rerouteBox.x + rerouteBox.width).toBeTruthy();

    await page.locator('[data-tour-action="next"]').click();
    await expect(bar).toContainText("3 / 3");
    await expect(bar.locator(".tour-title")).toHaveText("体验 X-Ray 与复制修复代码");
    await expect(page.locator('[data-tour-action="finish"]')).toBeVisible();

    // 上一步回到 2/3，再跳过 -> 记住已看过
    await page.locator('[data-tour-action="prev"]').click();
    await expect(bar).toContainText("2 / 3");
    await page.locator('[data-tour-action="skip"]').click();
    await expect(page.locator(".tour-root")).toHaveCount(0);
    expect(await page.evaluate((key) => localStorage.getItem(key), "pinconflict.onboarding.v1")).toBe("1");

    // 刷新后不再自动出现
    await page.reload();
    await expect(page.locator("h1")).toHaveText("PinConflict");
    await expect(page.locator(".tour-root")).toHaveCount(0);

    // ? 教程 随时重看，完成收进右上角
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
