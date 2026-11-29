import { mkdtemp, readFile, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  resetCapturedZCodeAgentTelemetryEnvForTest,
  sanitizeZCodeRuntimeEnvInPlace,
} from "@zcode/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { prepareZCodeTelemetryEnv } from "../src/telemetry-bootstrap.js";

describe("prepareZCodeTelemetryEnv", () => {
  afterEach(() => {
    resetCapturedZCodeAgentTelemetryEnvForTest();
  });

  it("未构建源码启动记录 null 构建事实，terminal logger 继承同一 disabled identity", async () => {
    vi.resetModules();
    const root = await mkdtemp(join(tmpdir(), "zcode-bootstrap-identity-"));
    try {
      const bootstrap = await import("../src/telemetry-bootstrap.js");
      const { createNodeLoggerFactory } = await import("@zcode/adapters/logging");
      const env = {
        ZCODE_LOG_DIR: root,
        ZCODE_MODEL_TELEMETRY_ENABLED: "0",
        ZCODE_BUILD_COMMIT_ID: "a".repeat(40),
      };
      const logger = createNodeLoggerFactory({ env })
        .createLogger("terminal")
        .child({ module: "runtime.tool" });
      await bootstrap.prepareZCodeTelemetryEnv(env, {
        cliVersion: "0.0.0",
        buildCommitId: "b".repeat(40),
      });
      const identity = await bootstrap.prepareZCodeRuntimeIdentity(env);
      logger.info("Tool terminal summary", { event: "tool.completed" });
      const [file] = await readdir(root);
      const entries = (await readFile(join(root, file!), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(entries.map((entry) => entry.event)).toEqual([
        "cli.runtime.identity",
        "tool.completed",
      ]);
      for (const entry of entries) expect(entry.context).toMatchObject(identity);
      expect(identity).toMatchObject({
        runtimeVersion: null,
        buildCommitId: null,
        bundleSha256: null,
        telemetrySchemaVersion: 6,
      });
      expect(identity.runtimeInstanceId).toMatch(/^[0-9a-f-]{36}$/u);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("从进程捕获区异步准备 identity，但不把 OTLP 凭据写回业务 env", async () => {
    const root = await mkdtemp(join(tmpdir(), "zcode-bootstrap-telemetry-"));
    try {
      const env: NodeJS.ProcessEnv = {
        OTEL_EXPORTER_OTLP_HEADERS: "x-arms-license-key=secret",
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://arms.example/v1/traces",
        ZCODE_HOME: root,
      };
      sanitizeZCodeRuntimeEnvInPlace(env);

      const prepared = await prepareZCodeTelemetryEnv(env);

      expect(prepared.OTEL_EXPORTER_OTLP_HEADERS).toBeUndefined();
      expect(prepared.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT).toBeUndefined();
      expect(prepared.ZCODE_TELEMETRY_DEVICE_MID).toMatch(/^[0-9a-f-]{36}$/u);
      const state = JSON.parse(
        await readFile(join(root, "v2", "telemetry-state.json"), "utf8"),
      ) as Record<string, unknown>;
      expect(state.deviceMid).toBe(prepared.ZCODE_TELEMETRY_DEVICE_MID);
    } finally {
      await rm(root, { force: true, recursive: true });
    }
  });
});
