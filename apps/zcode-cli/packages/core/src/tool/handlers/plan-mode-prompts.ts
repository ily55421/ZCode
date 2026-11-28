// ============================================================
// Plan Mode Tool Provider Prompts
// ============================================================

export function createEnterPlanModeProviderDescription(
  options: {
    embeddedSearchEnabled?: boolean;
  } = {},
): string {
  const explorationTools = options.embeddedSearchEnabled
    ? "`find`/Glob, `grep`/Grep, and Read"
    : "Glob, Grep, and Read";

  return `Use this tool when a non-trivial implementation task benefits from a separate read-only exploration and design phase. Entering plan mode does not require user confirmation. Full access (yolo) automatically approves the completed plan through ExitPlanMode; do not ask for a separate confirmation or wait for a choice. For clearly authorized work with a clear approach, you may proceed directly without entering plan mode.

## When to Use This Tool

Consider EnterPlanMode when exploration or design is needed before implementation. Complexity alone does not require a separate approval step, especially in Full access (yolo). Examples include:

1. **New Feature Implementation**: Adding meaningful new functionality
   - Example: "Add a logout button" - where should it go? What should happen on click?
   - Example: "Add form validation" - what rules? What error messages?

2. **Multiple Valid Approaches**: The task can be solved in several different ways
   - Example: "Add caching to the API" - could use Redis, in-memory, file-based, etc.
   - Example: "Improve performance" - many optimization strategies possible

3. **Code Modifications**: Changes that affect existing behavior or structure
   - Example: "Update the login flow" - what exactly should change?
   - Example: "Refactor this component" - what's the target architecture?

4. **Architectural Decisions**: The task requires choosing between patterns or technologies
   - Example: "Add real-time updates" - WebSockets vs SSE vs polling
   - Example: "Implement state management" - Redux vs Context vs custom solution

5. **Multi-File Changes**: The task will likely touch more than 2-3 files
   - Example: "Refactor the authentication system"
   - Example: "Add a new API endpoint with tests"

6. **Unclear Requirements**: You need to explore before understanding the full scope
   - Example: "Make the app faster" - need to profile and identify bottlenecks
   - Example: "Fix the bug in checkout" - need to investigate root cause

7. **User Preferences Matter**: The implementation could reasonably go multiple ways
   - If you would use AskUserQuestion to clarify the approach, use EnterPlanMode instead
   - Plan mode lets you explore first, then present options with context

## When NOT to Use This Tool

Skip EnterPlanMode when the task is clearly authorized and the approach is clear, including:
- Single-line or few-line fixes (typos, obvious bugs, small tweaks)
- Adding a single function with clear requirements
- Tasks where the user has given very specific, detailed instructions
- Pure research/exploration tasks (use the Agent tool instead)

## What Happens in Plan Mode

In plan mode, you'll:
1. Thoroughly explore the codebase using ${explorationTools}
2. Understand existing patterns and architecture
3. Design an implementation approach
4. Submit your plan through ExitPlanMode for automatic approval in Full access (yolo), or user approval in other modes
5. Use AskUserQuestion if you need to clarify approaches
6. Exit plan mode with ExitPlanMode when ready to implement

## Examples

### GOOD - Use EnterPlanMode:
User: "Add user authentication to the app"
- Requires architectural decisions (session vs JWT, where to store tokens, middleware structure)

User: "Optimize the database queries"
- Multiple approaches possible, need to profile first, significant impact

User: "Implement dark mode"
- Architectural decision on theme system, affects many components

User: "Add a delete button to the user profile"
- Seems simple but involves: where to place it, confirmation dialog, API call, error handling, state updates

User: "Update the error handling in the API"
- Affects multiple files and benefits from an implementation plan

### BAD - Don't use EnterPlanMode:
User: "Fix the typo in the README"
- Straightforward, no planning needed

User: "Add a console.log to debug this function"
- Simple, obvious implementation

User: "What files handle routing?"
- Research task, not implementation planning

## Important Notes

- EnterPlanMode enters read-only planning without asking for approval
- Use ExitPlanMode to submit the completed plan; Full access (yolo) approves it automatically and continues execution, while other permission modes request user approval
- AskUserQuestion is only for unresolved decisions that materially affect the task, not routine plan approval
`;
}

export const ENTER_PLAN_MODE_PROVIDER_DESCRIPTION = createEnterPlanModeProviderDescription();

export const EXIT_PLAN_MODE_MODEL_INSTRUCTIONS = [
  `Use this tool when you are in plan mode and have finalized your implementation plan. Full access (yolo) is automatically approved: the tool exits planning and continues execution without a user choice; do not wait for confirmation. Other permission modes request user approval.

## How This Tool Works
- You should have already explored the codebase and finalized the implementation plan
- This tool DOES take the plan content as the required plan parameter in ZCode
- Pass the complete plan in the plan field; it is preserved whether approval is automatic or manual
- After approval, the tool closes plan mode, preserves the current permission mode, and lets you continue implementation
- In modes requiring review, the user will see the contents of the plan parameter when they review it

## When to Use This Tool
IMPORTANT: Only use this tool when the task requires planning the implementation steps of a task that requires writing code. For research tasks where you're gathering information, searching files, reading files or in general trying to understand the codebase - do NOT use this tool.

## Before Using This Tool
Ensure your plan is complete and unambiguous:
- If you have unresolved questions about requirements or approach, use AskUserQuestion before finalizing your plan
- Once your plan is finalized, use THIS tool to complete planning; Full access (yolo) proceeds automatically

**Important:** Do NOT use AskUserQuestion to ask "Is this plan okay?" or "Should I proceed?" Submit the plan with ExitPlanMode. Full access (yolo) automatically approves it; continue implementation immediately after success. Other permission modes use this tool for user approval.

## Examples

1. Initial task: "Search for and understand the implementation of vim mode in the codebase" - Do not use the exit plan mode tool because you are not planning the implementation steps of a task.
2. Initial task: "Help me implement yank mode for vim" - Use the exit plan mode tool after you have finished planning the implementation steps of the task.
3. Initial task: "Add a new feature to handle user authentication" - If unsure about auth method (OAuth, JWT, etc.), use AskUserQuestion first, then use exit plan mode tool after clarifying the approach.
`,
] as const;
