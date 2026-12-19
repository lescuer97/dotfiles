import { isKeyRelease, isKeyRepeat, matchesKey, truncateToWidth, type Component, type TUI } from '@earendil-works/pi-tui'
import { board, type Row } from './board.ts'
import type { Context } from '../host.ts'
import type { ChatDraft } from '../bus/broker.ts'
import { inline } from './inline.ts'

export type Sidebar = { rows: Row[]; prefs: { selected?: string; width?: number; top?: number; folded?: string[] } }
export function editChat(ctx: Context, draft: ChatDraft, messages: string[], sidebar?: Sidebar, title = 'Chat with orchestrator', skills?: import('@earendil-works/pi-tui').SlashCommand[]) {
  return ctx.ui.custom<string | undefined>((tui, _theme, _keys, done) => {
    const pane = inline(tui, title, draft.text, true, done, draft, messages, skills)
    return board(tui, sidebar?.rows ?? [{ id: 'chat', label: title, details: [] }],
      sidebar?.prefs.selected ?? 'chat', choice => { if (sidebar) sidebar.prefs.selected = choice.id }, { ...sidebar?.prefs }, pane)
  }, {})
}

type Page = <T>(factory: (tui: TUI, done: (value: T) => void) => Component) => Promise<T>

// Only the outer shell owns a Pi overlay. Keep drawing the previous page
// while an action resolves, but ignore duplicate clicks until its successor paints.
export function dashboard(host: Context) {
  let page: Page | undefined
  const ui = Object.create(host.ui) as Context['ui']
  ui.custom = (factory, options) => page
    ? page((tui, done) => factory(tui, {}, {}, done))
    : host.ui.custom(factory, options)
  function choose(title: string, options: string[], message = '') {
    return page!<string | undefined>((tui, done) => {
      const details = [title, '', message]
      const rows = options.map((label, i) => ({
        id: String(i), label, action: String(i), details: [...details, '', label],
      }))
      rows.unshift({ id: 'prompt', label: title.split('\n')[0], action: '', details })
      return board(tui, rows, '0', choice => done(choice.action ? options[Number(choice.action)] : undefined),
        { nested: true, prompt: true })
    })
  }
  ui.select = (title, options) => page ? choose(title, options) : host.ui.select(title, options)
  ui.confirm = async (title, message) => page
    ? (await choose(title, ['Cancel', 'Confirm'], message)) === 'Confirm'
    : host.ui.confirm(title, message)
  ui.editor = (title, value) => page
    ? page((tui, done) => inline(tui, title, value ?? '', true, done)) : host.ui.editor(title, value)
  ui.input = (title, hint) => page
    ? page((tui, done) => inline(tui, hint ? title + ' · ' + hint : title, '', false, done)) : host.ui.input(title, hint)
  const ctx = new Proxy(host, { get: (target, key) => key === 'ui' ? ui : Reflect.get(target, key) })

  async function open(body: () => Promise<boolean>) {
    let result!: Promise<boolean>
    try {
      await host.ui.custom<void>((tui, _theme, _keys, close) => {
        let current: Component | undefined
        let ready = false
        let painted = false
        let generation = 0
        let lastClick: string | undefined
        let suppressUntil = 0
        // Start on the successor's first frame so even queued input after a
        // slow operation cannot submit the next page. Never delay the first action.
        function duplicate(click?: string) {
          const now = performance.now()
          if (now >= suppressUntil || (click && lastClick && click !== lastClick)) return false
          suppressUntil = now + 350
          return true
        }
        // Let Pi paint the selection before synchronous Git or SQLite work starts.
        // A hidden overlay may receive no render, so never depend on a frame for progress.
        let pending: (() => void) | undefined
        function afterPaint() {
          return new Promise<void>(resolve => {
            const timer = setTimeout(resolve, 40)
            pending = () => { clearTimeout(timer); resolve() }
            tui.requestRender()
          })
        }
        page = factory => new Promise(resolve => {
          const token = ++generation
          ready = true
          painted = false
          current = factory(tui, value => {
            if (!ready || token !== generation) return
            ready = false
            void afterPaint().then(() => resolve(value))
          })
          tui.requestRender()
        })
        result = afterPaint().then(body)
        void result.then(() => close(), () => close())
        return {
          capturesViewportInput: true,
          invalidate() { current?.invalidate() },
          render(width) {
            if (ready && !painted && generation > 1) suppressUntil = performance.now() + 350
            painted = true
            const lines = current?.render(width) ?? Array(Math.max(1, tui.terminal.rows - 2)).fill('')
            if (ready) return lines
            const frame = lines.slice()
            const label = current ? '  Working…' : '  Opening plans…'
            frame[current ? frame.length - 1 : 0] = '\x1b[1;38;5;81m' + truncateToWidth(label, width, '…', true) + '\x1b[0m'
            pending?.()
            pending = undefined
            return frame
          },
          handleInput(data) {
            if (!ready || !painted || isKeyRelease(data)) return
            if (matchesKey(data, 'enter')) {
              if (isKeyRepeat(data) || duplicate()) return
            } else suppressUntil = 0
            lastClick = undefined
            current?.handleInput?.(data)
          },
          handleMouse(event) {
            if (!ready || !painted) return { handled: true }
            if (event.type === 'click' && event.button === 'left') {
              const point = event.x + ',' + event.y
              if (duplicate(point)) return { handled: true }
              lastClick = point
            }
            return current?.handleMouse?.(event)
          },
        }
      }, { overlay: true, overlayOptions: { width: '100%', anchor: 'center' } })
    } finally { page = undefined }
    return result
  }
  return { ctx, open }
}
