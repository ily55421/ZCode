import { afterEach, describe, expect, it, vi } from "vitest";
import {
  InMemoryRuntimeTaskRegistry,
  type RuntimeTaskSnapshot,
} from "../src/runtime-task/registry.js";
import { taskOutputToolEntry } from "../src/tool/handlers/task-output.js";
import type { ToolExecutionContext } from "../src/tool/types.js";

afterEach(() => {
  vi.useRealTimers();
});

describe("TaskOutput defaults", () => {
  it("returns a running task snapshot immediately when block is omitted", async () => {
    const registry = new InMemoryRuntimeTaskRegistry();
    const task: RuntimeTaskSnapshot = {
      taskId: "agent_default_nonblocking",
      agentId: "agent_default_nonblocking",
      agentType: "general-purpose",
      description: "Long-running task",
      status: "running",
      startedAt: new Date("2026-07-25T00:00:00.000Z"),
      type: "local_agent",
      taskType: "local_agent",
      isBackgrounded: true,
    };
    registry.register(task);

    const context: ToolExecutionContext = {
      abortSignal: new AbortController().signal,
      runtimeTaskRegistry: registry,
      sessionId: "sess_task_output_default" as never,
      toolCallId: "tool_task_output_default",
      traceId: "trace_task_output_default" as never,
      workingDirectory: process.cwd(),
      workspaceRoot: process.cwd(),
    };

    await expect(
      taskOutputToolEntry.handler({ task_id: task.taskId }, context),
    ).resolves.toMatchObject({
      retrieval_status: "not_ready",
      task: { task_id: task.taskId, status: "running" },
    });
  });

  it("caps one blocking wait at 30000ms and returns the latest snapshot", async () => {
    vi.useFakeTimers();
    const registry = new InMemoryRuntimeTaskRegistry();
    const task: RuntimeTaskSnapshot = {
      taskId: "agent_block_cap",
      agentId: "agent_block_cap",
      agentType: "general-purpose",
      description: "Long-running task",
      status: "running",
      startedAt: new Date("2026-07-25T00:00:00.000Z"),
      type: "local_agent",
      taskType: "local_agent",
      isBackgrounded: true,
    };
    registry.register(task);

    const context: ToolExecutionContext = {
      abortSignal: new AbortController().signal,
      runtimeTaskRegistry: registry,
      sessionId: "sess_task_output_block_cap" as never,
      toolCallId: "tool_task_output_block_cap",
      traceId: "trace_task_output_block_cap" as never,
      workingDirectory: process.cwd(),
      workspaceRoot: process.cwd(),
    };

    let settled = false;
    const promise = taskOutputToolEntry
      .handler({ task_id: task.taskId, block: true }, context)
      .finally(() => {
        settled = true;
      });

    // 省略 timeout 时使用 30000ms 硬上限；达到上限前必须仍在等待，避免回到旧的长阻塞。
    await vi.advanceTimersByTimeAsync(29_900);
    expect(settled).toBe(false);

    await vi.advanceTimersByTimeAsync(100);
    await expect(promise).resolves.toMatchObject({
      retrieval_status: "timeout",
      task: { task_id: task.taskId, status: "running" },
    });
  });
});
