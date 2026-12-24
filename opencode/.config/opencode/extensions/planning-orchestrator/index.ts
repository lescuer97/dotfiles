import { Plugin } from "@opencode/plugin"
import { z } from "zod"

export const StatusSchema = z.enum(["DONE", "ACTIVE", "NOT_STARTED"])
export type Status = z.infer<typeof StatusSchema>

export const TaskSchema = z.strictObject({
  id: z.uuidv4(),
  name: z.string(),
  purpose: z.string(),
  status: StatusSchema,
  blocked_by: z.array(z.uuidv4()),
})
export type Task = z.infer<typeof TaskSchema>

export default Plugin.define({
  id: "planning-orchestrator",
  async setup() { },
})
