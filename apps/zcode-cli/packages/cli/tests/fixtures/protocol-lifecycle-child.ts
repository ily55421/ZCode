import { createProtocolProcessLifecycle } from "../../src/protocol-lifecycle.js";
import { installProtocolStderrBoundary } from "../../src/protocol-stderr.js";
import { installStderrConsoleBoundary } from "../../src/protocol-console.js";
import { installCliProcessErrorBoundary } from "../../src/process-errors.js";
import { createNodeLoggerFactory } from "@zcode/adapters/logging";
import { PassThrough, Writable } from "node:stream";
import { ZCodeProtocolNdjsonConnection } from "../../../bootstrap/src/zcode-protocol/transport.js";
import { flushLocalLogsBeforeExit, registerCliShutdownHandlers } from "../../src/shutdown.js";

const mode = process.argv[2];
if (mode === "headless-logging-hung" || mode === "signal-logging-hung") {
  const flushLogs = () => new Promise<void>(() => {});
  if (mode === "signal-logging-hung") {
    registerCliShutdownHandlers({ cleanup: () => {}, flushLogs });
  }
  process.stdin.resume();
  process.stdin.once("end", () => {
    if (mode === "signal-logging-hung") process.emit("SIGTERM");
    else void flushLocalLogsBeforeExit({ exitCode: 0, flushLogs });
  });
  process.stdout.write(JSON.stringify({ id: "ready", result: {} }) + "\n");
  setInterval(() => {}, 1_000);
  await new Promise<void>(() => {});
}
if (mode === "logging") {
  const logger = createNodeLoggerFactory({ logDir: process.argv[3] }).createLogger("shutdown");
  logger.info("ordinary", { event: "tool.started" });
  logger.info("ttft", { event: "ttft.model.first_content" });
  logger.child({ sessionId: "child" }).info("terminal", { event: "tool.completed" });
}
installProtocolStderrBoundary(process.stderr);
installStderrConsoleBoundary(process.stderr);
let output: NodeJS.WritableStream = process.stdout;
if (mode === "logging-late-callback") {
  output = new Writable({
    write(chunk, _encoding, callback) {
      if (chunk.length) setTimeout(callback, 300);
      else callback();
    },
  });
  const input = new PassThrough();
  const connection = new ZCodeProtocolNdjsonConnection({
    input,
    output,
    logger: createNodeLoggerFactory({ logDir: process.argv[3] }).createLogger("protocol"),
    handleMessage: async () => undefined,
  });
  connection.start();
  connection.send({ id: "late", result: {} });
  input.end();
  await connection.waitForClose();
}
const lifecycle = createProtocolProcessLifecycle({
  timeoutMs: 500,
  output,
  ...(mode === "protocol-logging-hung" ? { flushLogs: () => new Promise<void>(() => {}) } : {}),
});
installCliProcessErrorBoundary({
  onFatal: (reason) => {
    lifecycle.requestShutdown(new Error("Fatal", { cause: reason }));
  },
});
const frame = (value: string) =>
  process.stdout.write(JSON.stringify({ id: value, result: {} }) + "\n");
// 故意模拟启动/handler 永不返回；deadline 必须从输入失效开始，而不是从 run 返回开始。
if (mode !== "startup-hung" && mode !== "handler-hung") {
  lifecycle.signal.addEventListener("abort", () => {
    if (mode === "logging") {
      createNodeLoggerFactory({ logDir: process.argv[3] })
        .createLogger("shutdown")
        .info("last terminal", { event: "zcode_protocol.shutdown.completed" });
    }
    void lifecycle.complete(0);
  });
}
if (mode !== "startup-hung") {
  lifecycle.input.on("data", (chunk) => {
    const command = chunk.toString().trim();
    if (command === "throw")
      setImmediate(() => {
        throw new Error("uncaught child error");
      });
    else if (command === "reject") void Promise.reject(new Error("unhandled child rejection"));
    else if (command === "log") {
      console.error("diagnostic after reader closes");
      setTimeout(() => {
        for (let i = 0; i < 100; i++) process.stderr.write("late diagnostic\n");
        frame("healthy");
      }, 30);
    } else if (command === "output") frame("output");
    else if (command === "ping") frame("pong");
  });
}
frame("ready");
setInterval(() => {}, 1_000);
