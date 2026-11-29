import { isSea } from "node:sea";
import { createNodeLoggerFactory, installProcessLogIdentity } from "@zcode/adapters/logging";
import { getCapturedZCodeAgentTelemetryEnv } from "@zcode/shared";
import {
  prepareModelTelemetryEnv,
  prepareRuntimeBuildIdentity,
  shutdownPreparedModelTelemetry,
  type PrepareModelTelemetryOptions,
  type RuntimeBuildIdentity,
} from "@zcode/telemetry";

declare const __CLI_VERSION__: string | undefined;
declare const __CLI_BUILD_COMMIT_ID__: string | null | undefined;
declare const __CLI_BUNDLE__: boolean | undefined;

let preparingRuntimeIdentity: Promise<RuntimeBuildIdentity> | undefined;

/** 进程启动边界唯一准备者；版本和 commit 只来自实际 CLI bundle 的构建常量。 */
export function prepareZCodeRuntimeIdentity(
  env: NodeJS.ProcessEnv = process.env,
): Promise<RuntimeBuildIdentity> {
  preparingRuntimeIdentity ??= (async () => {
    const identity = await prepareRuntimeBuildIdentity({
      cliVersion: typeof __CLI_VERSION__ === "string" ? __CLI_VERSION__ : undefined,
      cliBuildCommitId:
        typeof __CLI_BUILD_COMMIT_ID__ === "string" ? __CLI_BUILD_COMMIT_ID__ : undefined,
      // CJS bundle 内的 __filename 是实际加载产物；源码和 SEA 没有可证明的外部 CJS，保持 null。
      bundlePath:
        typeof __CLI_BUNDLE__ !== "undefined" &&
        __CLI_BUNDLE__ &&
        !isSea() &&
        typeof __filename === "string"
          ? __filename
          : undefined,
    });
    installProcessLogIdentity(identity);
    createNodeLoggerFactory({ env }).createLogger("zcode").info("CLI runtime identity prepared", {
      event: "cli.runtime.identity",
      module: "bootstrap.telemetry",
    });
    return identity;
  })();
  return preparingRuntimeIdentity;
}

/**
 * 官方 CLI 异步入口在创建同步 App 之前调用；只把准备出的 device MID 放回业务 env，
 * OTLP Header 等私密配置仍保留在进程内捕获区，不进入 Tool/MCP 子进程环境。
 */
export async function prepareZCodeTelemetryEnv(
  env: NodeJS.ProcessEnv = process.env,
  options: PrepareModelTelemetryOptions = {},
): Promise<NodeJS.ProcessEnv> {
  await prepareZCodeRuntimeIdentity(env);
  const prepared = await prepareModelTelemetryEnv(
    {
      ...getCapturedZCodeAgentTelemetryEnv(),
      ...env,
    },
    {
      ...options,
      productVersion: options.productVersion ?? env.ZCODE_APP_VERSION,
    },
  );
  const deviceMid = prepared.ZCODE_TELEMETRY_DEVICE_MID;
  return deviceMid ? { ...env, ZCODE_TELEMETRY_DEVICE_MID: deviceMid } : env;
}

/**
 * 与 prepareZCodeTelemetryEnv 对称地关闭当前进程持有的 Telemetry Owner。
 * 单个 App/Session 只允许 flush；只有最外层可执行入口可以调用本函数。
 */
export async function shutdownZCodeTelemetry(): Promise<void> {
  await shutdownPreparedModelTelemetry();
}
