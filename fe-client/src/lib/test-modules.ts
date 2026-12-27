/**
 * For tests only: lets `node --test` load a module that the app's bundler would
 * otherwise have to: `@/…` imports resolve to `src/`, and the packages named in
 * `stubs` are replaced by the module source given for them.
 */
import { registerHooks } from "node:module";
import { existsSync } from "node:fs";

const SRC = new URL("../", import.meta.url);

export function stubModules(stubs: Record<string, string>): void {
  registerHooks({
    resolve(specifier, context, next) {
      if (specifier in stubs) return { url: `stub:${specifier}`, shortCircuit: true };
      const base = specifier.startsWith("@/")
        ? new URL(specifier.slice(2), SRC)
        : specifier.startsWith("./") && context.parentURL?.startsWith("file:")
          ? new URL(specifier, context.parentURL)
          : null;
      const file = base && [".ts", ".tsx"].map((ext) => new URL(base.href + ext)).find((url) => existsSync(url));
      return file ? { url: file.href, shortCircuit: true } : next(specifier, context);
    },
    load(url, context, next) {
      if (!url.startsWith("stub:")) return next(url, context);
      return { format: "module", source: stubs[url.slice("stub:".length)]!, shortCircuit: true };
    },
  });
}
