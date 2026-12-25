// 用 Chromium 以 file:// 直接打开 dist-single/index.html 实测首屏与实验台交互，并检查控制台零 error。
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { existsSync } from 'node:fs';
import { chromium } from 'playwright';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const htmlPath = path.join(root, 'dist-single', 'index.html');
if (!existsSync(htmlPath)) {
  console.error(`未找到单文件产物: ${htmlPath}，请先执行 npm run build:single`);
  process.exit(1);
}
const url = pathToFileURL(htmlPath).href;

const failures = [];
const check = (name, ok, detail = '') => {
  if (ok) console.log(`  ✓ ${name}`);
  else {
    console.log(`  ✗ ${name}${detail ? ` — ${detail}` : ''}`);
    failures.push(name);
  }
};

const errors = [];
const browser = await chromium.launch({
  headless: true,
  args: ['--use-gl=angle', '--use-angle=swiftshader', '--enable-unsafe-swiftshader', '--ignore-gpu-blocklist'],
});
try {
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  page.on('pageerror', (e) => errors.push(`pageerror: ${e.message}`));
  page.on('console', (m) => {
    if (m.type() === 'error') errors.push(`console.error: ${m.text()}`);
  });
  page.on('requestfailed', (r) =>
    errors.push(`requestfailed: ${r.url()} (${r.failure()?.errorText ?? 'unknown'})`),
  );

  console.log(`[verify:single] 打开 ${url}`);
  await page.goto(url, { waitUntil: 'load' });
  await page.waitForSelector('h1');

  // 首次打开引导可跳过
  if (await page.locator('.tour-bar').isVisible().catch(() => false)) {
    await page.locator('[data-tour-action="skip"]').click();
  }

  // 首屏三区
  check('标题 PinConflict', (await page.locator('h1').innerText()).trim() === 'PinConflict');
  check('顶栏三枚核心按钮', (await page.locator('.topbar [data-action]').count()) >= 6);
  check('聚焦面板三 Tab', (await page.locator('.focus-tab').count()) === 3);
  check('默认 AI 代码体检高亮', (await page.locator('.focus-tab.is-active').innerText()).includes('AI 代码体检'));
  check('实验台 SVG 可见', await page.locator('.bench-svg').isVisible());
  check('实验台烧录按钮可见', await page.locator('[data-bench-action="flash"]').isVisible());
  const sensorCount = await page.locator('[data-sensor]').count();
  check('实验台 ADC 传感器读数行', sensorCount > 0, `count=${sensorCount}`);

  // 切到预设 1（当前默认首屏是 AI 代码体检预览，需先选择预设才有接线求解结果）
  await page.locator('#scene-select').selectOption('preset_1');

  // 诊断与拆弹
  await page.locator('.focus-tab[data-tab="diag"]').click();
  check('预设 1 冲突卡 5 条', (await page.locator('.conflict-card').count()) === 5);
  const statusBanner = page.locator('.status-banner');
  await statusBanner.waitFor({ state: 'visible' });
  const riskText = (await statusBanner.locator('.risk-count').innerText()).trim();
  const residualText = (await statusBanner.locator('.verified-count').innerText()).trim();
  check('状态横幅区分当前风险与候选残余', riskText.includes('项风险') && residualText.includes('项残余'), `${riskText} / ${residualText}`);
  const constraintText = (await statusBanner.locator('[data-constraint-note]').innerText()).trim();
  check('状态横幅露出组合约束解释', constraintText.includes('组合约束') || constraintText.includes('异频 PWM'), constraintText);
  await page.locator('details[data-fold="source"] summary').click();
  check('三套预设按钮', (await page.locator('.preset-btn').count()) === 3);
  await page.locator('.preset-btn[data-preset-id="preset_2"]').click();
  const types = (await page.locator('.conflict-card .conflict-type').allTextContents()).map((t) => t.trim());
  check('切到预设 2 出现 FLASH_PIN_FORBIDDEN', types.includes('FLASH_PIN_FORBIDDEN'), types.join(','));

  // 导出 Tab pins.h
  await page.locator('.focus-tab[data-tab="export"]').click();
  const code = await page.locator('.focus-panel pre.code-block').innerText();
  check('pins.h 含 #pragma once', code.includes('#pragma once'));
  check('导出按钮语义明确', (await page.locator('.focus-panel [data-action="copy-fixed-code"]').first().innerText()).includes('复制完整候选源码'));

  // 代码体检
  await page.locator('.focus-tab[data-tab="code"]').click();
  await page.locator('[data-action="sample-arduino"]').click();
  await page.waitForTimeout(300);
  check('AI 代码体检扫描出诊断', (await page.locator('.code-diag').count()) >= 3);
  check('代码映射 6 条信号', (await page.locator('.code-map-row').count()) === 6);
  check('闭环最后一步物理待办可见', await page.locator('[data-closure-step]').isVisible());
  check('被复制的约束清单按钮语义明确', (await page.locator('.focus-panel [data-action="copy-ai-prompt"]').first().innerText()).includes('复制发给 AI 的硬件约束清单'));

  // 实验台交互
  await page.locator('[data-bench-action="power-switch"] .rocker-top').click();
  await page.locator('[data-bench-action="usb-plug"] .usb-body').click();
  await page.waitForTimeout(250);
  const phase = (await page.locator('.bench-phase-badge').innerText()).trim();
  check('插 USB + 拨电源后进入模拟自检', phase.includes('模拟自检'), phase);

  await page.locator('[data-bench-action="flash"]').click();
  const terminalAfterFlash = await page.locator('[data-terminal]').innerText();
  check('烧录输出模拟检查日志', terminalAfterFlash.includes('未连接串口，未写入固件'), terminalAfterFlash.slice(-120));

  // X-Ray 三层透视
  await page.locator('.topbar [data-action="xray"]').click();
  await page.waitForTimeout(380);
  check('X-Ray 开启', (await page.locator('.workbench.xray-on').count()) === 1);
  check('X-Ray Flash 斜纹警戒带', (await page.locator('.xray-flash-band').count()) === 1);
  check('X-Ray ADC2 共享总线', (await page.locator('.xray-rf-branch').count()) === 10);
  check('X-Ray 热成像 mA 标注', ((await page.locator('.xray-thermal').textContent()) ?? '').includes('/ 500 mA'));
  await page.locator('.topbar [data-action="xray"]').click();
  await page.waitForTimeout(340);
  check('X-Ray 关闭恢复', (await page.locator('.workbench.xray-on').count()) === 0);

  await page.waitForTimeout(200);
} finally {
  await browser.close();
}

console.log(`[verify:single] 控制台 error 数: ${errors.length}`);
for (const item of errors) console.log(`  ! ${item}`);
if (errors.length) failures.push('控制台零 error');

if (failures.length) {
  console.error(`[verify:single] FAIL: ${failures.join('；')}`);
  process.exit(1);
}
console.log('[verify:single] PASS: file:// 首屏与实验台交互正常，控制台零 error');
