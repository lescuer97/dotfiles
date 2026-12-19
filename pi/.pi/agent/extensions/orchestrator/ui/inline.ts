import {
  CombinedAutocompleteProvider, CURSOR_MARKER, Editor, Input, Markdown, matchesKey, truncateToWidth,
  wrapTextWithAnsi, type Component, type MarkdownTheme, type SlashCommand, type TUI,
} from '@earendil-works/pi-tui'
import type { ChatDraft } from '../bus/broker.ts'
import { clean } from '../host.ts'

const plain = (s: string) => s
const accent = (s: string) => '\x1b[38;5;81m' + s + '\x1b[0m'

const bold = (text: string) => '\x1b[1m' + text + '\x1b[22m'
const muted = (text: string) => '\x1b[38;5;245m' + text + '\x1b[39m'
const markdown: MarkdownTheme = {
  heading: accent, link: accent, linkUrl: muted, code: accent, codeBlock: plain, codeBlockBorder: muted,
  quote: muted, quoteBorder: muted, hr: muted, listBullet: accent, bold,
  italic: text => '\x1b[3m' + text + '\x1b[23m',
  strikethrough: text => '\x1b[9m' + text + '\x1b[29m',
  underline: text => '\x1b[4m' + text + '\x1b[24m',
}

function turn(message: string, width: number) {
  const text = clean(message)
  const split = text.indexOf(' · ')
  if (split < 0) return wrapTextWithAnsi(text, width)
  const role = text.slice(0, split)
  const body = text.slice(split + 3)
  const header = truncateToWidth(role, width)
  if (role === 'Orchestrator') return [accent(bold(header)), ...new Markdown(body, 0, 0, markdown).render(width), '']
  return [role === 'You' ? bold(header) : muted(header), ...wrapTextWithAnsi(body, width), '']
}

export function inline(tui: TUI, title: string, prefill: string, multiline: boolean,
  done: (value: string | undefined) => void, draft?: ChatDraft, messages?: string[], skills?: SlashCommand[]): Component {
  const field = multiline ? new Editor(tui, {
    borderColor: accent,
    selectList: { selectedPrefix: accent, selectedText: accent, description: plain, scrollInfo: plain, noMatch: plain },
  }) : new Input()
  if (field instanceof Editor) field.setText(prefill)
  else field.setValue(prefill)
  if (messages && field instanceof Editor) {
    for (const message of messages.slice(-100)) if (message.startsWith('You · ')) field.addToHistory(message.slice('You · '.length))
    if (skills?.length) {
      // Only offer skill commands. Pi's general provider also searches files.
      const provider = new CombinedAutocompleteProvider(skills, '', null)
      field.setAutocompleteProvider({
        getSuggestions: async (lines, line, col, options) =>
          line === 0 && /^\/[^\s/]*$/.test(lines[0].slice(0, col))
            ? provider.getSuggestions(lines, line, col, { ...options, force: false }) : null,
        applyCompletion: provider.applyCompletion.bind(provider),
        shouldTriggerFileCompletion: () => false,
      })
    }
  }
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
    if (messages && value?.trim()) {
      messages = [...messages, 'You · ' + value]
      wrappedWidth = -1
      back = 0
      sending = true
    }
    done(value)
  }
  field.onSubmit = finish
  let sending = false
  let back = 0, wrappedWidth = -1
  let transcript: string[] = []
  let offset = 1, visible = 0
  return {
    capturesViewportInput: true,
    invalidate() { field.invalidate() },
    render(width) {
      const height = Math.max(1, tui.terminal.rows - 2)
      const rows = field.render(Math.max(4, width))
      const header = height > 2 ? [accent(truncateToWidth('  ' + clean(title).replace(/\n/g, ' '), width))] : []
      const menu = field instanceof Editor && field.isShowingAutocomplete()
      const hint = sending ? ' Waiting for reply…'
        : menu ? ' ↑↓ select  Tab insert  Enter send  Esc dismiss'
        : skills?.length ? ' / skills  Enter send  Ctrl+J newline  Esc keep draft'
        : ' Enter submit  Esc ' + (draft ? 'keep draft' : 'cancel') + (multiline ? '  Ctrl+J newline' : '')
      const footer = height > 1 ? [muted(truncateToWidth(hint, width))] : []
      const available = height - header.length - footer.length
      const maxEditor = menu ? available : Math.ceil(available / 2)
      const space = sending ? 0 : messages ? Math.min(available, Math.max(3, Math.min(rows.length, maxEditor))) : available
      const count = available - space
      if (messages && wrappedWidth !== width) {
        transcript = messages.flatMap(m => turn(m, Math.max(1, width)))
        wrappedWidth = width
      }
      back = Math.min(back, Math.max(0, transcript.length - count))
      const end = transcript.length - back
      const chat = transcript.slice(Math.max(0, end - count), end)
      header.push(...chat, ...Array(count - chat.length).fill(''))
      const cursor = rows.findIndex(line => line.includes(CURSOR_MARKER))
      const start = Math.max(0, cursor + 1 - space)
      offset = header.length - start
      const body = rows.slice(start, start + space)
      visible = body.length
      return [...header, ...body, ...Array(space - visible).fill(''), ...footer]
    },
    handleInput(data) {
      if (field instanceof Editor && field.isShowingAutocomplete()) {
        field.handleInput(data)
        tui.requestRender()
        return
      }
      if (matchesKey(data, 'escape')) return finish()
      if (messages && matchesKey(data, 'pageUp')) back += 5
      else if (messages && matchesKey(data, 'pageDown')) back = Math.max(0, back - 5)
      else field.handleInput(data)
      tui.requestRender()
    },
    handleMouse(event) {
      if (messages && event.type === 'wheel' && event.y < offset) {
        back = Math.max(0, back - Math.sign(event.wheelDelta ?? 0) * 3)
        return { handled: true, render: true }
      }
      if (event.y >= Math.max(0, offset) && event.y < Math.max(0, offset) + visible)
        return field.handleMouse({ ...event, y: event.y - offset })
    },
  }
}
