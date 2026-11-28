import assert from "node:assert/strict";
import { before, after, test } from "node:test";
import { fileURLToPath } from "node:url";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { build, preview } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { chromium } from "playwright-core";

const root = fileURLToPath(new URL("../../../../../../", import.meta.url));
const entry =
  "/packages/ui/test/browser/manual-review/pending/conversation-full-process.fixture.tsx";
const artifacts =
  process.env.ZCODE_E2E_ARTIFACT_DIR || join(root, "Temp/out/conversation-full-process");
let server, browser, origin;
before(async () => {
  await mkdir(artifacts, { recursive: true });
  await writeFile(
    join(artifacts, "index.html"),
    '<!doctype html><meta name="viewport" content="width=device-width, initial-scale=1"><link rel="icon" href="data:,"><div id="root"></div><script type="module" src="/conversation-fixture.tsx"></script>',
  );
  // 使用生产构建，避免 Windows 开发服务器逐个加载整套对话组件依赖。
  await build({
    root: artifacts,
    configFile: false,
    base: "./",
    logLevel: "warn",
    plugins: [react(), tailwindcss()],
    resolve: {
      alias: { "@": `${root}packages/ui/src`, "/conversation-fixture.tsx": root + entry.slice(1) },
    },
    build: {
      outDir: join(artifacts, "out"),
      emptyOutDir: true,
      minify: false,
      chunkSizeWarningLimit: 10000,
    },
  });
  server = await preview({
    root: artifacts,
    configFile: false,
    build: { outDir: join(artifacts, "out") },
    preview: { host: "127.0.0.1", port: 0 },
  });
  origin = server.resolvedUrls.local[0];
  browser = await chromium.launch(
    process.env.CHROME_EXECUTABLE_PATH
      ? { executablePath: process.env.CHROME_EXECUTABLE_PATH }
      : { channel: "chrome" },
  );
});
after(async () => {
  await browser?.close();
  await server?.close();
});

for (const width of [390, 1200])
  for (const theme of ["light", "dark"])
    for (const locale of ["zh-CN", "en-US"]) {
      test(`主对话完整过程 ${width}/${theme}/${locale}`, async () => {
        const page = await browser.newPage({ viewport: { width, height: 900 } });
        page.setDefaultTimeout(10000);
        page.setDefaultNavigationTimeout(120000);
        const errors = [];
        page.on("pageerror", (error) => {
          errors.push(error.stack ?? error.message);
          console.error(error.stack);
        });
        try {
          const url = `${origin}?theme=${theme}&locale=${locale}`;
          await page.goto(url, { waitUntil: "domcontentloaded" });
          const status = page.locator("[data-conversation-work-status]");
          await status.waitFor();
          assert.match(
            await status.innerText(),
            locale === "zh-CN" ? /已工作 42 秒/ : /Worked for 42s/,
          );
          assert.equal(await status.getAttribute("data-duration-ms"), "42000");
          assert.equal(await status.getAttribute("data-reasoning-count"), "2");
          assert.equal(await status.getAttribute("data-tool-call-count"), "3");
          const full = page.locator("[data-conversation-full-process-trigger]");
          await full.click();
          assert.equal(await full.getAttribute("aria-pressed"), "true");
          const thoughts = page.getByTestId("chat-reasoning-content");
          await thoughts.nth(1).waitFor({ state: "visible" });
          assert.equal(await thoughts.count(), 2);
          assert.match(
            await thoughts.nth(0).innerText(),
            /E2E_PROCESS_FIRST[\s\S]*E2E_PROCESS_FIRST_END/,
          );
          assert.match(
            await thoughts.nth(1).innerText(),
            /E2E_PROCESS_SECOND[\s\S]*E2E_PROCESS_SECOND_END/,
          );
          const thoughtScroll = page.locator("[data-reasoning-scroll-mask]").first();
          assert.equal(
            await thoughtScroll.evaluate((el) => getComputedStyle(el).maxHeight),
            "none",
          );
          assert.equal(await page.locator("[data-consecutive-summary-group]").count(), 0);
          assert.deepEqual(
            await page
              .locator("[data-tool-call-id][data-tool-name]")
              .evaluateAll((els) => els.map((el) => el.dataset.toolCallId)),
            ["process-read", "process-bash", "process-todo"],
          );
          const rowIds = await page
            .locator("[data-row-id]")
            .evaluateAll((els) =>
              els.map((el) => Number(el.dataset.rowId)).filter((id) => id >= 3 && id <= 8),
            );
          assert.deepEqual([...new Set(rowIds)], [3, 4, 5, 6, 7, 8]);
          await page.screenshot({
            path: join(artifacts, `${width}-${theme}-${locale}.png`),
            fullPage: true,
            animations: "disabled",
          });
          assert.ok(
            await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth + 1),
          );
          await full.click();
          assert.equal(await full.getAttribute("aria-pressed"), "false");
          await page.reload();
          await status.waitFor();
          assert.equal(await status.getAttribute("data-duration-ms"), "42000");
          await page.goto(`${url}&missingTime=1`);
          await status.waitFor();
          assert.match(
            await status.innerText(),
            locale === "zh-CN" ? /耗时未记录/ : /Duration not recorded/,
          );
          await full.click();
          await thoughts.nth(1).waitFor({ state: "visible" });
          assert.match(
            await page.getByTestId("chat-reasoning-trigger").first().innerText(),
            locale === "zh-CN" ? /耗时未记录/ : /Duration not recorded/,
          );
          assert.deepEqual(errors, []);
        } catch (error) {
          console.error({ errors, body: (await page.locator("body").innerText()).slice(0, 4000) });
          await page
            .screenshot({
              path: join(artifacts, `${width}-${theme}-${locale}-failed.png`),
              fullPage: true,
            })
            .catch(() => {});
          throw error;
        } finally {
          await page.close();
        }
      });
    }
