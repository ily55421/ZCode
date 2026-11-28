import { readFile, rm } from "node:fs/promises";
import { join } from "node:path";

import { DEFAULT_WORKSPACE, clearAppData } from "#e2e/helpers/desktop-app";
import {
  getLatestUpstreamToolResultByToolCallId,
  getUpstreamRequestEvidence,
  waitForUpstreamRequest,
} from "#e2e/helpers/conversation-session-network";
import {
  getV4ConfigProjection,
  getV4Messages,
  prepareV4ConversationE2E,
  sendV4Prompt,
  switchV4Mode,
  waitForV4AssistantMessageContaining,
  waitForV4Pane,
} from "#e2e/helpers/v4-conversation";

const PROMPT_MARKER = "E2E_PLAN_YOLO_AUTO_APPROVAL";
const ENTER_MARKER = "E2E_PLAN_YOLO_AUTO_APPROVAL_ENTER_PLAN";
const EXIT_MARKER = "E2E_PLAN_YOLO_AUTO_APPROVAL_EXIT_PLAN";
const CONTINUATION_MARKER = "E2E_PLAN_YOLO_AUTO_APPROVAL_CONTINUED";
const ENTER_TOOL_CALL_ID = "toolu_e2e_plan_yolo_auto_approval_enter";
const EXIT_TOOL_CALL_ID = "toolu_e2e_plan_yolo_auto_approval_exit";
const PLAN_TEXT = [
  "# E2E_PLAN_YOLO_AUTO_APPROVAL_PLAN_BODY",
  "",
  "保留原文：两处空格  与 Unicode；不重写计划。",
  "",
  "```ts",
  'const approved = "原样保存";',
  "```",
  "",
].join("\n");
const NON_MAIN_REQUESTS = ["Generate a concise title", "CRITICAL: Respond with TEXT ONLY"];

interface ApprovalObservation {
  observer: MutationObserver;
  seen: string[];
}

type ObservationWindow = Window & { __e2eYoloPlanApproval?: ApprovalObservation };

let createdPlanFilePath: string | null = null;

describe("conversation session yolo plan auto approval (pending review)", () => {
  after(async () => {
    await browser.execute(() => {
      const host = window as ObservationWindow;
      host.__e2eYoloPlanApproval?.observer.disconnect();
      delete host.__e2eYoloPlanApproval;
    });
    if (createdPlanFilePath) await rm(createdPlanFilePath, { force: true });
    await browser.electron.restoreAllMocks();
    await clearAppData();
  });

  it("automatically approves and continues the same yolo turn without user interaction", async function () {
    this.timeout(120_000);
    await prepareV4ConversationE2E();
    await switchV4Mode("yolo");
    expect(await getV4ConfigProjection()).toMatchObject({ mode: "yolo", planEnabled: false });
    await observeApprovalUi();

    await sendV4Prompt(
      [
        `${PROMPT_MARKER}: enter Plan and submit the plan without asking another question.`,
        `${ENTER_MARKER}: call EnterPlanMode first.`,
        `${EXIT_MARKER}: then call ExitPlanMode with the complete original Markdown plan.`,
        `Continue the same turn with ${CONTINUATION_MARKER} after successful approval.`,
      ].join(" "),
    );
    const pane = await waitForV4Pane(
      (snapshot) => snapshot.sessionId !== null && snapshot.sessionId !== "draft",
      "yolo plan did not bind a session",
      30_000,
    );
    const sessionId = pane.sessionId;
    if (!sessionId || sessionId === "draft") throw new Error("yolo plan sessionId is empty");
    createdPlanFilePath = join(DEFAULT_WORKSPACE, ".zcode", "plans", `plan-${sessionId}.md`);

    // 原因：fast replay 可能越过瞬时 Plan 标记；真实 Enter 工具结果及 active reminder 才能证明已进入 Plan。
    await waitForUpstreamRequest(
      {
        includes: [EXIT_MARKER, ENTER_TOOL_CALL_ID, "Plan mode is active"],
        excludes: NON_MAIN_REQUESTS,
      },
      "yolo plan did not execute EnterPlanMode before ExitPlanMode",
      60_000,
    );
    expect((await getLatestUpstreamToolResultByToolCallId(ENTER_TOOL_CALL_ID))?.isError).toBe(
      false,
    );

    // 不点击批准、不回答问询、不补发 prompt；只有自动退出成功才能发出这条 continuation。
    await waitForUpstreamRequest(
      {
        includes: [EXIT_TOOL_CALL_ID, "E2E_PLAN_YOLO_AUTO_APPROVAL_PLAN_BODY", "Plan approved"],
        excludes: [...NON_MAIN_REQUESTS, "The plan was not approved by the user."],
      },
      "yolo ExitPlanMode did not automatically continue the same turn",
      60_000,
    );
    const result = await getLatestUpstreamToolResultByToolCallId(EXIT_TOOL_CALL_ID);
    expect(result?.isError).toBe(false);
    expect(result?.content).toContain("Plan approved");
    expect(result?.content).not.toContain("User has approved your plan");

    await waitForV4AssistantMessageContaining(CONTINUATION_MARKER, 60_000);
    await waitForV4Pane(
      (snapshot) => snapshot.sessionId === sessionId && !snapshot.canStop,
      "yolo plan continuation did not finish in the original session",
      60_000,
    );
    expect(await getV4ConfigProjection()).toMatchObject({ mode: "yolo", planEnabled: false });
    expect(await readFile(createdPlanFilePath, "utf8")).toBe(PLAN_TEXT);
    expect((await getV4Messages("user")).map((message) => message.text)).toHaveLength(1);
    expect(await finishApprovalObservation()).toEqual([]);

    const evidence = await getUpstreamRequestEvidence({ includes: [PROMPT_MARKER] });
    expect(evidence.length).toBeGreaterThanOrEqual(3);
    expect(evidence.every((record) => record.fixtureId !== null && record.statusCode === 200)).toBe(
      true,
    );
  });
});

async function observeApprovalUi() {
  await browser.execute(() => {
    const host = window as ObservationWindow;
    // 原因：只在终态查询 DOM 会漏掉一闪而过的审批；从发送前记录整个真实 DOM 生命周期。
    const selector = [
      '[data-elicitation-dialog-body="true"]',
      '[data-elicitation-dialog-footer="true"]',
      '[role="listbox"][aria-label="Permission required"]',
      '[role="listbox"][aria-label="需要权限"]',
    ].join(",");
    const seen: string[] = [];
    const record = (node: Node) => {
      if (!(node instanceof Element)) return;
      if (node.matches(selector) || node.querySelector(selector)) {
        seen.push(node.getAttribute("data-testid") ?? node.tagName);
      }
    };
    const observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        record(mutation.target);
        for (const node of mutation.addedNodes) record(node);
        for (const node of mutation.removedNodes) record(node);
      }
    });
    observer.observe(document.body, { childList: true, subtree: true, attributes: true });
    record(document.body);
    host.__e2eYoloPlanApproval = { observer, seen };
  });
}

async function finishApprovalObservation() {
  return browser.execute(() => {
    const observation = (window as ObservationWindow).__e2eYoloPlanApproval;
    if (!observation) throw new Error("yolo approval observer is missing");
    observation.observer.disconnect();
    return observation.seen;
  });
}
