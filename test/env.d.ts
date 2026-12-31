import type { D1Migration } from "@cloudflare/vitest-plugin";
import type { Env } from "../src/types.ts";

declare global {
  namespace Cloudflare {
    interface Env extends TestEnv {}
    interface GlobalProps {
      mainModule: typeof import("../src/index.ts");
      durableNamespaces: "ChatThreadDO";
    }
  }
}

interface TestEnv extends Env {
  TEST_MIGRATIONS: D1Migration[];
}
