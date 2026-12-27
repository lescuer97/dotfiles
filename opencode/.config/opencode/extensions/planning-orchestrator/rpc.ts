import { Rpc } from "@opencode/plugin/rpc"
import { z } from "zod"

const session = z.strictObject({ sessionID: z.string() })
const task = z.object({
  agent: z.string(),
  name: z.string(),
  purpose: z.string(),
  status: z.string(),
  session_id: z.string().optional(),
})
const stage = z.object({
  name: z.string(),
  description: z.string(),
  status: z.string(),
  issue: z.string().optional(),
  worktree_path: z.string().optional(),
  session_id: z.string().optional(),
  tasks: z.array(task),
})
const plan = z.object({
  title: z.string(),
  status: z.string(),
  stages: z.array(stage),
})

export const Planning = Rpc.define({
  id: "planning-orchestrator",
  methods: {
    overview: {
      input: session,
      output: z.strictObject({ plan: plan.nullable() }),
    },
  },
  events: { updated: { schema: session } },
})
