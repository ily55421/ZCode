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
import {
  APP_USAGE_E2E_PROVIDER,
  appUsageE2EDay,
  clearAppUsageE2EFixture,
} from "#e2e/helpers/usage-stats-app-usage-fixture";

const ROOT = "[data-app-usage-panel]";
const LIFETIME = {
  lifetimeTokens: 9_510,
  peakDayTokens: 5_000,
  longestSessionMs: 5_400_000,
  currentStreakDays: 7,
  longestStreakDays: 7,
};

describe("Usage Stats App Usage E2E", () => {
  after(async () => {
    await clearAppData();
  });

  it("US-AU-02/03/04/05: 自然日窗口、累计不变、日点活动与可筛选模型趋势", async function () {
    this.timeout(120_000);
    await openAppUsage();
    await assertWindow("7d", 2_406, 6, 2, 6, "e2e-model-alpha");
    await assertStats(LIFETIME);
    await assertActivityWindow(7);
    // 修复依据：7d从六天前当地零时开始，不能沿用旧的精确时间戳减7天断言。
    await expect($(`${ROOT} [data-app-usage-day='${appUsageE2EDay(6)}']`)).toHaveAttribute(
      "data-value",
      "103",
    );
    await expect($(`${ROOT} [data-app-usage-day='${appUsageE2EDay(7)}']`)).not.toExist();
    await assertKeyboardActivityPoint();

    await selectRange("today");
    await assertWindow("today", 0, 0, 0, 0);
    await assertActivityWindow(1);
    await assertStats(LIFETIME);
    await expect($(`${ROOT} [data-app-usage-model]`)).not.toExist();

    await selectRange("30d");
    await assertWindow("30d", 4_510, 8, 2, 8, "e2e-model-gamma");
    await assertActivityWindow(30);
    await assertStats(LIFETIME);

    await selectRange("all");
    await assertWindow("all", 9_510, 9, 2, 9, "e2e-model-old");
    await assertStats(LIFETIME);
    const dates = await activityDates();
    expect(dates.length).toBeGreaterThanOrEqual(365);
    expect(dates.length).toBeLessThanOrEqual(366);
    expect(dates[dates.length - 1]).toBe(appUsageE2EDay(0));
    await browser.waitUntil(async () => (await $$(`${ROOT} [data-app-usage-model]`).length) === 9, {
      timeout: 20_000,
      timeoutMsg: "all没有显示完整9个模型，其他模型不能替代清单项",
    });
    const modelTotal = await browser.execute(
      (root) =>
        Array.from(document.querySelectorAll(`${root} [data-app-usage-model]`)).reduce(
          (sum, item) => sum + Number(item.getAttribute("data-value")),
          0,
        ),
      ROOT,
    );
    expect(modelTotal).toBe(9_510);
    await assertTrendLegend();
  });

  it("US-AU-01: usage facts 清空并刷新后累计与窗口均为确定空态", async function () {
    this.timeout(60_000);
    clearAppUsageE2EFixture(getE2EAppDataPaths().homeDir);
    await refreshUsage();
    await assertStats({
      lifetimeTokens: 0,
      peakDayTokens: 0,
      longestSessionMs: 0,
      currentStreakDays: 0,
      longestStreakDays: 0,
      totalTokens: 0,
      activeDays: 0,
      dailyAverage: 0,
      totalSessions: 0,
      totalTurns: 0,
    });
    await browser.waitUntil(
      async () => /No usage data yet|还没有可展示的数据/.test(await $(ROOT).getText()),
      { timeout: 20_000, timeoutMsg: "清空usage facts后没有显示App Usage空态" },
    );
    await expect($(`${ROOT} [data-app-usage-model]`)).not.toExist();
    await expect($(`${ROOT} [data-app-usage-legend]`)).not.toExist();
    expect(
      await browser.execute(
        (root) =>
          Array.from(document.querySelectorAll(`${root} [data-app-usage-day]`)).every(
            (day) => Number(day.getAttribute("data-value")) === 0,
          ),
        ROOT,
      ),
    ).toBe(true);
  });
});

async function openAppUsage(): Promise<void> {
  await waitForDefaultWorkspaceReady(60_000);
  await clickTestIdByDom(TID_TASK_SETTINGS_BUTTON, {
    timeout: 20_000,
    timeoutMsg: "无法打开设置页",
  });
  await clickTestIdByDom(testId(TID_SETTINGS_SECTION_NAV, "usage"), {
    timeout: 20_000,
    timeoutMsg: "Usage分区没有出现",
  });
  await clickTestIdByDom(testId(TID_SETTINGS_USAGE_TAB, "app"), {
    timeout: 20_000,
    timeoutMsg: "App Usage tab没有出现",
  });
  await $(ROOT).waitForDisplayed({ timeout: 30_000 });
}

async function selectRange(range: string): Promise<void> {
  await $(`${ROOT} [data-app-usage-range='${range}']`).click();
}

async function assertStats(expected: Record<string, number>): Promise<void> {
  await browser.waitUntil(
    async () =>
      browser.execute(
        (root, values) =>
          Object.entries(values).every(([name, value]) => {
            const metric = document.querySelector(`${root} [data-app-usage-stat='${name}']`);
            const exact = metric?.getAttribute("data-value");
            return exact !== null && exact !== undefined && exact !== "" && Number(exact) === value;
          }),
        ROOT,
        expected,
      ),
    { timeout: 20_000, timeoutMsg: `精确指标不符: ${JSON.stringify(expected)}` },
  );
}

async function assertWindow(
  range: string,
  tokens: number,
  days: number,
  sessions: number,
  turns: number,
  favorite?: string,
): Promise<void> {
  await expect($(`${ROOT} [data-app-usage-range='${range}']`)).toHaveAttribute(
    "data-state",
    "active",
  );
  await assertStats({
    totalTokens: tokens,
    activeDays: days,
    dailyAverage: days ? tokens / days : 0,
    totalSessions: sessions,
    totalTurns: turns,
  });
  const window = $(`${ROOT} [data-app-usage-window]`);
  await expect(window).toHaveText(expect.stringContaining(appUsageE2EDay(0)));
  if (range !== "all") {
    const offset = range === "today" ? 0 : range === "7d" ? 6 : 29;
    await expect(window).toHaveText(expect.stringContaining(appUsageE2EDay(offset)));
  }
  if (favorite) {
    await expect($(`${ROOT} [data-app-usage-stat='favoriteModel']`)).toHaveAttribute(
      "data-value",
      expect.stringContaining(favorite),
    );
  }
}

async function activityDates(): Promise<string[]> {
  return browser.execute(
    (root) =>
      Array.from(document.querySelectorAll(`${root} [data-app-usage-day]`)).map(
        (day) => day.getAttribute("data-app-usage-day") ?? "",
      ),
    ROOT,
  );
}

async function assertActivityWindow(count: number): Promise<void> {
  await browser.waitUntil(async () => (await activityDates()).length === count, {
    timeout: 20_000,
    timeoutMsg: `日点活动没有跟随窗口变为${count}天`,
  });
  const dates = await activityDates();
  expect(dates).toEqual(
    Array.from({ length: count }, (_, index) => appUsageE2EDay(count - 1 - index)),
  );
  // App Usage不再提供共享年度热力图的每周/累计模式；Coding Plan仍由原有case维护。
  const legacyModes = await browser.execute(
    (root) =>
      Array.from(document.querySelectorAll(`${root} button`)).filter((button) =>
        /^(Weekly|Cumulative|每周|累计)$/i.test(button.textContent?.trim() ?? ""),
      ).length,
    ROOT,
  );
  expect(legacyModes).toBe(0);
}

async function assertKeyboardActivityPoint(): Promise<void> {
  const previousDay = appUsageE2EDay(2);
  const focusedDay = appUsageE2EDay(1);
  await browser.execute(
    (root, date) =>
      document.querySelector<HTMLElement>(`${root} [data-app-usage-day='${date}']`)?.focus(),
    ROOT,
    previousDay,
  );
  await browser.keys("Tab");
  expect(
    await browser.execute(() => document.activeElement?.getAttribute("data-app-usage-day")),
  ).toBe(focusedDay);
  const point = $(`${ROOT} [data-app-usage-day='${focusedDay}']`);
  const name = ((await point.getAttribute("aria-label")) ?? "").replaceAll(",", "");
  expect(name).toContain("1200");
  expect(name).toMatch(/token/i);
  expect(name).toMatch(/1\s*(?:turn|轮)/i);
  await browser.waitUntil(async () => /1[,.]?200/.test(await $("[role='tooltip']").getText()), {
    timeout: 10_000,
    timeoutMsg: "键盘聚焦活动点没有展示精确Token提示",
  });
  await browser.keys("Escape");
}

async function assertTrendLegend(): Promise<void> {
  const alpha = JSON.stringify([APP_USAGE_E2E_PROVIDER, "e2e-model-alpha"]);
  await browser.waitUntil(async () => (await $$(`${ROOT} [data-app-usage-legend]`).length) === 7, {
    timeout: 20_000,
    timeoutMsg: "9个模型没有生成Top6与其他模型图例",
  });
  await expect($(`${ROOT} [data-app-usage-legend='other-models']`)).toExist();
  const axisBefore = await $(`${ROOT} .recharts-yAxis`).getText();
  expect(axisBefore.trim().length).toBeGreaterThan(0);
  // 图例是实际可聚焦按钮；逐个关闭后必须保留最后一条，Y轴也需随可见峰值收敛。
  for (const button of await $$(`${ROOT} [data-app-usage-legend]`)) {
    if ((await button.getAttribute("data-app-usage-legend")) !== alpha) {
      await button.click();
      await expect(button).toHaveAttribute("aria-pressed", "false");
    }
  }
  const last = $(`${ROOT} [data-app-usage-legend='${alpha}']`);
  await expect(last).toHaveAttribute("aria-pressed", "true");
  await expect(last).toBeDisabled();
  await browser.waitUntil(
    async () => (await $(`${ROOT} .recharts-yAxis`).getText()) !== axisBefore,
    { timeout: 10_000, timeoutMsg: "隐藏5000峰值后Y轴没有按可见模型重新计算" },
  );
  await expect($(`${ROOT} .recharts-reference-dot`)).toExist();
  // 只改变趋势筛选，窗口摘要和完整模型清单必须保持全量。
  await assertStats({ totalTokens: 9_510 });
  expect(await $$(`${ROOT} [data-app-usage-model]`).length).toBe(9);
  const other = $(`${ROOT} [data-app-usage-legend='other-models']`);
  await other.click();
  await expect(other).toHaveAttribute("aria-pressed", "true");
  await expect(last).not.toBeDisabled();
}

async function refreshUsage(): Promise<void> {
  for (const button of await $$(`${ROOT} button`)) {
    if (
      /^(Refresh|刷新)$/.test((await button.getText()).trim()) ||
      /^(Refresh|刷新)$/.test((await button.getAttribute("aria-label")) ?? "")
    ) {
      await button.click();
      return;
    }
  }
  throw new Error("找不到App Usage刷新按钮");
}
