import { Planning } from "./rpc.ts"

export const fourStageOverview = Planning.methods.overview.output.parse({
  plan: {
    title: "Release checklist",
    status: "ACTIVE",
    stages: [
      { name: "Design", description: "Define interfaces", status: "MERGED", tasks: [] },
      { name: "Build", description: "Implement changes", status: "DONE", tasks: [] },
      {
        name: "Review",
        description: "Check permissions",
        issue: "Awaiting approval",
        worktree_path: "/fixture/review",
        status: "ACTIVE",
        session_id: "review-root",
        tasks: [
          {
            name: "Audit",
            agent: "security",
            purpose: "Verify boundaries",
            status: "ACTIVE",
            session_id: "audit-child",
          },
          { name: "Fix", agent: "worker", purpose: "Resolve findings", status: "NOT_STARTED" },
        ],
      },
      { name: "Ship", description: "Publish release", status: "NOT_STARTED", tasks: [] },
    ],
  },
})
