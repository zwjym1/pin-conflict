import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { mkdirSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { chromium, type Page } from "@playwright/test";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const outDir = path.join(root, "verify_shots");

const PORT = 4318;
const BASE_URL = `http://127.0.0.1:${PORT}`;

const VIEWPORTS = [
  { name: "1920x1080", width: 1920, height: 1080 },
  { name: "1440x900", width: 1440, height: 900 },
] as const;

function startServer(): ChildProcess {
  return spawn(
    "npx",
    ["vite", "--host", "127.0.0.1", "--port", String(PORT), "--strictPort"],
    { cwd: root, shell: true, stdio: "ignore" },
  );
}

function stopServer(child: ChildProcess): void {
  if (!child.pid) {
    return;
  }
  if (process.platform === "win32") {
    try {
      execFileSync("taskkill", ["/pid", String(child.pid), "/T", "/F"], {
        stdio: "ignore",
      });
    } catch {
      // 进程可能已退出
    }
  } else {
    child.kill("SIGTERM");
  }
}

async function waitForServer(timeoutMs = 30_000): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const response = await fetch(BASE_URL);
      if (response.ok) {
        return;
      }
    } catch {
      // 服务尚未就绪
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
  throw new Error(`Vite dev server not ready at ${BASE_URL}`);
}

async function settle(page: Page, extraMs = 300): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(extraMs);
}

async function scrollTo(page: Page, selector: string, block: ScrollLogicalPosition = "start"): Promise<void> {
  await page.evaluate(
    ({ sel, align }) => {
      document.querySelector(sel)?.scrollIntoView({ block: align });
    },
    { sel: selector, align: block },
  );
  await settle(page, 260);
}

async function captureViewport(
  browser: Awaited<ReturnType<typeof chromium.launch>>,
  viewport: (typeof VIEWPORTS)[number],
): Promise<string[]> {
  const written: string[] = [];
  const context = await browser.newContext({
    viewport: { width: viewport.width, height: viewport.height },
    deviceScaleFactor: 1,
  });
  const page = await context.newPage();
  await page.goto(BASE_URL);
  await page.waitForFunction(() => document.querySelector("h1")?.textContent === "PinConflict");
  await page.locator(".panel-middle .conflict-card").first().waitFor();
  await page.waitForFunction(
    () => document.querySelectorAll(".panel-middle .conflict-card").length === 5,
  );
  await settle(page);

  const shot = async (stage: string): Promise<void> => {
    const file = `${stage}-${viewport.name}.png`;
    await page.screenshot({ path: path.join(outDir, file) });
    written.push(file);
  };

  // 阶段 1：冲突检出（预设 1 五类冲突 + 右侧已求解绿色状态）
  await shot("01_conflict-detected");

  // 阶段 2：重路由后残余冲突 0 与绿色状态横幅（右侧结果区局部帧）
  await page.evaluate(() => window.scrollTo(0, 0));
  await settle(page, 120);
  const resultClip = await page.evaluate(() => {
    const panel = document.querySelector(".panel-right")!.getBoundingClientRect();
    const title = document.querySelector(".panel-right .panel-title")!.getBoundingClientRect();
    const table = document.querySelector(".panel-right .table-wrap")!.getBoundingClientRect();
    return {
      x: Math.max(0, panel.left),
      y: Math.max(0, title.top - 4),
      width: panel.width,
      height: table.bottom - title.top + 12,
    };
  });
  await page.screenshot({
    path: path.join(outDir, `02_rerouted-zero-conflict-${viewport.name}.png`),
    clip: resultClip,
  });
  written.push(`02_rerouted-zero-conflict-${viewport.name}.png`);

  // 阶段 3：pins.h 预览（#pragma once 与 PIN_ 宏、复制/下载按钮）
  await scrollTo(page, ".panel-right .code-block", "center");
  const pinsClip = await page.evaluate(() => {
    const panel = document.querySelector(".panel-right")!.getBoundingClientRect();
    const labels = [...document.querySelectorAll(".panel-right .section-label")];
    const label = labels[labels.length - 1].getBoundingClientRect();
    const code = document.querySelector(".panel-right .code-block")!.getBoundingClientRect();
    return {
      x: Math.max(0, panel.left),
      y: Math.max(0, label.top - 4),
      width: panel.width,
      height: code.bottom - label.top + 8,
    };
  });
  await page.screenshot({
    path: path.join(outDir, `03_pins-header-${viewport.name}.png`),
    clip: pinsClip,
  });
  written.push(`03_pins-header-${viewport.name}.png`);

  // 阶段 4：自然语言清单零键降级编译并重算
  await page.evaluate(() => window.scrollTo(0, 0));
  await page.locator("#bom-input").fill(
    "Wi-Fi 温室：风扇 PWM GPIO16，蜂鸣器 GPIO17，土壤传感器 GPIO27",
  );
  await page.locator('[data-action="compile"]').click();
  await page.waitForFunction(() => document.body.textContent?.includes("零 Key 正则词典降级"));
  await settle(page);
  await shot("04_bom-fallback");

  await context.close();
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
      files.push(...(await captureViewport(browser, viewport)));
    }
    console.log(`verify_shots ready (${files.length} files):`);
    for (const file of files) {
      console.log(`  ${file}`);
    }
  } finally {
    if (browser) {
      await browser.close();
    }
    stopServer(server);
  }
}

void main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
