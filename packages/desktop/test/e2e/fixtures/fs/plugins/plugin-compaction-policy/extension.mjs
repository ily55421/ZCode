// Executed by the real ExtensionRegistry in the isolated compaction Host fixture E2E.
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";

export async function activate(ctx) {
  const activation = await readFile(join(ctx.extension.dataPath, "activation.json"), "utf8").catch(() => null);
  if (activation) {
    await ctx.context.setCompactionPolicy(JSON.parse(activation));
    throw new Error("fixture activation fails after registering policy");
  }
  ctx.commands.register("probe", async () => {
    const request = JSON.parse(await readFile(join(ctx.extension.dataPath, "request.json"), "utf8"));
    let result;
    try {
      result = { value: await ctx.context[request.method](request.input) };
    } catch (error) {
      result = { error: error.code ?? "internal" };
    }
    await writeFile(join(ctx.extension.dataPath, "result.json"), JSON.stringify(result));
  });
}
