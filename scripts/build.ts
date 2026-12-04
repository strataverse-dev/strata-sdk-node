/** ESM, CJS and the types, into `dist/`. */
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { $ } from "bun";

const root = join(import.meta.dir, "..");
const entries = ["index", "stream", "pino"].map((name) => join(root, `src/${name}.ts`));

await rm(join(root, "dist"), { recursive: true, force: true });
for (const [format, folder, naming] of [["esm", "dist/esm", "[name].js"], ["cjs", "dist/cjs", "[name].cjs"]] as const) {
  // the loggers' stream needs Node's; the client itself runs anywhere
  const built = await Bun.build({ entrypoints: entries, outdir: join(root, folder), format, target: "node", naming });
  if (!built.success) throw new AggregateError(built.logs, `build ${format}`);
}
await $`tsc -p ${join(root, "tsconfig.json")} --noEmit false --declaration --emitDeclarationOnly --outDir ${join(root, "dist/types")}`;
