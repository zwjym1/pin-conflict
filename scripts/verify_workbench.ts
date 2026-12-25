import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { mkdirSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { chromium, type Page } from '@playwright/test';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'verify_shots', 'workbench');

const PORT = 4319;
const BASE_URL = `http://127.0.0.1:${PORT}`;

const VIEWPORTS = [
  { name: '1920x1080', width: 1920, height: 1080 },
  { name: '1440x900', width: 1440, height: 900 },
] as const;

function startServer(): ChildProcess {
  return spawn('npx', ['vite', '--host', '127.0.0.1', '--port', String(PORT), '--strictPort', '--bypass-lock'], {
    cwd: root,
    shell: true,
    stdio: 'ignore',
  });
}

function stopServer(child: ChildProcess): void {
  if (!child.pid) return;
  if (process.platform === 'win32') {
    try {
      execFileSync('taskkill', ['/pid', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
    } catch {
      // ignore
    }
  } else {
    child.kill('SIGTERM');
  }
}

async function waitForServer(timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(BASE_URL);
      if (response.ok) return;
    } catch {
      // not ready
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Vite dev server not ready at ${BASE_URL}`);
}

function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`ASSERT FAILED: ${message}`);
}

async function settle(page: Page, extraMs = 180): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(extraMs);
}

async function openTab(page: Page, tab: 'code' | 'diag' | 'export'): Promise<void> {
  await page.locator(`.focus-tab[data-tab="${tab}"]`).click();
  await settle(page, 100);
}

async function captureViewport(
  browser: Awaited<ReturnType<typeof chromium.launch>>,
  viewport: (typeof VIEWPORTS)[number],
): Promise<string[]> {
  const written: string[] = [];
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const externalRequests: string[] = [];
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
    permissions: ['clipboard-read', 'clipboard-write'],
  });
  const page = await context.newPage();
  await page.addInitScript(() => {
    try {
      window.localStorage.setItem('pinconflict.onboarding.v1', '1');
    } catch {
      // ignore
    }
  });
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text());
  });
  page.on('pageerror', (error) => pageErrors.push(error.message));
  page.on('request', (request) => {
    const url = request.url();
    if (!url.startsWith(BASE_URL) && !url.startsWith('data:') && !url.startsWith('blob:')) {
      externalRequests.push(url);
    }
  });

  const shot = async (stage: string): Promise<void> => {
    const file = `${viewport.name}-${stage}.png`;
    await page.screenshot({ path: path.join(outDir, file) });
    written.push(file);
  };

  await page.goto(BASE_URL);
  await page.waitForFunction(() => document.querySelector('h1')?.textContent === 'PinConflict');
  await page.locator('.workbench .bench-svg').waitFor();
  await settle(page);

  const bench = page.locator('.workbench');
  assert((await bench.getAttribute('data-power-state')) === 'off', '默认应为断电接线状态');
  assert((await bench.getAttribute('data-wifi')) === 'on', '预设 1 默认 Wi-Fi 开启');

  // 三区布局与零横向滚动
  const layout = await page.evaluate(() => {
    const stage = document.querySelector<HTMLElement>('.stage')!;
    const panel = document.querySelector<HTMLElement>('.focus-panel')!;
    const focusBody = document.querySelector<HTMLElement>('.focus-body')!;
    const doc = document.documentElement;
    return {
      ratio: stage.clientWidth / window.innerWidth,
      panelWidth: panel.getBoundingClientRect().width,
      docOverflow: doc.scrollWidth - doc.clientWidth,
      stageOverflow: stage.scrollWidth - stage.clientWidth,
      focusOverflow: focusBody.scrollWidth - focusBody.clientWidth,
    };
  });
  assert(layout.ratio >= 0.62, `主画布应占视口 >=62%，实际 ${layout.ratio.toFixed(3)}`);
  assert(layout.panelWidth >= 380 && layout.panelWidth <= 420, `右侧面板宽度应 380~420，实际 ${layout.panelWidth}`);
  assert(layout.docOverflow <= 1, `页面横向溢出 ${layout.docOverflow}`);
  assert(layout.stageOverflow <= 1, `舞台横向溢出 ${layout.stageOverflow}`);
  assert(layout.focusOverflow <= 1, `聚焦面板横向溢出 ${layout.focusOverflow}`);

  // 引脚红黄绿分级来自内核能力表
  assert((await page.locator('.pin[data-pin="6"]').getAttribute('data-grade')) === 'red', 'GPIO6 应为红区');
  assert((await page.locator('.pin[data-pin="34"]').getAttribute('data-grade')) === 'amber', 'GPIO34 应为琥珀');
  assert((await page.locator('.pin[data-pin="16"]').getAttribute('data-grade')) === 'green', 'GPIO16 应为绿区');
  await shot('01_initial_code_tab');

  // 悬停 GPIO 立即弹出人话避坑浮层
  await page.locator('.pin[data-pin="16"] .pin-hole').hover();
  await page.waitForTimeout(90);
  const tooltipText = (await page.locator('.pin-tooltip.is-visible').textContent()) ?? '';
  assert(tooltipText.includes('GPIO 16') && tooltipText.includes('推荐安全脚'), '悬停 GPIO16 应弹出避坑浮层');
  await page.mouse.move(500, 720);

  // 状态机：先拨开关但未插 USB-C -> 仍不上电
  await page.locator('.power-rocker .rocker-top').click();
  await settle(page);
  assert((await bench.getAttribute('data-power-state')) === 'off', '未插 USB-C 不应上电');
  await page.locator('.terminal-body').filter({ hasText: 'USB-C 未插入' }).waitFor();

  // 插入 USB-C -> 上电自检：内核判定有 5 项冲突 -> 电弧 + 冒烟
  await page.locator('[data-bench-action="usb-plug"] .usb-body').click();
  await settle(page, 300);
  assert((await bench.getAttribute('data-power-state')) === 'failed', '预设1上电应自检失败');
  assert((await page.locator('.pin-arc').count()) > 0, '冲突应有电弧视觉');
  assert((await page.locator('.smoke-puff').count()) > 0, '冲突应有冒烟视觉');
  assert((await page.locator('.board-led.led-fail').count()) === 1, '应红灯闪烁');
  await page.locator('.terminal-body').filter({ hasText: 'POST FAIL' }).waitFor();
  await shot('02_self_test_arc_smoke');

  // 模拟烧录固件：Strapping GPIO12 被外设拉死 -> 终端打印精确 fatal 文案
  await page.locator('[data-bench-action="flash"]').click();
  await settle(page);
  const terminalText = (await page.locator('.terminal-body').textContent()) ?? '';
  assert(
    terminalText.includes('A fatal error occurred: Failed to connect to ESP32: Wrong boot mode detected'),
    '烧录固件应打印 Wrong boot mode detected',
  );
  await shot('03_flash_fatal_terminal');

  // Wi-Fi 关闭 -> 射频波纹消失、ADC2 引脚不标红、传感器数值平稳
  await page.locator('[data-bench-action="wifi"]').click();
  await settle(page, 450);
  assert((await bench.getAttribute('data-wifi')) === 'off', 'Wi-Fi 应切换为关');
  assert((await page.locator('.rf-ring').count()) === 0, 'Wi-Fi 关时不应有射频波纹');
  assert((await page.locator('.pin[data-pin="14"].adc2-conflict').count()) === 0, 'Wi-Fi 关时 ADC2 引脚不标红');
  const sensorOffValue = await page.locator('[data-sensor="BOWL_ADC"] [data-sensor-value]').textContent();
  assert(sensorOffValue !== '0.00', `Wi-Fi 关时传感器应有稳定读数，实际 ${sensorOffValue}`);
  await shot('04_wifi_off_sensor_stable');

  // Wi-Fi 重新开启 -> 射频波纹扩散、ADC2 引脚标红、数值归零断流
  await page.locator('[data-bench-action="wifi"]').click();
  await settle(page, 300);
  assert((await bench.getAttribute('data-wifi')) === 'on', 'Wi-Fi 应切换为开');
  assert((await page.locator('.rf-ring').count()) === 3, 'Wi-Fi 开应有射频波纹');
  assert((await page.locator('.pin[data-pin="14"].adc2-conflict').count()) === 1, 'ADC2 引脚应标红');
  await page.locator('[data-sensor="BOWL_ADC"][data-dead="1"]').waitFor();
  await shot('05_wifi_on_adc2_dead');

  // 一键避坑重连：应用 CSP 求解结果，上电状态下自检转绿
  await page.locator('.topbar [data-action="reroute"]').click();
  await page.waitForTimeout(160);
  assert((await page.locator('.reroute-anim').count()) > 0, '重连应有错峰拔起划弧落针动画');
  await page.locator('.terminal-body').filter({ hasText: '重连完成' }).waitFor({ timeout: 8000 });
  await settle(page, 300);
  assert((await bench.getAttribute('data-power-state')) === 'ok', '重连后应绿灯平稳');
  assert((await page.locator('.pin-arc').count()) === 0, '重连后电弧应消失');
  assert((await page.locator('.board-led.led-ok').count()) === 1, '重连后应绿灯');
  await openTab(page, 'diag');
  await page.locator('.status-banner.is-ok').waitFor();
  await shot('06_one_click_reroute_green');

  // X-Ray 三层透视与 300ms 恢复
  await page.locator('.topbar [data-action="xray"]').click();
  await page.waitForTimeout(380);
  assert((await page.locator('.workbench.xray-on').count()) === 1, 'X-Ray 应开启');
  const xrayInfo = await page.evaluate(() => {
    const pcb = document.querySelector<SVGElement>('.pcb-board')!;
    const layer = document.querySelector<SVGElement>('.xray-layer')!;
    const ir = document.querySelector<SVGElement>('.xray-ir-bg')!;
    return {
      pcbOpacity: parseFloat(getComputedStyle(pcb).opacity),
      layerOpacity: parseFloat(getComputedStyle(layer).opacity),
      layerVisibility: getComputedStyle(layer).visibility,
      irOpacity: parseFloat(getComputedStyle(ir).opacity),
      transition: getComputedStyle(pcb).transitionDuration,
    };
  });
  assert(Math.abs(xrayInfo.pcbOpacity - 0.28) < 0.02, `X-Ray PCB 透明度应 0.28，实际 ${xrayInfo.pcbOpacity}`);
  assert(xrayInfo.layerOpacity === 1 && xrayInfo.layerVisibility === 'visible', 'X-Ray 图层应显影');
  assert(xrayInfo.irOpacity === 1, 'X-Ray 深蓝红外底色应显现');
  assert(xrayInfo.transition.includes('0.3s'), `X-Ray 过渡应 300ms，实际 ${xrayInfo.transition}`);
  assert((await page.locator('.xray-flash-band').count()) === 1, '应显示 Flash 斜纹警戒带');
  assert((await page.locator('.xray-flash-trace').count()) === 6, '应显示 6 条暗红 Flash 走线');
  assert((await page.locator('.xray-rf-branch').count()) === 10, '应显示到全部 10 个 ADC2 引脚的虚线总线');
  assert((await page.locator('.xray-rf-bus.is-hot').count()) === 1, 'Wi-Fi 开启时 ADC2 总线应亮红脉冲');
  const thermalText = (await page.locator('.xray-thermal').textContent()) ?? '';
  assert(/mA \/ 500 mA/.test(thermalText), `热成像应标注 mA / 500 mA，实际 ${thermalText}`);
  await shot('07_xray_three_layers');

  await page.locator('.topbar [data-action="xray"]').click();
  await page.waitForTimeout(360);
  assert((await page.locator('.workbench.xray-on').count()) === 0, 'X-Ray 应关闭');
  const restored = await page.evaluate(() => {
    const layer = document.querySelector<SVGElement>('.xray-layer')!;
    const pcb = document.querySelector<SVGElement>('.pcb-board')!;
    return {
      pcbOpacity: parseFloat(getComputedStyle(pcb).opacity),
      layerOpacity: parseFloat(getComputedStyle(layer).opacity),
      layerVisibility: getComputedStyle(layer).visibility,
    };
  });
  assert(Math.abs(restored.pcbOpacity - 1) < 0.02, '关闭 X-Ray 后 PCB 应恢复不透明');
  assert(restored.layerOpacity === 0 && restored.layerVisibility === 'hidden', '关闭后不应残留透视图层');

  // 抓起杜邦线显示红黄绿分级，并明知故犯硬插红区 GPIO6 -> 炸板
  await openTab(page, 'code');
  const wire = page.locator('.wire-item[data-wire-id="SERVO_PWM"]');
  const pin6 = page.locator('.pin[data-pin="6"] .pin-hole');
  const wireBox = await wire.boundingBox();
  const pinBox = await pin6.boundingBox();
  assert(wireBox && pinBox, '拖拽元素应可见');
  await page.mouse.move(wireBox.x + wireBox.width / 2, wireBox.y + wireBox.height / 2);
  await page.mouse.down();
  await page.mouse.move(pinBox.x + pinBox.width / 2 - 20, pinBox.y + pinBox.height / 2, { steps: 6 });
  await settle(page, 120);
  assert(await bench.evaluate((el) => el.classList.contains('grading-on')), '抓线时应亮起分级');
  await page.mouse.move(pinBox.x + pinBox.width / 2, pinBox.y + pinBox.height / 2, { steps: 4 });
  await page.mouse.up();
  await settle(page, 350);
  assert((await bench.getAttribute('data-power-state')) === 'failed', '硬插红区应炸板');
  const shortTerminal = (await page.locator('.terminal-body').textContent()) ?? '';
  assert(shortTerminal.includes('短路炸板'), '终端应记录短路炸板');
  await shot('08_forced_red_pin_short');

  // 再点一键重连恢复安全
  await page.locator('.topbar [data-action="reroute"]').click();
  await page.locator('.terminal-body').filter({ hasText: '重连完成' }).waitFor({ timeout: 8000 });
  await settle(page, 300);
  assert((await bench.getAttribute('data-power-state')) === 'ok', '再次重连应恢复绿灯');

  // 供电拓扑体检：切回预设 1（原始配置含 LDO 过流）-> 外接 5V 独立供电 + 共地
  await openTab(page, 'diag');
  const sourceFold = page.locator('details[data-fold="source"]');
  await sourceFold.locator('summary').click();
  await page.locator('.preset-btn[data-preset-id="preset_1"]').click();
  await settle(page, 260);
  assert((await bench.getAttribute('data-ext-power')) === 'off', '默认板载 LDO');
  assert((await page.locator('.bench-meter.is-hot').count()) === 1, 'LDO 过流应发热告警');
  assert((await page.locator('.reg-heat.is-hot').count()) === 1, 'AMS1117 应有热斑');
  await shot('09_ldo_overcurrent_hot');
  await page.locator('.bench-meter [data-bench-action="ext5v"]').click();
  await settle(page, 260);
  assert((await bench.getAttribute('data-ext-power')) === 'on', '应切到外部独立供电');
  assert((await page.locator('.reg-heat.is-cool').count()) === 1, '热斑应降温');
  assert((await page.locator('.ground-wire').count()) === 1, '应画出共地 GND 线');
  const ldoCurrent = (await page.locator('[data-ldo-current]').textContent()) ?? '';
  assert(!ldoCurrent.includes('450'), `切换后 LDO 电流应降低，实际 ${ldoCurrent}`);
  const conflictCards = await page.locator('.conflict-card .conflict-type').allTextContents();
  assert(!conflictCards.includes('LDO_OVERCURRENT'), '外部供电后 LDO 过流冲突应消失');
  await shot('10_ext_power_cooling');

  // 零 Key 代码体检舱（右侧聚焦面板内联）
  await openTab(page, 'code');
  await page.locator('[data-action="sample-arduino"]').click();
  await settle(page, 320);
  const codeText = (await page.locator('.code-result').textContent()) ?? '';
  assert(codeText.includes('RELAY_PIN') && codeText.includes('第 7 行'), '应把 RELAY_PIN 定义定位到代码第 7 行');
  assert((await page.locator('.code-diag').count()) >= 3, '应列出多条行号定位');
  assert((await page.locator('.code-map-row').count()) === 6, '应提取 6 条代码信号');
  assert((await page.locator('.wire-item').count()) === 6, '代码体检应自动摆出 6 个外设线束');
  await page.locator('details[data-fold="patch"] summary').click();
  await settle(page, 120);
  assert((await page.locator('.diff-del').count()) > 0, 'Patch 应有红色删除行');
  assert((await page.locator('.diff-add').count()) > 0, 'Patch 应有绿色新增行');
  await shot('11_code_bench_inline');

  // 复制修复代码 + 护栏 Prompt
  await page.locator('[data-action="copy-fixed-code"]').first().click();
  await settle(page, 160);
  const fixedCode = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
  assert(fixedCode.includes('PinConflict 安全修复版'), '修复代码应带文件头');
  assert(/const int RELAY_PIN = (?!6\b)\d+;/.test(fixedCode), 'RELAY_PIN 应已原地替换');
  await page.locator('[data-action="copy-ai-prompt"]').first().click();
  await settle(page, 160);
  const promptText = (await page.evaluate(() => navigator.clipboard.readText())).replace(/\r\n/g, '\n');
  assert(promptText.includes('ESP32 硬件护栏约束') && promptText.includes('Flash SPI 禁区'), '护栏 Prompt 内容完整');

  // 导出代码 Patch
  const [download] = await Promise.all([
    page.waitForEvent('download'),
    page.locator('[data-action="export-patch"]').first().click(),
  ]);
  assert(download.suggestedFilename() === 'pin-conflict-fix.patch', '导出文件名应为 pin-conflict-fix.patch');
  const patchPath = await download.path();
  assert(patchPath, 'Patch 下载路径应存在');
  const patchText = readFileSync(patchPath as string, 'utf8');
  assert(patchText.includes('--- a/sketch.ino') && patchText.includes('+++ b/pins.h'), 'Patch 应包含源码与 pins.h 映射');

  // MicroPython 示例同样可扫描
  await page.locator('[data-action="sample-micropython"]').click();
  await settle(page, 260);
  const mpText = (await page.locator('.code-result').textContent()) ?? '';
  assert(mpText.includes('条信号'), 'MicroPython 应提取多条信号');
  await shot('12_micropython_scan');

  // 静音开关
  const muteBtn = page.locator('.topbar [data-action="mute"]');
  await muteBtn.click();
  await settle(page, 100);
  assert((await bench.getAttribute('data-muted')) === 'on', '静音开关应生效');
  assert(((await muteBtn.textContent()) ?? '').includes('静音'), '按钮应显示静音');
  await muteBtn.click();
  await settle(page, 100);
  assert((await bench.getAttribute('data-muted')) === 'off', '取消静音应生效');

  await context.close();
  assert(consoleErrors.length === 0, `控制台不应有 error：${consoleErrors.join(' | ')}`);
  assert(pageErrors.length === 0, `页面不应有未捕获异常：${pageErrors.join(' | ')}`);
  assert(externalRequests.length === 0, `不应有外网请求：${externalRequests.join(' | ')}`);
  return written;
}

async function main(): Promise<void> {
  mkdirSync(outDir, { recursive: true });
  const server = startServer();
  let browser: Awaited<ReturnType<typeof chromium.launch>> | null = null;
  try {
    await waitForServer();
    browser = await chromium.launch({ headless: true });
    const files: string[] = [];
    for (const viewport of VIEWPORTS) {
      const result = await captureViewport(browser, viewport);
      files.push(...result);
      console.log(`[PASS] ${viewport.name}: ${result.length} screenshots`);
    }
    console.log(`workbench verification ready (${files.length} files):`);
    for (const file of files) console.log(`  ${file}`);
  } finally {
    if (browser) await browser.close();
    stopServer(server);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
