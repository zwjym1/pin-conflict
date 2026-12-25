import { expect, type Page } from "@playwright/test";

export const TOUR_STORAGE_KEY = "pinconflict.onboarding.v1";

export interface Diagnostics {
  consoleErrors: string[];
  pageErrors: string[];
  externalRequests: string[];
}

export function trackDiagnostics(page: Page): Diagnostics {
  const diagnostics: Diagnostics = {
    consoleErrors: [],
    pageErrors: [],
    externalRequests: [],
  };
  page.on("console", (msg) => {
    if (msg.type() === "error") diagnostics.consoleErrors.push(msg.text());
  });
  page.on("pageerror", (error) => diagnostics.pageErrors.push(error.message));
  page.on("request", (request) => {
    const url = request.url();
    if (
      !url.startsWith("http://127.0.0.1:4317") &&
      !url.startsWith("data:") &&
      !url.startsWith("blob:")
    ) {
      diagnostics.externalRequests.push(url);
    }
  });
  return diagnostics;
}

export function expectDiagnosticsClean(diagnostics: Diagnostics): void {
  expect(diagnostics.consoleErrors, "控制台不应有 error").toEqual([]);
  expect(diagnostics.pageErrors, "页面不应有未捕获异常").toEqual([]);
  expect(diagnostics.externalRequests, "不应发出任何外网请求").toEqual([]);
}

export async function waitSettled(page: Page, extraMs = 140): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts?.ready;
    await new Promise<void>((resolve) => {
      requestAnimationFrame(() => requestAnimationFrame(() => resolve()));
    });
  });
  await page.waitForTimeout(extraMs);
}

export async function openApp(page: Page, options: { skipTour?: boolean } = {}): Promise<void> {
  const skipTour = options.skipTour ?? true;
  if (skipTour) {
    await page.addInitScript((key) => {
      try {
        window.localStorage.setItem(key, "1");
      } catch {
        // ignore
      }
    }, TOUR_STORAGE_KEY);
  }
  await page.goto("/");
  await expect(page.locator("h1")).toHaveText("PinConflict");
  await expect(page.locator(".workbench .bench-svg")).toBeVisible();
  if (!skipTour) {
    await expect(page.locator(".tour-bar")).toBeVisible();
  }
  await waitSettled(page);
}

export async function openTab(page: Page, tab: "code" | "diag" | "export"): Promise<void> {
  await page.locator(`.focus-tab[data-tab="${tab}"]`).click();
  await expect(page.locator(`.focus-tab[data-tab="${tab}"]`)).toHaveClass(/is-active/);
  await waitSettled(page, 100);
}

export async function openSourceFold(page: Page): Promise<void> {
  await openTab(page, "diag");
  const details = page.locator('details[data-fold="source"]');
  if (!(await details.evaluate((el) => (el as HTMLDetailsElement).open))) {
    await details.locator("summary").click();
    await expect(details).toHaveAttribute("open", "");
  }
  await waitSettled(page, 80);
}

export interface OverflowMetrics {
  docScrollW: number;
  docClientW: number;
  bodyScrollW: number;
  bodyClientW: number;
  stageScrollW: number;
  stageClientW: number;
  panelScrollW: number;
  panelClientW: number;
  focusScrollW: number;
  focusClientW: number;
  stageRatio: number;
}

export async function measureOverflow(page: Page): Promise<OverflowMetrics> {
  return page.evaluate(() => {
    const doc = document.documentElement;
    const body = document.body;
    const stage = document.querySelector<HTMLElement>(".stage");
    const panel = document.querySelector<HTMLElement>(".focus-panel");
    const focusBody = document.querySelector<HTMLElement>(".focus-body");
    return {
      docScrollW: doc.scrollWidth,
      docClientW: doc.clientWidth,
      bodyScrollW: body.scrollWidth,
      bodyClientW: body.clientWidth,
      stageScrollW: stage?.scrollWidth ?? 0,
      stageClientW: stage?.clientWidth ?? 0,
      panelScrollW: panel?.scrollWidth ?? 0,
      panelClientW: panel?.clientWidth ?? 0,
      focusScrollW: focusBody?.scrollWidth ?? 0,
      focusClientW: focusBody?.clientWidth ?? 0,
      stageRatio: stage ? stage.clientWidth / window.innerWidth : 0,
    };
  });
}

export async function expectNoHorizontalOverflow(page: Page, label: string): Promise<void> {
  const m = await measureOverflow(page);
  expect(m.docScrollW, `${label}: html 横向溢出`).toBeLessThanOrEqual(m.docClientW + 1);
  expect(m.bodyScrollW, `${label}: body 横向溢出`).toBeLessThanOrEqual(m.bodyClientW + 1);
  expect(m.stageScrollW, `${label}: stage 横向溢出`).toBeLessThanOrEqual(m.stageClientW + 1);
  expect(m.panelScrollW, `${label}: focus-panel 横向溢出`).toBeLessThanOrEqual(m.panelClientW + 1);
  expect(m.focusScrollW, `${label}: focus-body 横向溢出`).toBeLessThanOrEqual(m.focusClientW + 1);
  expect(m.stageRatio, `${label}: 主画布应占视口 >= 62%`).toBeGreaterThanOrEqual(0.62);
}
