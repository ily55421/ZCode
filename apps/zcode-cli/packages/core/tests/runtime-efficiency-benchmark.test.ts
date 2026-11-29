import { createHash } from "node:crypto";
import { readFile, mkdir, writeFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { fileURLToPath } from "node:url";
import { createSessionId, SessionEventType } from "@zcode/contracts";
import { describe, expect, it } from "vitest";
import { estimateMessageTokens } from "../src/compact/index.js";
import { createToolRegistry } from "../src/tool/registry.js";
import { createTestAgentRuntime } from "./test-agent-runtime.js";
import { createTestSessionEventStore } from "./test-event-store.js";
import { createTestModelFactory } from "./test-runtime-model.js";
import { createTestModelSelection } from "./test-model-selection.js";

const OUTPUT_ENV = "ZCODE_TOOL_EFFICIENCY_BENCHMARK_OUTPUT";
const LABEL_ENV = "ZCODE_TOOL_EFFICIENCY_BENCHMARK_LABEL";
const FORMAL_SAMPLES_PER_SCENARIO = 8;
const WARMUP_SAMPLES_PER_SCENARIO = 1;
const FIXED_SEED = 20261129;
const MODEL_ID = "test/efficiency-benchmark-fixed-v1";
const CONTEXT_WINDOW = 10_000;
const MAX_OUTPUT_TOKENS = 512;
const CACHE_READ_TOKENS = 64;
const CACHE_WRITE_TOKENS = 16;
const TOOL_CONCURRENCY = 3;
const TOOL_HANDLER_DELAY_MS = 2;
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../../../../../");
const HARNESS_PATH = resolve(
  REPO_ROOT,
  "apps/zcode-cli/packages/core/tests/runtime-efficiency-benchmark.test.ts",
);
const OUTPUT_PATH = process.env[OUTPUT_ENV];
const LABEL = process.env[LABEL_ENV] ?? "unlabeled";
const SCENARIOS = [
  "safe-parallel",
  "ordered",
  "short-context",
  "microcompact-provider-usage",
] as const;
const TASK_CONTRACT = JSON.stringify({
  cacheReadTokens: CACHE_READ_TOKENS,
  cacheWriteTokens: CACHE_WRITE_TOKENS,
  contextWindow: CONTEXT_WINDOW,
  maxOutputTokens: MAX_OUTPUT_TOKENS,
  modelId: MODEL_ID,
  scenarios: SCENARIOS,
  seed: FIXED_SEED,
  toolConcurrency: TOOL_CONCURRENCY,
  toolHandlerDelayMs: TOOL_HANDLER_DELAY_MS,
});
type Scenario = (typeof SCENARIOS)[number];
type RequestKind = "main" | "compact";

const measuredSourceFiles = [
  "apps/zcode-cli/packages/core/src/runtime/helpers/compact.ts",
  "apps/zcode-cli/packages/core/src/runtime/methods/compact.ts",
  "apps/zcode-cli/packages/core/src/runtime/methods/microcompact.ts",
  "apps/zcode-cli/packages/core/src/runtime/methods/turn.ts",
  "apps/zcode-cli/packages/core/src/tool/executor/call-runner.ts",
] as const;

interface RequestMeasurement {
  kind: RequestKind;
  inputBytes: number;
  inputTokensEstimated: number;
  outputBytes: number;
  providerInputTokens: number;
  providerOutputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  toolCallIds: string[];
}

interface ToolResultMeasurement {
  toolCallId: string;
  contentSha256: string;
  originalBytes: number | "not_reported";
  returnedBytes: number | "not_reported";
  truncated: boolean | "not_reported";
  success: boolean;
}

interface TaskMeasurement {
  scenario: Scenario;
  sample: number;
  phase: "warmup" | "formal";
  elapsedMs: number;
  success: boolean;
  finalOutputSha256: string;
  finalOutputBytes: number;
  toolCalls: number;
  toolMaxConcurrency: number;
  toolInvocationOrder: number[];
  toolResults: ToolResultMeasurement[];
  toolResultPairingValid: boolean;
  finalRequestToolCallIds: string[];
  finalRequestRetainsLatestToolResult: boolean;
  requestCounts: { main: number; compact: number };
  requestInputBytes: { main: number; compact: number };
  requestInputTokensEstimated: { main: number; compact: number };
  requestOutputBytes: { main: number; compact: number };
  providerInputTokens: { main: number; compact: number };
  providerOutputTokens: { main: number; compact: number };
  cacheReadTokens: { main: number; compact: number };
  cacheWriteTokens: { main: number; compact: number };
  microcompactBoundaries: number;
  autoCompactBoundaries: number;
  requests: RequestMeasurement[];
}

// Opt-in only: ordinary core test runs never write benchmark artifacts or incur the fixed workload.
describe.skipIf(!OUTPUT_PATH)("runtime efficiency fixed-task benchmark", () => {
  it("executes 32 complete fixed tasks through AgentRuntime and writes raw evidence", async () => {
    const startedAt = new Date().toISOString();
    const monotonicStartedAt = performance.now();
    const sourceHashes = await readMeasuredSourceHashes();
    const warmups: TaskMeasurement[] = [];
    for (const scenario of SCENARIOS) {
      warmups.push(await runTask(scenario, 0, "warmup"));
    }

    const formalSchedule = seededSchedule();
    const formal: TaskMeasurement[] = [];
    for (const item of formalSchedule) {
      formal.push(await runTask(item.scenario, item.sample, "formal"));
    }

    expect(formal).toHaveLength(SCENARIOS.length * FORMAL_SAMPLES_PER_SCENARIO);
    expect(formal.every((sample) => sample.success)).toBe(true);
    expect(formal.every((sample) => sample.toolResultPairingValid)).toBe(true);
    expect(formal.every((sample) => sample.finalRequestRetainsLatestToolResult)).toBe(true);
    for (const scenario of SCENARIOS) {
      const scenarioSamples = formal.filter((sample) => sample.scenario === scenario);
      expect(scenarioSamples).toHaveLength(FORMAL_SAMPLES_PER_SCENARIO);
      expect(new Set(scenarioSamples.map((sample) => sample.finalOutputSha256)).size).toBe(1);
      expect(new Set(scenarioSamples.map((sample) => sample.finalOutputBytes)).size).toBe(1);
    }
    const parallelSamples = formal.filter((sample) => sample.scenario === "safe-parallel");
    expect(parallelSamples.every((sample) => sample.toolCalls === 3)).toBe(true);
    expect(parallelSamples.every((sample) => sample.toolMaxConcurrency > 1)).toBe(true);
    const orderedSamples = formal.filter((sample) => sample.scenario === "ordered");
    expect(orderedSamples.every((sample) => sample.toolInvocationOrder.join(",") === "1,2,3")).toBe(
      true,
    );
    const criticalSamples = formal.filter(
      (sample) => sample.scenario === "microcompact-provider-usage",
    );
    expect(criticalSamples.every((sample) => sample.microcompactBoundaries > 0)).toBe(true);

    const byScenario = Object.fromEntries(
      SCENARIOS.map((scenario) => {
        const samples = formal.filter((sample) => sample.scenario === scenario);
        return [scenario, summarizeScenario(samples)];
      }),
    );
    const endedAt = new Date().toISOString();
    const report = {
      schemaVersion: 1,
      label: LABEL,
      startedAt,
      endedAt,
      totalMonotonicElapsedMs: performance.now() - monotonicStartedAt,
      provenance: {
        runtime: "real AgentRuntime; in-process scripted ModelFactory, no network",
        modelId: MODEL_ID,
        contextWindow: CONTEXT_WINDOW,
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        cacheReadTokens: CACHE_READ_TOKENS,
        cacheWriteTokens: CACHE_WRITE_TOKENS,
        toolConcurrency: TOOL_CONCURRENCY,
        warmupSamplesPerScenario: WARMUP_SAMPLES_PER_SCENARIO,
        formalSamplesPerScenario: FORMAL_SAMPLES_PER_SCENARIO,
        formalTaskCount: formal.length,
        seed: FIXED_SEED,
        taskSchedule:
          "seeded scenario/sample shuffle; identical task definition per repeated sample",
        providerTiming:
          "scripted in-process response; no real network or provider latency measured",
        toolHandler: {
          delayMs: TOOL_HANDLER_DELAY_MS,
          purpose: "intentional fixed delay for concurrency scheduling only; not real I/O",
        },
        harnessSha256: hashBytes(await readFile(HARNESS_PATH)),
        taskContractSha256: hashText(TASK_CONTRACT),
        taskContract: JSON.parse(TASK_CONTRACT),
        sourceBundleSha256: hashText(
          measuredSourceFiles.map((path) => `${path}\0${sourceHashes[path].sha256}`).join("\n"),
        ),
        measuredSources: sourceHashes,
      },
      percentiles: Object.fromEntries(
        SCENARIOS.map((scenario) => {
          const elapsed = formal
            .filter((sample) => sample.scenario === scenario)
            .map((sample) => sample.elapsedMs);
          return [
            scenario,
            { p50Ms: nearestRank(elapsed, 0.5), p95Ms: nearestRank(elapsed, 0.95) },
          ];
        }),
      ),
      successRate: formal.filter((sample) => sample.success).length / formal.length,
      byScenario,
      warmups,
      formal,
    };

    const outputPath = resolve(REPO_ROOT, OUTPUT_PATH!);
    await mkdir(dirname(outputPath), { recursive: true });
    await writeFile(outputPath, `${JSON.stringify(report, null, 2)}\n`, { flag: "wx" });
    expect(report.successRate).toBe(1);
  }, 120_000);
});

async function runTask(
  scenario: Scenario,
  sample: number,
  phase: "warmup" | "formal",
): Promise<TaskMeasurement> {
  const started = performance.now();
  const sessionId = createSessionId(`fixed-bench-${scenario}-${phase}-${sample}`);
  const eventStore = createTestSessionEventStore();
  const toolRegistry = createToolRegistry();
  const requestMeasurements: RequestMeasurement[] = [];
  const toolInvocationOrder: number[] = [];
  let activeTools = 0;
  let toolMaxConcurrency = 0;
  let toolCalls = 0;
  let normalRequestCount = 0;
  const modelSelection = createTestModelSelection(MODEL_ID);

  if (
    scenario === "safe-parallel" ||
    scenario === "ordered" ||
    scenario === "microcompact-provider-usage"
  ) {
    const concurrentSafe = scenario !== "ordered";
    toolRegistry.register({
      inputSchema: {},
      metadata: {
        concurrentSafe,
        destructive: false,
        name: "BenchRead",
        needsApproval: false,
        readOnly: true,
        riskLevel: "low",
        sideEffectScope: "none",
      },
      handler: async (input) => {
        const slot = Number((input as { slot?: number }).slot ?? 0);
        toolCalls += 1;
        activeTools += 1;
        toolMaxConcurrency = Math.max(toolMaxConcurrency, activeTools);
        toolInvocationOrder.push(slot);
        await new Promise((resolveTimer) => setTimeout(resolveTimer, TOOL_HANDLER_DELAY_MS));
        activeTools -= 1;
        if (scenario === "microcompact-provider-usage") {
          const kind = (input as { kind?: string }).kind;
          if (kind === "older-large") return "older-large-result ".repeat(680);
          if (kind === "middle-large") return "middle-large-result ".repeat(760);
          return `fixed-small-result-${slot}`;
        }
        return `fixed-tool-result-${slot}`;
      },
    });
  }

  const runtime = createTestAgentRuntime(
    sessionId,
    {
      compact:
        scenario === "microcompact-provider-usage"
          ? {
              bufferTokens: 1_000,
              contextWindow: CONTEXT_WINDOW,
              microcompact: {
                compactableToolNames: ["BenchRead"],
                enabled: true,
                keepRecentToolResults: 1,
                minTokenSavings: 1,
                thresholdTokens: 3_000,
              },
              summaryReserveTokens: 0,
            }
          : { bufferTokens: 1_000, contextWindow: CONTEXT_WINDOW, summaryReserveTokens: 0 },
      maxOutputTokens: MAX_OUTPUT_TOKENS,
      mode: "yolo",
      modelSelection,
      systemPrompt: "Fixed local benchmark agent. Return only the scripted completion.",
      toolConcurrency: { maxConcurrency: TOOL_CONCURRENCY, scheduling: "batch" },
    },
    {
      eventStore,
      modelFactory: createTestModelFactory({
        maxOutputTokens: MAX_OUTPUT_TOKENS,
        properties: { contextWindow: CONTEXT_WINDOW },
        reasoningLevels: null,
        async generateText(request) {
          const lastMessage = request.messages.at(-1);
          const lastText = contentToText(lastMessage?.content);
          const kind: RequestKind = lastText.includes("create a detailed summary")
            ? "compact"
            : "main";
          let result;
          if (kind === "compact") {
            result = {
              finishReason: "stop" as const,
              text: `FIXED_COMPACT_SUMMARY:${scenario}`,
              usage: usage(320, 24),
            };
          } else {
            normalRequestCount += 1;
            result = responseFor(scenario, normalRequestCount);
          }
          requestMeasurements.push({
            kind,
            inputBytes: Buffer.byteLength(JSON.stringify(request.messages)),
            inputTokensEstimated: estimateMessageTokens(request.messages),
            outputBytes: Buffer.byteLength(
              JSON.stringify({ text: result.text, toolCalls: result.toolCalls ?? [] }),
            ),
            providerInputTokens: result.usage.inputTokens,
            providerOutputTokens: result.usage.outputTokens,
            cacheReadTokens: result.usage.cacheReadTokens ?? 0,
            cacheWriteTokens: result.usage.cacheWriteTokens ?? 0,
            toolCallIds: request.messages
              .filter((message) => message.role === "tool")
              .map((message) => message.toolCallId)
              .filter((toolCallId): toolCallId is string => typeof toolCallId === "string"),
          });
          return result;
        },
      }),
      toolRegistry,
    },
  );

  const result = await runtime.executeTurn(`FIXED_TASK:${scenario}:repeat-identical-work`);
  const elapsedMs = performance.now() - started;
  const finalOutput = result.response;
  const events = await eventStore.getEvents(sessionId);
  const microcompactBoundaries = events.filter(
    (event) => event.type === SessionEventType.MicrocompactBoundary,
  ).length;
  const autoCompactBoundaries = events.filter(
    (event) => event.type === SessionEventType.CompactBoundary,
  ).length;
  const toolResultEvents = events.filter((event) => event.type === SessionEventType.ToolCallResult);
  const toolResults = toolResultEvents.map((event) => {
    const payload = event.payload as {
      result?: {
        content?: unknown;
        originalBytes?: unknown;
        returnedBytes?: unknown;
        truncated?: unknown;
        success?: unknown;
      };
      toolCallId?: unknown;
    };
    const result = payload.result;
    return {
      toolCallId: typeof payload.toolCallId === "string" ? payload.toolCallId : "not_reported",
      contentSha256: hashText(JSON.stringify(result?.content ?? null)),
      originalBytes: finiteNumberOrNotReported(result?.originalBytes),
      returnedBytes: finiteNumberOrNotReported(result?.returnedBytes),
      truncated: typeof result?.truncated === "boolean" ? result.truncated : "not_reported",
      success: result?.success === true,
    } satisfies ToolResultMeasurement;
  });
  const requestedToolCallIds = requestMeasurements.flatMap((request) => request.toolCallIds);
  const toolResultIds = toolResults.map((result) => result.toolCallId);
  const toolResultPairingValid =
    toolResults.every((result) => result.toolCallId !== "not_reported") &&
    new Set(toolResultIds).size === toolResultIds.length &&
    toolResultIds.every((toolCallId) => requestedToolCallIds.includes(toolCallId));
  const finalMainRequest = requestMeasurements.filter((request) => request.kind === "main").at(-1);
  const latestToolResultId = toolResultIds.at(-1);
  const finalRequestRetainsLatestToolResult =
    latestToolResultId === undefined ||
    finalMainRequest?.toolCallIds.includes(latestToolResultId) === true;
  const metric = (kind: RequestKind, key: keyof RequestMeasurement) =>
    requestMeasurements
      .filter((request) => request.kind === kind)
      .reduce((sum, request) => sum + Number(request[key]), 0);
  const expectedOutput = `FIXED_FINAL:${scenario}`;
  expect(finalOutput).toBe(expectedOutput);

  return {
    scenario,
    sample,
    phase,
    elapsedMs,
    success: finalOutput === expectedOutput,
    finalOutputSha256: hashText(finalOutput),
    finalOutputBytes: Buffer.byteLength(finalOutput),
    toolCalls,
    toolMaxConcurrency,
    toolInvocationOrder,
    toolResults,
    toolResultPairingValid,
    finalRequestToolCallIds: finalMainRequest?.toolCallIds ?? [],
    finalRequestRetainsLatestToolResult,
    requestCounts: {
      main: requestMeasurements.filter((request) => request.kind === "main").length,
      compact: requestMeasurements.filter((request) => request.kind === "compact").length,
    },
    requestInputBytes: {
      main: metric("main", "inputBytes"),
      compact: metric("compact", "inputBytes"),
    },
    requestInputTokensEstimated: {
      main: metric("main", "inputTokensEstimated"),
      compact: metric("compact", "inputTokensEstimated"),
    },
    requestOutputBytes: {
      main: metric("main", "outputBytes"),
      compact: metric("compact", "outputBytes"),
    },
    providerInputTokens: {
      main: metric("main", "providerInputTokens"),
      compact: metric("compact", "providerInputTokens"),
    },
    providerOutputTokens: {
      main: metric("main", "providerOutputTokens"),
      compact: metric("compact", "providerOutputTokens"),
    },
    cacheReadTokens: {
      main: metric("main", "cacheReadTokens"),
      compact: metric("compact", "cacheReadTokens"),
    },
    cacheWriteTokens: {
      main: metric("main", "cacheWriteTokens"),
      compact: metric("compact", "cacheWriteTokens"),
    },
    microcompactBoundaries,
    autoCompactBoundaries,
    requests: requestMeasurements,
  };
}

function responseFor(scenario: Scenario, requestNumber: number) {
  const usageForRequest =
    scenario === "microcompact-provider-usage" && requestNumber === 2
      ? usage(9_700, 72)
      : usage(128, 32);
  if (scenario === "short-context") {
    return {
      finishReason: "stop" as const,
      text: `FIXED_FINAL:${scenario}`,
      usage: usageForRequest,
    };
  }
  if (scenario === "safe-parallel" || scenario === "ordered") {
    if (requestNumber === 1) {
      return {
        finishReason: "tool-calls" as const,
        text: "",
        toolCalls: [1, 2, 3].map((slot) => ({
          id: `fixed-${scenario}-${slot}`,
          name: "BenchRead",
          input: { slot },
        })),
        usage: usageForRequest,
      };
    }
    return {
      finishReason: "stop" as const,
      text: `FIXED_FINAL:${scenario}`,
      usage: usageForRequest,
    };
  }
  if (requestNumber === 1) {
    return {
      finishReason: "tool-calls" as const,
      text: "",
      toolCalls: [1, 2].map((slot) => ({
        id: `fixed-micro-old-${slot}`,
        name: "BenchRead",
        input: { kind: slot === 1 ? "older-large" : "small", slot },
      })),
      usage: usageForRequest,
    };
  }
  if (requestNumber === 2) {
    return {
      finishReason: "tool-calls" as const,
      text: "",
      toolCalls: [3, 4].map((slot) => ({
        id: `fixed-micro-new-${slot}`,
        name: "BenchRead",
        input: { kind: slot === 3 ? "middle-large" : "small", slot },
      })),
      usage: usageForRequest,
    };
  }
  return { finishReason: "stop" as const, text: `FIXED_FINAL:${scenario}`, usage: usageForRequest };
}

function usage(inputTokens: number, outputTokens: number) {
  return {
    cacheReadTokens: CACHE_READ_TOKENS,
    cacheWriteTokens: CACHE_WRITE_TOKENS,
    inputTokens,
    outputTokens,
    totalTokens: inputTokens + outputTokens,
  };
}

function contentToText(content: unknown): string {
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => (part && typeof part === "object" && "text" in part ? String(part.text) : ""))
      .join("\n");
  }
  return String(content ?? "");
}

function seededSchedule(): Array<{ scenario: Scenario; sample: number }> {
  const schedule = SCENARIOS.flatMap((scenario) =>
    Array.from({ length: FORMAL_SAMPLES_PER_SCENARIO }, (_, sample) => ({
      scenario,
      sample: sample + 1,
    })),
  );
  let state = FIXED_SEED >>> 0;
  for (let index = schedule.length - 1; index > 0; index -= 1) {
    state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
    const swapIndex = state % (index + 1);
    [schedule[index], schedule[swapIndex]] = [schedule[swapIndex]!, schedule[index]!];
  }
  return schedule;
}

async function readMeasuredSourceHashes() {
  const entries = await Promise.all(
    measuredSourceFiles.map(async (path) => {
      const contents = await readFile(resolve(REPO_ROOT, path));
      return [path, { sha256: hashBytes(contents), bytes: contents.byteLength }] as const;
    }),
  );
  return Object.fromEntries(entries) as Record<
    (typeof measuredSourceFiles)[number],
    { sha256: string; bytes: number }
  >;
}

function summarizeScenario(samples: TaskMeasurement[]) {
  const sumMetric = (select: (sample: TaskMeasurement) => number) =>
    samples.reduce((sum, sample) => sum + select(sample), 0);
  return {
    tasks: samples.length,
    successCount: samples.filter((sample) => sample.success).length,
    requestCounts: {
      main: sumMetric((sample) => sample.requestCounts.main),
      compact: sumMetric((sample) => sample.requestCounts.compact),
    },
    requestInputBytes: {
      main: sumMetric((sample) => sample.requestInputBytes.main),
      compact: sumMetric((sample) => sample.requestInputBytes.compact),
    },
    requestInputTokensEstimated: {
      main: sumMetric((sample) => sample.requestInputTokensEstimated.main),
      compact: sumMetric((sample) => sample.requestInputTokensEstimated.compact),
    },
    requestOutputBytes: {
      main: sumMetric((sample) => sample.requestOutputBytes.main),
      compact: sumMetric((sample) => sample.requestOutputBytes.compact),
    },
    providerInputTokens: {
      main: sumMetric((sample) => sample.providerInputTokens.main),
      compact: sumMetric((sample) => sample.providerInputTokens.compact),
    },
    providerOutputTokens: {
      main: sumMetric((sample) => sample.providerOutputTokens.main),
      compact: sumMetric((sample) => sample.providerOutputTokens.compact),
    },
    toolCalls: sumMetric((sample) => sample.toolCalls),
    microcompactBoundaries: sumMetric((sample) => sample.microcompactBoundaries),
    autoCompactBoundaries: sumMetric((sample) => sample.autoCompactBoundaries),
  };
}

function finiteNumberOrNotReported(value: unknown): number | "not_reported" {
  return typeof value === "number" && Number.isFinite(value) ? value : "not_reported";
}

function nearestRank(values: number[], quantile: number): number {
  const sorted = [...values].sort((left, right) => left - right);
  return sorted[Math.max(0, Math.ceil(quantile * sorted.length) - 1)]!;
}

function hashBytes(value: Uint8Array): string {
  return createHash("sha256").update(value).digest("hex");
}

function hashText(value: string): string {
  return hashBytes(Buffer.from(value, "utf8"));
}
