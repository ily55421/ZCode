import { createRoot } from "react-dom/client";
import type { ConversationRow } from "@zcode/shared/zcode-protocol-v4";
import { TooltipProvider } from "@/components/ui/tooltip.js";
import { ZCodeIntlProvider } from "@/i18n/IntlProvider.js";
import { DEFAULT_CODE_PREVIEW_SETTINGS } from "@/lib/codePreviewSettings.js";
import { ConversationTurnGroup } from "@/v4/ConversationTurnGroup.js";
import { buildConversationTurnRenderUnits } from "@/v4/conversationTurnRenderUnits.js";
import "@/styles.css";

const query = new URLSearchParams(location.search);
const theme = query.get("theme") === "light" ? "light" : "dark";
const locale = query.get("locale") === "en-US" ? "en-US" : "zh-CN";
const missingTime = query.has("missingTime");
document.documentElement.className = `${theme} theme-zai-${theme}`;
const base = { turnId: "full-process", createdAt: 1_700_000_000_000, createdAtSeq: 1 };
const rows: ConversationRow[] = [
  {
    ...base,
    rowId: 1,
    kind: "turnHeader",
    origin: "userInput",
    state: "completedSuccess",
    startedAt: base.createdAt,
    ...(missingTime ? {} : { endedAt: base.createdAt + 45000, activeMs: 42000 }),
  },
  { ...base, rowId: 2, kind: "userInput", origin: "realUser", text: "检查主对话的完整过程" },
  {
    ...base,
    rowId: 3,
    kind: "reasoning",
    state: "complete",
    text: `E2E_PROCESS_FIRST\n${"这是已记录的长思考内容。\n".repeat(50)}E2E_PROCESS_FIRST_END`,
    ...(missingTime ? {} : { durationMs: 12500 }),
  },
  {
    ...base,
    rowId: 4,
    kind: "toolCall",
    toolCallId: "process-read",
    toolName: "Read",
    status: "success",
    input: { file_path: "/fixture/input.txt" },
    inputText: '{"file_path":"/fixture/input.txt"}',
    output: { text: "E2E_PROCESS_READ_OUTPUT" },
  },
  {
    ...base,
    rowId: 5,
    kind: "reasoning",
    state: "complete",
    text: "E2E_PROCESS_SECOND\nE2E_PROCESS_SECOND_END",
  },
  {
    ...base,
    rowId: 6,
    kind: "toolCall",
    toolCallId: "process-bash",
    toolName: "Bash",
    status: "success",
    input: { command: "echo E2E_PROCESS_BASH" },
    inputText: '{"command":"echo E2E_PROCESS_BASH"}',
    output: { text: "E2E_PROCESS_BASH_OUTPUT" },
  },
  {
    ...base,
    rowId: 7,
    kind: "toolCall",
    toolCallId: "process-todo",
    toolName: "TodoWrite",
    status: "success",
    input: {
      todos: [{ content: "E2E_PROCESS_TODO", status: "completed", activeForm: "检查过程" }],
    },
    inputText:
      '{"todos":[{"content":"E2E_PROCESS_TODO","status":"completed","activeForm":"检查过程"}]}',
    output: { text: "Todos updated" },
  },
  { ...base, rowId: 8, kind: "assistantText", state: "complete", text: "E2E_PROCESS_FINAL" },
];
const [unit] = buildConversationTurnRenderUnits(rows);
createRoot(document.getElementById("root")!).render(
  <TooltipProvider>
    <ZCodeIntlProvider initialLocale={locale}>
      <main className="min-h-dvh bg-background text-foreground @container/conversation">
        <ConversationTurnGroup
          unit={unit!}
          context={{
            workspacePath: "/fixture",
            theme,
            codePreviewSettings: DEFAULT_CODE_PREVIEW_SETTINGS,
            messageStreamShowReasoning: false,
            messageStreamShowTodos: false,
          }}
        />
      </main>
    </ZCodeIntlProvider>
  </TooltipProvider>,
);
