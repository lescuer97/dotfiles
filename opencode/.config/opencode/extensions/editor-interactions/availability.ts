import { isAbsolute } from "node:path"
import { editorLogger as logger } from "../shared/log.ts"
import type { stageReview } from "./routing"

export type Visibility = { directory: string; chat?: string; stage: boolean; clean: boolean }

export function activate(options: {
  visibility: [() => Visibility | undefined, (value: Visibility | undefined) => void]
  currentSessionID: () => string | undefined
  stageReview: (chat: string, directory: string) => ReturnType<typeof stageReview>
  tmux?: string
  pane?: string
  location: () => { directory: string; workspaceID?: unknown } | null | undefined
  info: () => Promise<{ hostname?: string; pid: number }>
  hostname: () => string
  probe: (pid: number) => void
  run: (file: string, args: string[], cwd?: string) => Promise<string>
  opening: () => boolean
  review: (diff: boolean) => Promise<void>
}) {
  const { tmux, pane, run } = options
  logger.debug("activation", { state: tmux ? "active" : "outside-tmux" })
  if (!tmux) return
  const sessionIndex = /,\d+,(\d+)$/.exec(tmux)?.[1]
  const origin = pane && /^%\d+$/.test(pane) ? pane : undefined
  const target = origin ?? (sessionIndex ? `$${sessionIndex}:` : undefined)
  const [visibility, setVisibility] = options.visibility
  let localServer: boolean | undefined
  let refreshing = false
  let disposed = false
  const last = new Map<string, string>()

  function report(event: string, state: string) {
    if (!logger.enabled || last.get(event) === state) return
    last.set(event, state)
    logger.debug(event, { state })
  }

  function currentDirectory() {
    const location = options.location()
    if (location && !location.workspaceID && isAbsolute(location.directory)) return location.directory
  }

  function current() {
    const value = visibility()
    if (!disposed && value && currentDirectory() === value.directory && options.currentSessionID() === value.chat) return value
  }

  function invalidate() {
    if (visibility() && !current()) {
      setVisibility(undefined)
      report("availability", "hidden")
    }
  }

  function commands() {
    const captured = current()
    if (!captured) return []
    const command = (name: string, title: string) => ({
      id: `editor-interactions.${name}`,
      title,
      palette: true as const,
      slash: { name },
      run: async () => {
        if (current() === captured) await options.review(name === "nvimdiff")
      },
    })
    const diff = command("nvimdiff", "Diffview")
    return captured.clean ? [diff] : [command("neovim", "Neovim"), diff]
  }

  async function check(directory: string, polling = false) {
    const chat = options.currentSessionID()
    const previous = current()
    let hide = !polling && !!chat
    let stage = "server"
    try {
      if (localServer === undefined) {
        // A remote server may report a directory that also exists on this machine.
        const info = await options.info()
        localServer = info.hostname === options.hostname() && Number.isSafeInteger(info.pid) && info.pid > 0
        if (localServer) {
          try {
            options.probe(info.pid)
          } catch {
            localServer = false
          }
        }
      }
      if (!localServer || disposed) return report("check", disposed ? "disposed" : "not-local")

      stage = "tmux"
      const session = (await run("tmux", [
        "display-message", "-p", ...(target ? ["-t", target] : []), "#{session_id}",
      ])).trim()
      if (!/^\$\d+$/.test(session)) return report("check", "invalid-session")

      if (polling && previous?.stage) return { session, stage: true }
      if (chat && (!polling || !previous)) {
        stage = "stage"
        const review = await options.stageReview(chat, directory)
        if (review === null || (!review && previous?.stage)) return
        hide = false
        if (review) return { session, stage: true, review }
      }
      stage = "git"
      const status = await run("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal"], directory)
      report("check", status ? "dirty" : "clean")
      return { session, clean: !status }
    } catch (error) {
      report("check", `${stage}-failed`)
      throw error
    } finally {
      if (hide && previous === visibility()) setVisibility(undefined)
    }
  }

  async function refresh() {
    if (refreshing || options.opening() || disposed) return
    refreshing = true
    const directory = currentDirectory()
    const chat = options.currentSessionID()
    invalidate()
    const previous = visibility()
    const result = directory && await check(directory, true).catch(() => undefined)
    refreshing = false
    if (disposed || previous !== visibility() || directory !== currentDirectory() || chat !== options.currentSessionID()) return report("refresh", "stale")
    report("refresh", directory ? "applied" : "no-local-directory")
    if (!result || !directory) setVisibility(undefined)
    else if (previous?.stage !== !!result.stage || previous.clean !== !!result.clean)
      setVisibility({ directory, chat, stage: !!result.stage, clean: !!result.clean })
    report("availability", visibility() ? "visible" : "hidden")
  }

  void refresh()
  const timer = setInterval(() => void refresh(), 2000)
  function dispose() {
    disposed = true
    clearInterval(timer)
    report("refresh", "stopped")
  }

  return { origin, currentDirectory, check, refresh, commands, invalidate, available: () => current()?.clean === false, dispose }
}
