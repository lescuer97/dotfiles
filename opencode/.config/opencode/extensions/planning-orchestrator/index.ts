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

export const StageSchema = z.strictObject({
  id: z.uuidv4(),
  name: z.string(),
  worktree_path: z.string().trim().min(1),
  status: StatusSchema,
  tasks: z.array(TaskSchema),
  blocked_by: z.array(z.uuidv4()),
})
export type Stage = z.infer<typeof StageSchema>

export const PlanSchema = z.strictObject({
  title: z.string(),
  description: z.string().optional(),
  stages: z.array(StageSchema),
  created_at: z.int(),
  modified_at: z.int(),
})
export type Plan = z.infer<typeof PlanSchema>

export default Plugin.define({
  id: "planning-orchestrator",
  async setup() { },
})
