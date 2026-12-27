import { Plugin } from "@opencode/plugin"
import type { Task } from "./plan.ts"

export * from "./plan.ts"
export type Status = Task["status"]

export default Plugin.define({
  id: "planning-orchestrator",
  async setup() { },
})
