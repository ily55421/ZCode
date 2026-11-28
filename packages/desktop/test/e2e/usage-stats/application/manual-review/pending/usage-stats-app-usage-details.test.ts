import { join, resolve } from "node:path";
import {
  TID_SETTINGS_SECTION_NAV,
  TID_SETTINGS_USAGE_TAB,
  TID_TASK_SETTINGS_BUTTON,
  testId,
} from "@zcode/shared/test-ids";
import {
  clearAppData,
  clickTestIdByDom,
  getE2EAppDataPaths,
  waitForDefaultWorkspaceReady,
} from "#e2e/helpers/desktop-app";
import { clearRendererViewport, setRendererViewport } from "#e2e/helpers/renderer-viewport";
import {
  APP_USAGE_DETAILS_E2E as FIXTURE,
  appUsageE2EDay,
  incrementAppUsageDetailsE2EFixture,
  seedAppUsageDetailsE2EFixture,
  seedAppUsageE2EFixture,
} from "#e2e/helpers/usage-stats-app-usage-fixture";

const ROOT = "[data-app-usage-panel]";
const DETAILS = `${ROOT} [data-app-usage-details-level]`;
const ITEMS = `${DETAILS} [data-app-usage-detail-key]`;
const MODEL_A = JSON.stringify([FIXTURE.providerA, FIXTURE.modelId]);
const MODEL_B = JSON.stringify([FIXTURE.providerB, FIXTURE.modelId]);
type DetailRow = { key: string; label: string; tokens: number; text: string };

// 新候选保留pending。只通过真实Host/CLI查询隔离SQLite，不拦截服务、不调用真实provider。
// US-AU-07目前验证快速切换与刷新；确定性延迟/错误注入及US-AU-08查询计划由CLI/后续运行证据负责。
describe("App Usage details manual review E2E", () => {
  before(async function () {
    this.timeout(180_000);
    await waitForDefaultWorkspaceReady(60_000);
    const paths = getE2EAppDataPaths();
    // 修复依据：workspace就绪不保证CLI已建库；复用现有storage-migrate入口初始化隔离HOME。
    await seedAppUsageE2EFixture({
      cliEntryPoint: resolve("../../apps/zcode-cli/packages/cli/dist/zcode.cjs"),
      e2eHomeDir: paths.homeDir,
      workspacePath: paths.workspace,
    });
    seedAppUsageDetailsE2EFixture(paths.homeDir);
    await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
      timeout: 20_000,
      timeoutMsg: "无法打开设置",
    });
    await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "usage"), {
      timeout: 20_000,
      timeoutMsg: "找不到Usage分区",
    });
    await clickTestIdByDom(testId(TID_SETTINGS_USAGE_TAB, "app"), {
      timeout: 20_000,
      timeoutMsg: "找不到App Usage页签",
    });
    await $(ROOT).waitForDisplayed({ timeout: 30_000 });
  });

  beforeEach(async function () {
    this.timeout(60_000);
    await closeDetails();
    seedAppUsageDetailsE2EFixture(getE2EAppDataPaths().homeDir);
    await range("today");
    await stats({ totalTokens: 0 });
    await range("7d");
    await refresh();
    await stats({ lifetimeTokens: FIXTURE.lifetimeTokens, totalTokens: FIXTURE.windowTokens });
  });

  after(async () => {
    await clearAppData();
  });

  it("US-AU-02/05/08: provider+model身份、完整清单、其他对账与长期活动范围", async function () {
    this.timeout(120_000);
    await stats({
      totalTokens: 3_611,
      activeDays: 1,
      dailyAverage: 3_611,
      totalSessions: 49,
      totalTurns: 57,
    });
    await expect(model(MODEL_A)).toHaveAttribute("data-value", String(FIXTURE.modelATokens));
    await expect(model(MODEL_B)).toHaveAttribute("data-value", String(FIXTURE.providerBTokens));
    await expect(model(MODEL_A)).toHaveAttribute(
      "aria-label",
      expect.stringContaining(FIXTURE.providerA),
    );
    await expect(model(MODEL_B)).toHaveAttribute(
      "aria-label",
      expect.stringContaining(FIXTURE.providerB),
    );
    // 48次attempt包含一次失败重试，不能显示为48轮对话。
    await expect(model(MODEL_A)).toHaveAttribute("aria-label", expect.stringContaining("48"));
    await browser.waitUntil(
      async () => (await $$(`${ROOT} [data-app-usage-model]`).length) === 11,
      { timeout: 20_000, timeoutMsg: "完整清单必须包含11个真实身份，不得只保留环图Top6" },
    );
    expect(await modelTotal()).toBe(FIXTURE.windowTokens);
    await expect(model(JSON.stringify([null, null]))).toHaveAttribute("data-value", "5");
    await expect($(`${ROOT} [data-app-usage-model='other-models']`)).not.toExist();
    await expect($(`${ROOT} [data-app-usage-legend='other-models']`)).toExist();
    expect(await $$(`${ROOT} [data-app-usage-legend]`).length).toBe(7);
    await assertTrendTooltip();

    // 逐个核对完整清单的真实模型明细；其他只是图形聚合，不能成为查询身份。
    const models = await browser.execute(
      (root) =>
        Array.from(document.querySelectorAll(`${root} [data-app-usage-model]`)).map((item) => ({
          identity: item.getAttribute("data-app-usage-model")!,
          tokens: Number(item.getAttribute("data-value")),
        })),
      ROOT,
    );
    for (const entry of models) {
      await chooseModel(entry.identity);
      const count = entry.identity === MODEL_A ? FIXTURE.projectCount : 1;
      await waitDetails("project", Math.min(20, count));
      const projects = await loadAllDetails(count);
      expect(projects.reduce((sum, item) => sum + item.tokens, 0)).toBe(entry.tokens);
      await closeDetails();
    }

    await range("all");
    await stats({ lifetimeTokens: 8_611, totalTokens: 8_611 });
    await expect(model(JSON.stringify([FIXTURE.providerA, "e2e-history-model"]))).toHaveAttribute(
      "data-value",
      "5000",
    );
    expect(await modelTotal()).toBe(8_611);
    const days = await browser.execute(
      (root) =>
        Array.from(document.querySelectorAll(`${root} [data-app-usage-day]`)).map((item) => ({
          date: item.getAttribute("data-app-usage-day"),
          tokens: Number(item.getAttribute("data-value")),
        })),
      ROOT,
    );
    expect(days.length).toBeGreaterThanOrEqual(365);
    expect(days.length).toBeLessThanOrEqual(366);
    expect(days.some((day) => day.date === appUsageE2EDay(400))).toBe(false);
    expect(days.reduce((sum, day) => sum + day.tokens, 0)).toBe(3_611);
    const ticks = await $(`${ROOT} .recharts-xAxis`).getText();
    expect(ticks).toMatch(/\d{4}-\d{2}/);
  });

  it("US-AU-06: 项目与会话有界分页、服务端搜索、返回及软删除匿名", async function () {
    this.timeout(180_000);
    await chooseModel(MODEL_A);
    await waitDetails("project", 20);
    const firstProjects = await detailRows();
    const projects = await loadAllDetails(FIXTURE.projectCount);
    expect(projects.slice(0, 20).map((item) => item.key)).toEqual(
      firstProjects.map((item) => item.key),
    );
    expect(new Set(projects.map((item) => item.key)).size).toBe(FIXTURE.projectCount);
    expect(projects.reduce((sum, item) => sum + item.tokens, 0)).toBe(FIXTURE.modelATokens);
    const primaryProject = projects.find((item) => item.tokens === FIXTURE.projectTokens);
    if (!primaryProject) throw new Error("没有找到340 Token、25会话的项目");
    expect(primaryProject.text).toMatch(/\b26\b/);
    expect(primaryProject.text).toMatch(/\b25\b/);
    // 以界面真实label构造查询，避免假定不透明projectKey的编码或显示名称规则。
    const projectSearch = projects[projects.length - 1]?.label;
    if (!projectSearch) throw new Error("项目缺少可搜索名称");
    await search(projectSearch);
    const matching = projects.filter((item) =>
      item.label.toLocaleLowerCase().includes(projectSearch.toLocaleLowerCase()),
    );
    await waitDetails("project", Math.min(20, matching.length));
    const searched = await loadAllDetails(matching.length);
    expect(searched.map((item) => item.key).sort()).toEqual(
      matching.map((item) => item.key).sort(),
    );
    await search("' OR 1=1 --");
    await waitDetails("project", 0);
    await expect($(`${DETAILS} [role='status']`)).not.toHaveText("");
    await search("");
    await waitDetails("project", 20);
    await loadAllDetails(FIXTURE.projectCount);
    await detail(primaryProject.key).click();
    await waitDetails("session", 20);
    const firstSessions = await detailRows();
    const sessions = await loadAllDetails(FIXTURE.projectSessionCount);
    expect(sessions.slice(0, 20).map((item) => item.key)).toEqual(
      firstSessions.map((item) => item.key),
    );
    expect(new Set(sessions.map((item) => item.key)).size).toBe(25);
    expect(sessions.reduce((sum, item) => sum + item.tokens, 0)).toBe(FIXTURE.projectTokens);
    const deleted = sessions.filter((item) => /Deleted session|已删除会话/i.test(item.label));
    expect(deleted.length).toBe(1);
    expect(deleted[0]?.tokens).toBe(10);
    const html = await $(ROOT).getHTML();
    expect(html).not.toContain(FIXTURE.deletedTitle);
    expect(html).not.toContain(FIXTURE.deletedPath);
    expect(sessions.map((item) => item.label).sort()).toEqual(
      [
        "E2E_USAGE_SESSION_project_0",
        ...Array.from(
          { length: 23 },
          (_, index) => `E2E_USAGE_SESSION_page_${String(index).padStart(2, "0")}`,
        ),
        deleted[0]!.label,
      ].sort(),
    );
    const offPage = sessions.find(
      (item) =>
        !firstSessions.some((first) => first.key === item.key) &&
        item.label.startsWith("E2E_USAGE_SESSION_"),
    );
    if (!offPage) throw new Error("没有找到第一页以外的可搜索会话");
    await search(offPage.label);
    await waitDetails("session", 1);
    expect((await detailRows())[0]?.key).toBe(offPage.key);
    await search(FIXTURE.deletedTitle);
    await waitDetails("session", 0);
    await search("' OR 1=1 --");
    await waitDetails("session", 0);
    await $(`${DETAILS} [data-app-usage-back]`).click();
    await waitDetails("project", 20);
    await expect($(`${DETAILS} [data-app-usage-search]`)).toHaveValue("");
    await $(`${DETAILS} [data-app-usage-back]`).click();
    await expect($(DETAILS)).not.toExist();
    await stats({ totalTokens: FIXTURE.windowTokens });
  });

  it("US-AU-07: 快切模型与窗口隔离，刷新同步累计、窗口和已打开会话", async function () {
    this.timeout(120_000);
    await chooseModel(MODEL_A);
    await chooseModel(MODEL_B);
    await waitDetails("project", 1);
    expect((await detailRows())[0]?.tokens).toBe(777);
    await expect($(DETAILS)).toHaveText(expect.stringContaining(FIXTURE.providerB));
    await search("E2E_NO_SUCH_PROJECT");
    await search("");
    await waitDetails("project", 1);
    expect((await detailRows())[0]?.tokens).toBe(777);
    await range("30d");
    await range("today");
    await stats({ totalTokens: 0, lifetimeTokens: 8_611 });
    await waitDetails("project", 0);
    await range("7d");
    await stats({ totalTokens: 3_611 });
    await chooseModel(MODEL_A);
    await waitDetails("project", 20);
    const primary = (await loadAllDetails(FIXTURE.projectCount)).find(
      (item) => item.tokens === FIXTURE.projectTokens,
    );
    if (!primary) throw new Error("刷新前没有找到目标项目");
    await detail(primary.key).click();
    await waitDetails("session", 20);
    const session = (await loadAllDetails(FIXTURE.projectSessionCount)).find(
      (item) => item.tokens === 100,
    );
    if (!session) throw new Error("刷新前没有找到100 Token会话");
    await search(session.label);
    await waitDetails("session", 1);
    const legend = $(`${ROOT} [data-app-usage-legend='${MODEL_B}']`);
    await legend.click();
    await expect(legend).toHaveAttribute("aria-pressed", "false");
    incrementAppUsageDetailsE2EFixture(getE2EAppDataPaths().homeDir);
    await refresh();
    await stats({ totalTokens: 3_612, lifetimeTokens: 8_612, totalTurns: 57 });
    await expect(model(MODEL_A)).toHaveAttribute("data-value", "2794");
    await waitDetails("session", 1);
    await expect(detail(session.key)).toHaveAttribute("data-value", "101");
    await expect(legend).toHaveAttribute("aria-pressed", "false");
    await $(`${DETAILS} [data-app-usage-back]`).click();
    await waitDetails("project", 20);
    await loadAllDetails(FIXTURE.projectCount);
    await expect(detail(primary.key)).toHaveAttribute("data-value", "341");
  });

  it("US-AU-04/US-CM-01/02: 窄屏浅深主题、活动点键盘与下钻控件可达", async function () {
    this.timeout(180_000);
    await setRendererViewport(430, 760);
    const colors: string[] = [];
    try {
      for (const theme of ["zai-light", "zai-dark"] as const) {
        await setTheme(theme);
        for (const selected of ["today", "7d", "30d", "all"] as const) {
          await range(selected);
          await stats({
            lifetimeTokens: 8_611,
            totalTokens: selected === "today" ? 0 : selected === "all" ? 8_611 : 3_611,
          });
        }
        await range("7d");
        await stats({ totalTokens: 3_611 });
        const date = appUsageE2EDay(1);
        await browser.execute(
          (root, day) =>
            document.querySelector<HTMLElement>(`${root} [data-app-usage-day='${day}']`)?.focus(),
          ROOT,
          appUsageE2EDay(2),
        );
        await browser.keys("Tab");
        expect(
          await browser.execute(() => document.activeElement?.getAttribute("data-app-usage-day")),
        ).toBe(date);
        await expect($(`${ROOT} [data-app-usage-day='${date}']`)).toHaveAttribute(
          "data-value",
          "3611",
        );
        const name = (
          (await $(`${ROOT} [data-app-usage-day='${date}']`).getAttribute("aria-label")) ?? ""
        ).replaceAll(",", "");
        expect(name).toContain("3611");
        expect(name).toMatch(/57\s*(?:turn|轮)/i);
        await browser.waitUntil(
          async () => (await $("[role='tooltip']").getText()).replaceAll(",", "").includes("3611"),
          { timeout: 10_000, timeoutMsg: "窄屏活动点聚焦没有精确Token提示" },
        );
        const box = await browser.execute(() => {
          const bounds = document.querySelector("[role='tooltip']")!.getBoundingClientRect();
          return { x: bounds.x, width: bounds.width };
        });
        expect(box.x).toBeGreaterThanOrEqual(0);
        expect(box.x + box.width).toBeLessThanOrEqual(431);
        await browser.keys("Escape");
        await chooseModel(MODEL_A);
        await waitDetails("project", 20);
        await search("' OR 1=1 --");
        await waitDetails("project", 0);
        await search("");
        await waitDetails("project", 20);
        await loadAllDetails(23);
        await closeDetails();
        const layout = await browser.execute((root) => {
          const panel = document.querySelector<HTMLElement>(root)!;
          const bounds = panel.getBoundingClientRect();
          const style = getComputedStyle(panel);
          return {
            left: bounds.left,
            right: bounds.right,
            overflow: panel.scrollWidth - panel.clientWidth,
            surface: style.getPropertyValue("--color-surface").trim(),
            foreground: style.color,
          };
        }, ROOT);
        expect(layout.left).toBeGreaterThanOrEqual(0);
        expect(layout.right).toBeLessThanOrEqual(431);
        expect(layout.overflow).toBeLessThanOrEqual(1);
        expect(layout.foreground).not.toBe("rgba(0, 0, 0, 0)");
        expect(layout.surface.length).toBeGreaterThan(0);
        colors.push(layout.surface);
        if (process.env.ZCODE_E2E_ARTIFACT_DIR) {
          await browser.saveScreenshot(
            join(process.env.ZCODE_E2E_ARTIFACT_DIR, `app-usage-430-${theme}.png`),
          );
        }
      }
      expect(colors[0]).not.toBe(colors[1]);
    } finally {
      await setTheme("zai-light");
      await clearRendererViewport();
    }
  });
});

function model(identity: string) {
  return $(`${ROOT} [data-app-usage-model='${identity}']`);
}
function detail(key: string) {
  return $(`${ITEMS}[data-app-usage-detail-key=${JSON.stringify(key)}]`);
}

async function range(value: string): Promise<void> {
  await $(`${ROOT} [data-app-usage-range='${value}']`).click();
  await expect($(`${ROOT} [data-app-usage-range='${value}']`)).toHaveAttribute(
    "aria-pressed",
    "true",
  );
}

async function stats(expected: Record<string, number>): Promise<void> {
  await browser.waitUntil(
    async () =>
      browser.execute(
        (root, values) =>
          Object.entries(values).every(([key, value]) => {
            const actual = document
              .querySelector(`${root} [data-app-usage-stat='${key}']`)
              ?.getAttribute("data-value");
            return (
              actual !== undefined && actual !== null && actual !== "" && Number(actual) === value
            );
          }),
        ROOT,
        expected,
      ),
    { timeout: 20_000, timeoutMsg: `窗口/累计指标不符: ${JSON.stringify(expected)}` },
  );
}

async function modelTotal(): Promise<number> {
  return browser.execute(
    (root) =>
      Array.from(document.querySelectorAll(`${root} [data-app-usage-model]`)).reduce(
        (sum, item) => sum + Number(item.getAttribute("data-value")),
        0,
      ),
    ROOT,
  );
}

async function chooseModel(identity: string): Promise<void> {
  await model(identity).waitForExist({ timeout: 20_000 });
  const legendBefore = await browser.execute(
    (root) =>
      Array.from(document.querySelectorAll(`${root} [data-app-usage-legend]`)).map((item) => [
        item.getAttribute("data-app-usage-legend"),
        item.getAttribute("aria-pressed"),
      ]),
    ROOT,
  );
  await model(identity).click();
  await expect(model(identity)).toHaveAttribute("aria-pressed", "true");
  expect(
    await browser.execute(
      (root) =>
        Array.from(document.querySelectorAll(`${root} [data-app-usage-legend]`)).map((item) => [
          item.getAttribute("data-app-usage-legend"),
          item.getAttribute("aria-pressed"),
        ]),
      ROOT,
    ),
  ).toEqual(legendBefore);
}

async function waitDetails(level: "project" | "session", count: number): Promise<void> {
  await browser.waitUntil(
    async () =>
      browser.execute(
        (root, expectedLevel, expectedCount) => {
          const details = document.querySelector(
            `${root} [data-app-usage-details-level='${expectedLevel}']`,
          );
          return (
            details !== null &&
            details.getAttribute("aria-busy") === "false" &&
            details.querySelectorAll("[data-app-usage-detail-key]").length === expectedCount
          );
        },
        ROOT,
        level,
        count,
      ),
    { timeout: 20_000, timeoutMsg: `${level}明细没有收敛至${count}条` },
  );
}

async function detailRows(): Promise<DetailRow[]> {
  return browser.execute(
    (selector) =>
      Array.from(document.querySelectorAll<HTMLElement>(selector)).map((item) => ({
        key: item.getAttribute("data-app-usage-detail-key") ?? "",
        label: item.querySelector("span")?.textContent?.trim() ?? "",
        tokens: Number(item.getAttribute("data-value")),
        text: item.innerText,
      })),
    ITEMS,
  );
}

async function loadAllDetails(total: number): Promise<DetailRow[]> {
  let rows = await detailRows();
  while (rows.length < total) {
    const before = rows.map((item) => item.key);
    await $(`${DETAILS} [data-app-usage-more]`).click();
    await browser.waitUntil(async () => (await detailRows()).length > before.length, {
      timeout: 20_000,
      timeoutMsg: "加载更多没有追加新明细",
    });
    rows = await detailRows();
    expect(rows.slice(0, before.length).map((item) => item.key)).toEqual(before);
    expect(new Set(rows.map((item) => item.key)).size).toBe(rows.length);
    expect(rows.length - before.length).toBeLessThanOrEqual(20);
  }
  expect(rows.length).toBe(total);
  await expect($(`${DETAILS} [data-app-usage-more]`)).not.toExist();
  return rows;
}

async function search(value: string): Promise<void> {
  await $(`${DETAILS} [data-app-usage-search]`).setValue(value);
  await browser.keys("Enter");
}

async function closeDetails(): Promise<void> {
  for (let level = 0; level < 2 && (await $(DETAILS).isExisting()); level += 1) {
    const previous = await $(DETAILS).getAttribute("data-app-usage-details-level");
    await $(`${DETAILS} [data-app-usage-back]`).click();
    await browser.waitUntil(
      async () =>
        !(await $(DETAILS).isExisting()) ||
        (await $(DETAILS).getAttribute("data-app-usage-details-level")) !== previous,
      { timeout: 10_000, timeoutMsg: "返回按钮没有切换明细层级" },
    );
  }
}

async function refresh(): Promise<void> {
  await browser.waitUntil(async () => (await $(ROOT).getAttribute("aria-busy")) === "false", {
    timeout: 20_000,
    timeoutMsg: "App Usage仍在加载，刷新按钮未就绪",
  });
  for (const button of await $$(`${ROOT} button`)) {
    if (/^(Refresh|刷新)$/.test((await button.getText()).trim())) {
      await button.click();
      return;
    }
  }
  throw new Error("找不到App Usage刷新按钮");
}

async function assertTrendTooltip(): Promise<void> {
  const peak = $(`${ROOT} .recharts-reference-dot circle`);
  await peak.waitForExist({ timeout: 20_000 });
  await peak.moveTo();
  await browser.waitUntil(
    async () => {
      const text = (await $(`${ROOT} .recharts-tooltip-wrapper`).getText()).replaceAll(",", "");
      return text.includes("3611") && /token/i.test(text) && /Other|其他/i.test(text);
    },
    { timeout: 10_000, timeoutMsg: "趋势Tooltip没有以精确总量3611 Token对账到其他模型" },
  );
  const visibleTokens = await browser.execute(
    (root) =>
      Array.from(
        document.querySelectorAll(
          `${root} .recharts-tooltip-wrapper .font-mono.font-medium.tabular-nums`,
        ),
      ).map((item) => Number((item.textContent ?? "").replaceAll(",", ""))),
    ROOT,
  );
  expect(visibleTokens.sort((left, right) => left - right)).toEqual([5, 6, 7, 8, 15, 777, 2_793]);
  expect(visibleTokens.reduce((sum, value) => sum + value, 0)).toBe(FIXTURE.windowTokens);
}

async function setTheme(theme: "zai-light" | "zai-dark"): Promise<void> {
  expect(
    await browser.execute((next) => {
      const actions = (window as typeof window & { __testActions?: Record<string, unknown> })
        .__testActions;
      const change = actions?.setTheme;
      if (typeof change !== "function") return false;
      (change as (value: string) => void)(next);
      return true;
    }, theme),
  ).toBe(true);
}
