import { isAbsolute } from "node:path"
import { createLogger } from "../shared/log.ts"

const logger = createLogger("editor-interactions")

export function activate(options: {
  directorySignal: [() => string | undefined, (directory: string | undefined) => void]
  tmux?: string
  pane?: string
  location: () => { directory: string; workspaceID?: unknown } | null | undefined
  info: () => Promise<{ hostname?: string; pid: number }>
  hostname: () => string
  probe: (pid: number) => void
  run: (file: string, args: string[], cwd?: string) => Promise<string>
  opening: () => boolean
  review: () => Promise<void>
}) {
  const { tmux, pane, run } = options
  logger.debug("activation", { state: tmux ? "active" : "outside-tmux" })
  if (!tmux) return
  const sessionIndex = /,\d+,(\d+)$/.exec(tmux)?.[1]
  const origin = pane && /^%\d+$/.test(pane) ? pane : undefined
  const target = origin ?? (sessionIndex ? `$${sessionIndex}:` : undefined)
  const [changedDirectory, setChangedDirectory] = options.directorySignal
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

  function available() {
    const directory = currentDirectory()
    const visible = !disposed && directory !== undefined && directory === changedDirectory()
    report("availability", visible ? "visible" : "hidden")
    return visible
  }

  function commands() {
    return available() ? [{
      id: "editor-interactions.neovim",
      title: "Neovim",
      palette: true as const,
      slash: { name: "neovim" },
      run: options.review,
    }] : []
  }

  async function check(directory: string) {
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

      stage = "git"
      const status = await run("git", ["--no-optional-locks", "status", "--porcelain=v1", "-z", "--untracked-files=normal"], directory)
      report("check", status ? "dirty" : "clean")
      if (status) return session
    } catch (error) {
      report("check", `${stage}-failed`)
      throw error
    }
  }

  async function refresh() {
    if (refreshing || options.opening() || disposed) return
    refreshing = true
    const directory = currentDirectory()
    const dirty = directory && await check(directory).catch(() => undefined)
    refreshing = false
    if (disposed || directory !== currentDirectory()) return report("refresh", "stale")
    report("refresh", directory ? "applied" : "no-local-directory")
    setChangedDirectory(dirty ? directory : undefined)
    available()
  }

  void refresh()
  const timer = setInterval(() => void refresh(), 2000)
  function dispose() {
    disposed = true
    clearInterval(timer)
    report("refresh", "stopped")
  }

  return { origin, currentDirectory, check, refresh, commands, available, dispose }
}
