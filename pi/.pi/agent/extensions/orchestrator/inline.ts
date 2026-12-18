import { CURSOR_MARKER, Editor, Input, matchesKey, truncateToWidth, type Component, type TUI } from '@earendil-works/pi-tui'
import type { ChatDraft } from './broker.ts'
import { clean } from './host.ts'

const plain = (s: string) => s
const accent = (s: string) => '\x1b[38;5;81m' + s + '\x1b[0m'

export function inline(tui: TUI, title: string, prefill: string, multiline: boolean,
  done: (value: string | undefined) => void, draft?: ChatDraft): Component {
  const field = multiline ? new Editor(tui, {
    borderColor: accent,
    selectList: { selectedPrefix: accent, selectedText: accent, description: plain, scrollInfo: plain, noMatch: plain },
  }) : new Input()
  if (field instanceof Editor) field.setText(prefill)
  else field.setValue(prefill)
  field.focused = true
  let unsubscribe: (() => void) | undefined
  if (draft && field instanceof Editor) {
    field.onChange = () => { draft.text = field.getExpandedText() }
    unsubscribe = draft.onAppend(suffix => {
      // pi-tui 1.10 exposes getCursor but no setter. Keep the temporary move
      // local to this insertion so paste markers and the operator's caret survive.
      const { line, col } = field.getCursor()
      const state = field['state']
      state.cursorLine = state.lines.length - 1
      state.cursorCol = state.lines[state.cursorLine].length
      field.insertTextAtCursor(suffix)
      state.cursorLine = line
      state.cursorCol = col
      tui.requestRender()
    })
  }
  function finish(value?: string) {
    unsubscribe?.()
    if (draft && value !== undefined) draft.text = ''
    done(value)
  }
  field.onSubmit = finish
  let offset = 1, visible = 0
  return {
    capturesViewportInput: true,
    invalidate() { field.invalidate() },
    render(width) {
      const height = Math.max(1, tui.terminal.rows - 2)
      const rows = field.render(Math.max(4, width))
      const header = height > 2 ? [accent(truncateToWidth('  ' + clean(title).replace(/\n/g, ' '), width))] : []
      const footer = height > 1 ? [truncateToWidth(' Enter submit  Esc ' + (draft ? 'keep draft' : 'cancel') + (multiline ? '  Ctrl+J newline' : ''), width)] : []
      const space = height - header.length - footer.length
      const cursor = rows.findIndex(line => line.includes(CURSOR_MARKER))
      const start = Math.max(0, cursor + 1 - space)
      offset = header.length - start
      const body = rows.slice(start, start + space)
      visible = body.length
      return [...header, ...body, ...Array(space - visible).fill(''), ...footer]
    },
    handleInput(data) {
      if (matchesKey(data, 'escape')) return finish()
      field.handleInput(data)
      tui.requestRender()
    },
    handleMouse(event) {
      if (event.y >= Math.max(0, offset) && event.y < Math.max(0, offset) + visible)
        return field.handleMouse({ ...event, y: event.y - offset })
    },
  }
}
