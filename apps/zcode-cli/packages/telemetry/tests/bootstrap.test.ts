import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AgentTelemetryRuntimeOwner } from "@zcode/contracts/telemetry";
import {
  createModelTelemetry,
  parseOtlpHeaders,
  prepareModelTelemetryEnv,
  resolveOtlpMetricEndpoint,
  resolveOtlpTraceEndpoint,
  shutdownPreparedModelTelemetry,
} from "../src/bootstrap.js";
import { NoopAgentExecutionTelemetry } from "../src/agent-trace-runtime.js";

afterEach(async () => {
  await shutdownPreparedModelTelemetry();
});

describe("Telemetry V4 bootstrap", () => {
  it("进程身份不依赖遥测开关，缺失的构建事实明确为 null 且不能借用 Desktop commit", async () => {
    vi.resetModules();
    const bootstrap = await import("../src/bootstrap.js");
    const env = { ZCODE_MODEL_TELEMETRY_ENABLED: "0", ZCODE_BUILD_COMMIT_ID: "a".repeat(40) };
    await bootstrap.prepareModelTelemetryEnv(env);
    const identity = await bootstrap.prepareRuntimeBuildIdentity();
    expect(identity).toEqual({
      runtimeInstanceId: expect.stringMatching(/^[0-9a-f-]{36}$/u),
      runtimeVersion: null,
      buildCommitId: null,
      bundleSha256: null,
      telemetrySchemaVersion: 6,
    });
    expect(Object.isFrozen(identity)).toBe(true);
    expect(await bootstrap.prepareRuntimeBuildIdentity({ cliVersion: "9.9.9" })).toBe(identity);
  });

  it.each([false, true])(
    "默认遥测环境准备（enabled=%s）不会抢先冻结权威 CLI 构建身份",
    async (enabled) => {
      vi.resetModules();
      const createOwner = vi.fn(() => ({ shutdown: vi.fn(async () => {}) }));
      vi.doMock("../src/otlp-exporter.js", () => ({
        createOwnedAgentTelemetryRuntime: createOwner,
      }));
      const bootstrap = await import("../src/bootstrap.js");
      const root = await mkdtemp(join(tmpdir(), "zcode-identity-order-"));
      const env = {
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://telemetry.example/v1/traces",
        ZCODE_TELEMETRY_DEVICE_MID: "device-test",
        ZCODE_MODEL_TELEMETRY_ENABLED: enabled ? "1" : "0",
      };
      try {
        const bundlePath = join(root, "zcode.cjs");
        const bytes = Buffer.from("actual final CLI bundle bytes");
        await writeFile(bundlePath, bytes);
        await bootstrap.prepareModelTelemetryEnv(env);
        if (enabled) {
          expect(createOwner).toHaveBeenCalledWith(
            expect.objectContaining({ runtimeIdentity: undefined }),
          );
        } else {
          expect(createOwner).not.toHaveBeenCalled();
        }

        const identity = await bootstrap.prepareRuntimeBuildIdentity({
          bundlePath,
          cliBuildCommitId: "d".repeat(40),
          cliVersion: "4.0.2",
        });

        expect(identity).toMatchObject({
          runtimeVersion: "4.0.2",
          buildCommitId: "d".repeat(40),
          bundleSha256: createHash("sha256").update(bytes).digest("hex"),
        });
        expect(identity.runtimeInstanceId).toMatch(/^[0-9a-f-]{36}$/u);
        if (enabled) {
          expect(createOwner).toHaveBeenCalledWith(
            expect.objectContaining({
              resource: expect.objectContaining({ serviceInstanceId: identity.runtimeInstanceId }),
            }),
          );
        }
        await bootstrap.shutdownPreparedModelTelemetry();
        await writeFile(bundlePath, "changed after identity preparation");
        await bootstrap.prepareModelTelemetryEnv({ ...env, ZCODE_MODEL_TELEMETRY_ENABLED: "1" });
        expect(createOwner).toHaveBeenLastCalledWith(
          expect.objectContaining({
            runtimeIdentity: identity,
            resource: expect.objectContaining({ serviceInstanceId: identity.runtimeInstanceId }),
          }),
        );
        expect(await bootstrap.prepareRuntimeBuildIdentity()).toBe(identity);
      } finally {
        await bootstrap.shutdownPreparedModelTelemetry();
        vi.doUnmock("../src/otlp-exporter.js");
        await rm(root, { recursive: true, force: true });
      }
    },
  );

  it("并发准备只读取最终 bundle 一次，身份保留实际字节的 SHA256 和 CLI 构建事实", async () => {
    vi.resetModules();
    const bootstrap = await import("../src/bootstrap.js");
    const root = await mkdtemp(join(tmpdir(), "zcode-bundle-identity-"));
    try {
      const bundlePath = join(root, "zcode.cjs");
      const bytes = Buffer.from("#!/usr/bin/env node\n// final dirty bundle\n");
      await writeFile(bundlePath, bytes);
      const options = { bundlePath, cliVersion: "4.0.2", cliBuildCommitId: "b".repeat(40) };
      const [first, second] = await Promise.all([
        bootstrap.prepareRuntimeBuildIdentity(options),
        bootstrap.prepareRuntimeBuildIdentity(options),
      ]);
      expect(second).toBe(first);
      expect(first).toMatchObject({
        runtimeVersion: "4.0.2",
        buildCommitId: "b".repeat(40),
        bundleSha256: createHash("sha256").update(bytes).digest("hex"),
      });
      await writeFile(bundlePath, "replaced after startup");
      expect(await bootstrap.prepareRuntimeBuildIdentity(options)).toBe(first);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("不可读 bundle 与非法 CLI commit 不阻止启动，也不伪造事实", async () => {
    vi.resetModules();
    const bootstrap = await import("../src/bootstrap.js");
    const identity = await bootstrap.prepareRuntimeBuildIdentity({
      bundlePath: join(tmpdir(), "missing-zcode-identity", "zcode.cjs"),
      cliVersion: " ",
      cliBuildCommitId: "invalid",
    });
    expect(identity).toMatchObject({
      runtimeVersion: null,
      buildCommitId: null,
      bundleSha256: null,
    });
  });

  it("disabled 不初始化 exporter，启用后复用同一 UUID 并隔离 Desktop 和 CLI commit", async () => {
    vi.resetModules();
    const createOwner = vi.fn(() => ({ shutdown: vi.fn(async () => {}) }));
    vi.doMock("../src/otlp-exporter.js", () => ({ createOwnedAgentTelemetryRuntime: createOwner }));
    const bootstrap = await import("../src/bootstrap.js");
    try {
      const identity = await bootstrap.prepareRuntimeBuildIdentity({
        cliVersion: "4.0.2",
        cliBuildCommitId: "b".repeat(40),
      });
      await bootstrap.prepareModelTelemetryEnv(
        { ZCODE_MODEL_TELEMETRY_ENABLED: "0" },
        {
          cliVersion: "4.0.2",
          cliBuildCommitId: "b".repeat(40),
        },
      );
      expect(createOwner).not.toHaveBeenCalled();
      await bootstrap.prepareModelTelemetryEnv({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://telemetry.example/v1/traces",
        ZCODE_TELEMETRY_DEVICE_MID: "device-test",
        ZCODE_BUILD_COMMIT_ID: "a".repeat(40),
      });
      expect(createOwner).toHaveBeenCalledOnce();
      expect(createOwner).toHaveBeenCalledWith(
        expect.objectContaining({
          runtimeIdentity: identity,
          resource: expect.objectContaining({
            serviceInstanceId: identity.runtimeInstanceId,
            buildCommitId: "a".repeat(40),
          }),
        }),
      );
      expect(identity.buildCommitId).toBe("b".repeat(40));
    } finally {
      await bootstrap.shutdownPreparedModelTelemetry();
      vi.doUnmock("../src/otlp-exporter.js");
    }
  });

  it("显式注入的进程 Owner 优先，Session 关闭只 abandon + flush", async () => {
    const execution = new NoopAgentExecutionTelemetry();
    const flush = vi.fn(async () => {});
    const shutdown = vi.fn(async () => {});
    const abandon = vi.spyOn(execution, "abandonSession");
    const owner: AgentTelemetryRuntimeOwner = {
      abandonSession: abandon,
      agentExecution: execution,
      enabled: true,
      flush,
      modelExecution: execution,
      shutdown,
      updateIdentity() {},
    };

    const telemetry = createModelTelemetry({ owner, sessionId: "session-1" });
    expect(telemetry.enabled).toBe(true);
    expect(telemetry.agentExecution).toBe(execution);
    await telemetry.shutdown();
    expect(abandon).toHaveBeenCalledWith("session-1");
    expect(flush).toHaveBeenCalledOnce();
    expect(shutdown).not.toHaveBeenCalled();
  });

  it("disabled 路径不需要 endpoint，也提供安全 Noop Port", async () => {
    const telemetry = createModelTelemetry();
    expect(telemetry.enabled).toBe(false);
    expect(telemetry.agentExecution.captureCausation()).toBeUndefined();
    await telemetry.shutdown();
  });

  it("遵循 OTLP traces/metrics/common endpoint 与 percent-encoded header 规则", () => {
    expect(
      resolveOtlpTraceEndpoint({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://arms.example/v1/traces",
      }),
    ).toBe("https://arms.example/v1/traces");
    expect(
      resolveOtlpTraceEndpoint({
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://arms.example/otlp/",
      }),
    ).toBe("https://arms.example/otlp/v1/traces");
    expect(
      resolveOtlpMetricEndpoint({
        OTEL_EXPORTER_OTLP_METRICS_ENDPOINT: "https://arms.example/v1/metrics",
      }),
    ).toBe("https://arms.example/v1/metrics");
    expect(
      resolveOtlpMetricEndpoint({
        OTEL_EXPORTER_OTLP_ENDPOINT: "https://arms.example/otlp/",
      }),
    ).toBe("https://arms.example/otlp/v1/metrics");
    expect(
      resolveOtlpMetricEndpoint({
        OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "https://arms.example/apm/trace/opentelemetry",
      }),
    ).toBe("https://arms.example/apm/trace/opentelemetry");
    expect(parseOtlpHeaders("x-a=one%2Ctwo,x-b=hello%20world")).toEqual({
      "x-a": "one,two",
      "x-b": "hello world",
    });
  });

  it("Standalone 异步生成并复用随机 installation id", async () => {
    const home = await mkdtemp(join(tmpdir(), "zcode-telemetry-"));
    const env = {
      OTEL_EXPORTER_OTLP_TRACES_ENDPOINT: "http://127.0.0.1:1/v1/traces",
      ZCODE_HOME: home,
    };
    const [first, second] = await Promise.all([
      prepareModelTelemetryEnv(env, {
        cliVersion: "0.16.1",
        productVersion: "3.6.1",
      }),
      prepareModelTelemetryEnv(env, {
        cliVersion: "0.16.1",
        productVersion: "3.6.1",
      }),
    ]);

    expect(first.ZCODE_TELEMETRY_DEVICE_MID).toMatch(/^[0-9a-f-]{36}$/u);
    expect(second.ZCODE_TELEMETRY_DEVICE_MID).toBe(first.ZCODE_TELEMETRY_DEVICE_MID);
    const state = JSON.parse(await readFile(join(home, "v2", "telemetry-state.json"), "utf8")) as {
      deviceMid: string;
    };
    expect(state.deviceMid).toBe(first.ZCODE_TELEMETRY_DEVICE_MID);
  });
});
