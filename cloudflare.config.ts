import { bindings, defineConfig, exports } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

export default defineConfig({
  worker: {
    name: "traut",
    compatibilityDate: "2026-12-30",
    compatibilityFlags: ["nodejs_compat"],
    entrypoint,
    observability: {
      enabled: true,
      logs: { enabled: true },
      traces: { enabled: true },
    },
    env: {
      DB: bindings.d1({
        name: "traut-db",
      }),
      CHAT_THREAD: bindings.durableObject({
        worker: "traut",
        exportName: "ChatThreadDO",
      }),
    },
    exports: {
      ChatThreadDO: exports.durableObject({ storage: "sqlite" }),
    },
  },
});
