import { describe, expect, it } from "vitest";
import {
  TASK_OUTPUT_PROVIDER_DESCRIPTION,
  TaskOutputInputJsonSchema,
  TaskOutputInputSchema,
} from "../src/tools/task-output.js";

describe("TaskOutput contracts", () => {
  it("exposes the canonical provider description", () => {
    expect(TASK_OUTPUT_PROVIDER_DESCRIPTION).toBe(
      [
        "DEPRECATED: Background tasks return their output file path in the tool result, and you receive a <task-notification> with the same path when the task completes.",
        "- For bash tasks: prefer using the Read tool on that output file path — it contains stdout/stderr.",
        "- For local_agent tasks: use the Agent tool result directly. Do NOT Read the .output file — it is a symlink to the full subagent conversation transcript (JSONL) and will overflow your context window.",
        "- For remote_agent tasks: prefer using the Read tool on the output file path — it contains the streamed remote session output (same as bash).",
        "",
        "- Retrieves output from a running or completed task (background shell, agent, or remote session)",
        "- Takes a task_id parameter identifying the task",
        "- Returns the task output along with status information",
        "- Use `block=false` for an immediate status/output snapshot (default).",
        "- Use `block=true` only when waiting for completion is necessary; each wait is capped at 30 seconds.",
        "- A timeout returns the latest task status and output (or `task:null` if the task was removed). It ends only this wait and never stops the background task.",
        "- Prefer completion notifications; do not repeatedly call blocking `TaskOutput` while a task is running. For Bash, read the output file when the task completes.",
        "- Task IDs can be found using the /tasks command; all registered background task types are supported.",
      ].join("\n"),
    );
  });

  it("exposes the canonical provider input schema", () => {
    expect(TaskOutputInputJsonSchema).toEqual({
      type: "object",
      properties: {
        task_id: {
          type: "string",
          description: "The task ID to get output from",
        },
        block: {
          type: "boolean",
          default: false,
          description: "Whether to wait for completion (max 30 seconds)",
        },
        timeout: {
          type: "number",
          default: 30_000,
          minimum: 0,
          maximum: 30_000,
          description: "Max wait time in ms (up to 30 seconds)",
        },
      },
      required: ["task_id", "block", "timeout"],
      additionalProperties: false,
      $schema: "https://json-schema.org/draft/2020-12/schema",
    });
  });

  it("applies a non-blocking default and accepts only supported semantic boolean strings", () => {
    expect(TaskOutputInputSchema.parse({ task_id: "agent_1" })).toEqual({
      task_id: "agent_1",
      block: false,
      timeout: 30_000,
    });
    expect(
      TaskOutputInputSchema.parse({
        task_id: "agent_1",
        block: "false",
        timeout: 0,
      }),
    ).toEqual({
      task_id: "agent_1",
      block: false,
      timeout: 0,
    });
    expect(TaskOutputInputSchema.parse({ task_id: "agent_1", block: "true" }).block).toBe(true);
    expect(
      TaskOutputInputSchema.safeParse({
        task_id: "agent_1",
        block: "1",
      }).success,
    ).toBe(false);
  });

  it("rejects unknown fields and wait times outside 0..30000ms", () => {
    expect(
      TaskOutputInputSchema.safeParse({
        task_id: "agent_1",
        extra: true,
      }).success,
    ).toBe(false);
    expect(
      TaskOutputInputSchema.safeParse({
        task_id: "agent_1",
        timeout: 30_001,
      }).success,
    ).toBe(false);
  });
});
