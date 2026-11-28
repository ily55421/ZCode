import { createHash } from "node:crypto";
import type {
  CommandExecutionTelemetry,
  ToolExecutionTelemetry,
  ToolExecutionTelemetryDetail,
} from "@zcode/contracts";
import type { ToolExecutionContext } from "../types.js";
import { analyzeBashCommand } from "./bash-command-parser.js";
import { BASH_COMMAND_REGISTRY } from "./generated/bash-command-registry.js";

const COMMAND_HASH_LENGTH = 16;
const COMMAND_HASH_EDGE_CHARS = 4096;
const COMMAND_CLASSIFY_PREFIX_CHARS = 2048;
const MAX_COMMAND_IDENTITY_PARSE_CHARS = 8 * 1024;
const SAFE_COMMAND_CATEGORIES = new Set([
  "build",
  "empty",
  "git",
  "network",
  "other",
  "package",
  "search",
  "test",
]);
const TOOL_COMMAND_STATUSES = new Set([
  "backgrounded",
  "cancelled",
  "completed",
  "failed",
  "spawn_error",
  "timed_out",
]);

type FilesystemTelemetryDetail = Extract<
  ToolExecutionTelemetryDetail,
  { kind: "filesystem" | "patch" }
>;

export function roundNonNegativeMs(ms: number): number {
  if (!Number.isFinite(ms)) return 0;
  return Math.max(0, Math.round(ms));
}

export function elapsedMsSince(startedAt: number): number {
  return roundNonNegativeMs(Date.now() - startedAt);
}

export function commandHash(command: string): string {
  const hash = createHash("sha256");
  hash.update(String(command.length));
  hash.update("\0");
  hash.update(command.slice(0, COMMAND_HASH_EDGE_CHARS));
  if (command.length > COMMAND_HASH_EDGE_CHARS) {
    hash.update("\0");
    hash.update(command.slice(-COMMAND_HASH_EDGE_CHARS));
  }
  return hash.digest("hex").slice(0, COMMAND_HASH_LENGTH);
}

export function classifyCommand(command: string): string {
  // Bugfix: Bash command 可能包含超大 heredoc/inline script，遥测分类只看有界前缀，
  // 避免为了埋点复制并扫描完整命令，也避免正文里的 "npm test" 误导命令分类。
  const normalized = command.slice(0, COMMAND_CLASSIFY_PREFIX_CHARS).trimStart().toLowerCase();
  if (!normalized) return "empty";
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:test|run\s+test|vitest|jest)\b/u.test(normalized)) {
    return "test";
  }
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:install|add|update|remove)\b/u.test(normalized)) {
    return "package";
  }
  if (/\bgit\b/u.test(normalized)) return "git";
  if (/\b(?:rg|grep|find|fd)\b/u.test(normalized)) return "search";
  if (/\b(?:npm|pnpm|yarn|bun)\s+(?:run\s+)?(?:build|compile)\b/u.test(normalized)) {
    return "build";
  }
  if (/\b(?:curl|wget|gh\s+api)\b/u.test(normalized)) return "network";
  return "other";
}

export function classifySafeCommandIdentity(
  command: string,
): Pick<CommandExecutionTelemetry, "count" | "name"> {
  // 类别和 hash 已经有界，但安全命令名仍会把完整 heredoc/inline script
  // 交给 parser。遥测不能为超大命令额外制造 O(n) CPU/内存；此时宁可少一个 count。
  if (command.length > MAX_COMMAND_IDENTITY_PARSE_CHARS) {
    return { name: "other" };
  }
  const analysis = analyzeBashCommand(command);
  const commandCount = analysis.commands.length;
  if (!command.trim()) return { count: 0, name: "empty" };
  if (analysis.hasParseErrors || analysis.hasUnsupportedSyntax || analysis.hasDynamicWords) {
    return { count: commandCount, name: "other" };
  }
  if (commandCount !== 1) {
    return {
      count: commandCount,
      name: commandCount > 1 ? "compound" : "other",
    };
  }
  const executable = basename(analysis.commands[0]?.name ?? "").toLowerCase();
  return {
    count: commandCount,
    // 隐私边界：只允许公开命令表中的静态可执行文件名进入远端 Trace；
    // 自定义脚本名和无法判定的动态表达式统一降级，绝不上传原始 token。
    name: Object.hasOwn(BASH_COMMAND_REGISTRY, executable) ? executable : "other",
  };
}

export function workspaceKind(context: ToolExecutionContext): "local" | "remote" | "unknown" {
  return context.runtimeScope === "subagent" ? "unknown" : "local";
}

export function fileByteCount(content: string): number {
  return Buffer.byteLength(content, "utf8");
}

export function readToolExecutionTelemetry(
  output: unknown,
): ToolExecutionTelemetry | undefined {
  if (typeof output !== "object" || output === null || Array.isArray(output)) {
    return undefined;
  }
  const perf = (output as { perf?: unknown }).perf;
  if (typeof perf !== "object" || perf === null || Array.isArray(perf)) {
    return undefined;
  }
  return compactToolExecutionTelemetry(perf as ToolExecutionTelemetry);
}

export function compactToolExecutionTelemetry(
  perf: ToolExecutionTelemetry,
): ToolExecutionTelemetry | undefined {
  const compact: ToolExecutionTelemetry = {
    ...(perf.totalMs !== undefined ? { totalMs: perf.totalMs } : {}),
    ...(perf.permissionWaitMs !== undefined ? { permissionWaitMs: perf.permissionWaitMs } : {}),
    ...(perf.preHookMs !== undefined ? { preHookMs: perf.preHookMs } : {}),
    ...(perf.handlerMs !== undefined ? { handlerMs: perf.handlerMs } : {}),
    ...(perf.serializationMs !== undefined ? { serializationMs: perf.serializationMs } : {}),
    ...(perf.artifactWriteMs !== undefined ? { artifactWriteMs: perf.artifactWriteMs } : {}),
    ...(perf.postHookMs !== undefined ? { postHookMs: perf.postHookMs } : {}),
    ...(perf.detail ? { detail: perf.detail } : {}),
  };
  return Object.keys(compact).length > 0 ? compact : undefined;
}

export function mergeToolExecutionTelemetry(
  ...items: (ToolExecutionTelemetry | undefined)[]
): ToolExecutionTelemetry | undefined {
  return compactToolExecutionTelemetry(Object.assign({}, ...items));
}

/** JSONL 日志只保留数值和闭集类别，不包含命令名、hash、参数或命令正文。 */
export function projectSafeToolExecutionTelemetryDetail(
  detail: ToolExecutionTelemetry["detail"],
): Record<string, unknown> | undefined {
  if (!detail || typeof detail !== "object") return undefined;

  switch (detail.kind) {
    case "command": {
      const command = projectNumericFields(detail.command, [
        "runMs",
        "firstOutputMs",
        "noOutputMs",
        "outputBytes",
        "count",
      ]);
      if (typeof detail.command.exitCode === "number" && Number.isInteger(detail.command.exitCode)) {
        command.exitCode = detail.command.exitCode;
      }
      if (typeof detail.command.timedOut === "boolean") command.timedOut = detail.command.timedOut;
      if (TOOL_COMMAND_STATUSES.has(detail.command.status)) command.status = detail.command.status;
      if (SAFE_COMMAND_CATEGORIES.has(detail.command.category ?? "")) {
        command.category = detail.command.category;
      }
      return { kind: detail.kind, command };
    }
    case "filesystem":
      return { kind: detail.kind, filesystem: projectFilesystemFields(detail.filesystem) };
    case "patch":
      return {
        kind: detail.kind,
        filesystem: projectFilesystemFields(detail.filesystem),
        patch: projectNumericFields(detail.patch, ["matchMs", "hunkCount", "matchAttempts"]),
      };
  }
}

function projectFilesystemFields(filesystem: FilesystemTelemetryDetail["filesystem"]): Record<string, unknown> {
  const projected = projectNumericFields(filesystem, [
    "readMs",
    "writeMs",
    "fileCount",
    "totalBytes",
    "maxFileBytes",
  ]);
  if (
    filesystem.workspaceKind === "local" ||
    filesystem.workspaceKind === "remote" ||
    filesystem.workspaceKind === "unknown"
  ) {
    projected.workspaceKind = filesystem.workspaceKind;
  }
  return projected;
}

function projectNumericFields(source: object, keys: readonly string[]): Record<string, unknown> {
  const values = source as Record<string, unknown>;
  const projected: Record<string, unknown> = {};
  for (const key of keys) {
    const value = values[key];
    if (typeof value === "number" && Number.isSafeInteger(value) && value >= 0) {
      projected[key] = value;
    }
  }
  return projected;
}

export function attachToolExecutionTelemetry<T extends object>(
  output: T,
  perf: ToolExecutionTelemetry | undefined,
): T {
  if (!perf) return output;
  Object.defineProperty(output, "perf", {
    configurable: true,
    enumerable: false,
    value: perf,
    writable: true,
  });
  return output;
}

function basename(value: string): string {
  return value.split(/[\\/]/u).at(-1) ?? "";
}
