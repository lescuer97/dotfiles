import { matchesKey, truncateToWidth, wrapTextWithAnsi, type Component, type TUI } from '@earendil-works/pi-tui'

export type Row = {
  id: string
  label: string
  details: string[]
  action?: string
  level?: number
  tone?: 'good' | 'warn' | 'muted' | 'accent'
}

const colors = { good: 114, warn: 216, muted: 245, accent: 81 }
const clean = (s: string) => s.replace(/\t/g, '    ').replace(/[\x00-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?')
function cell(s: string, width: number, fg = 252, highlight = false) {
  if (!width) return ''
  return '\x1b[' + (highlight ? '1;48;5;24;' : '') + '38;5;' + fg + 'm' +
    truncateToWidth(s, width, '…', true) + '\x1b[0m'
}

// Wrap only the visible page and one lookahead line. Refresh replaces the details array.
function reader(details: string[], width: number) {
  function* wrap() {
    for (const text of details) {
      let start = 0
      for (;;) {
        const end = text.indexOf('\n', start)
        const line = end < 0 ? text.slice(start) : text.slice(start, end)
        yield* wrapTextWithAnsi(clean(line), width)
        if (end < 0) break
        start = end + 1
      }
    }
  }
  const pending = wrap()
  const lines: string[] = []
  return {
    details, width, lines,
    fill(count: number) {
      while (lines.length < count) {
        const next = pending.next()
        if (next.done) return false
        lines.push(next.value)
      }
      return true
    },
  }
}

export function board(tui: TUI, rows: Row[], selected: string,
  done: (choice: { id: string; action?: string }) => void, prefs: {width?: number; folded?: string[]; nested?: boolean; prompt?: boolean; top?: number} = {}, pane?: Component): Component {
  const folded = new Set<string>(prefs.folded)
  let list: Row[] = []
  let top = prefs.top ?? 0, scroll = 0, height = 1, sidebar = 0, maxScroll = 0
  let page: ReturnType<typeof reader> | undefined
  let reading = false, narrow = false
  const clamp = (width: number) => Math.max(23, Math.min(72, Math.round(width)))
  let preferredWidth = clamp(prefs.width ?? 36)
  function fold(id: string, closed: boolean) {
    if (closed) folded.add(id)
    else folded.delete(id)
    prefs.folded = [...folded]
  }

  function select(index: number) {
    const next = list[Math.max(0, Math.min(index, list.length - 1))]
    if (next && next.id !== selected) {
      selected = next.id
      scroll = 0
    }
  }
  function activate(row: Row) {
    if (row.action) done({ id: row.id, action: row.action })
    else reading = !reading
  }
  function browse(delta: number) {
    scroll = Math.max(0, Math.min(maxScroll, scroll + delta))
  }

  return {
    capturesViewportInput: true,
    invalidate() { pane?.invalidate() },
    render(width) {
      const total = Math.max(1, tui.terminal.rows - 2)
      height = Math.max(1, total - 2)
      narrow = width < 68
      if (prefs.prompt && narrow && !reading && !list.length) reading = true
      sidebar = narrow ? (reading || pane ? 0 : width) : Math.min(preferredWidth, width - 34)
      const right = Math.max(0, width - sidebar - (sidebar ? 1 : 0))
      const content = pane?.render(right)
      let lineNumber = 0
      const split = (left: string, detail: string) =>
        left + (sidebar && right ? cell('│', 1, 240) : '') + (content ? content[lineNumber++] ?? '' : detail)

      const parents = new Set<string>()
      list = []
      let hiddenBelow = Infinity
      for (const [i, row] of rows.entries()) {
        const depth = row.level ?? 0
        if (depth > hiddenBelow) continue
        if ((rows[i + 1]?.level ?? 0) > depth) parents.add(row.id)
        hiddenBelow = folded.has(row.id) ? depth : Infinity
        list.push(row)
      }
      const index = Math.max(0, list.findIndex(r => r.id === selected))
      select(index)
      top = Math.max(0, index - height + 1, Math.min(top, index, list.length - height))
      if (top || prefs.top) prefs.top = top
      const current = list[index]
      if (content || !right || !current) page = undefined
      else if (page?.details !== current.details || page.width !== right - 2)
        page = reader(current.details, right - 2)
      const more = page?.fill(scroll + height + 1)
      const lines = page?.lines ?? []
      maxScroll = more ? Infinity : Math.max(0, lines.length - height)
      browse(0)
      const output = [split(cell(prefs.prompt ? '  DECISION' : '  ORCHESTRATIONS', sidebar, colors.accent, !reading),
        cell('  ' + clean(current?.label ?? 'Overview'), right, colors.accent, reading))]
      for (let i = 0; i < height; i++) {
        const row = list[top + i]
        const icon = !row ? '' : parents.has(row.id) ? folded.has(row.id) ? '▸ ' : '▾ ' : row.action ? row.tone === 'warn' && !row.label.startsWith('⚠') ? '! ' : '› ' : '  '
        const label = row ? ' ' + '  '.repeat(row.level ?? 0) + icon + clean(row.label) : ''
        const line = lines[scroll + i] ?? ''
        const color = line.startsWith('+') ? colors.good : line.startsWith('-') ? colors.warn :
          /^(#|@@|diff )/.test(line) ? colors.accent : 252
        output.push(split(cell(label, sidebar, row?.tone ? colors[row.tone] : 252, !!row && row === current),
          cell(' ' + line, right, color)))
      }
      const position = reading ? (scroll + 1) + '/' + (more ? '…' : maxScroll + 1) : (current ? index + 1 : 0) + '/' + list.length
      if (content) output.push(split(cell(' Esc · sidebar', sidebar, colors.muted), ''))
      else output.push(cell(' ' + position + '  Tab ' + (reading ? 'list' : 'details') +
        '  ↵ open  Esc ' + (prefs.nested ? 'back' : 'close') + '  ← → fold  PgUp/PgDn scroll  +/− width', width, colors.muted))
      return output.slice(0, total)
    },
    handleInput(data) {
      if (pane) return pane.handleInput?.(data)
      const index = list.findIndex(r => r.id === selected)
      const row = list[index]
      if (matchesKey(data, 'escape')) return done({ id: selected })
      if (matchesKey(data, 'tab')) reading = !reading
      else if (prefs.prompt && narrow && reading && matchesKey(data, 'enter')) reading = false
      else if (matchesKey(data, 'enter') && row) return activateAndRender(row)
      else if (matchesKey(data, 'left')) fold(selected, true)
      else if (matchesKey(data, 'right')) fold(selected, false)
      else if (data === '+' || data === '-') prefs.width = preferredWidth = clamp(preferredWidth + (data === '+' ? 3 : -3))
      else if (matchesKey(data, 'pageDown')) { reading = true; browse(height) }
      else if (matchesKey(data, 'pageUp')) { reading = true; browse(-height) }
      else {
        const delta = matchesKey(data, 'up') || data === 'k' ? -1 : matchesKey(data, 'down') || data === 'j' ? 1 : 0
        if (!delta) return
        if (reading) browse(delta)
        else select(index + delta)
      }
      tui.requestRender()
    },
    handleMouse(event) {
      const left = event.x < sidebar
      if (pane) {
        if (!left) return pane.handleMouse?.({ ...event, x: event.x - sidebar - (sidebar ? 1 : 0) })
        if (event.type === 'click' && event.button === 'left') {
          const row = list[top + event.y - 1]
          if (row && event.y > 0 && event.y <= height) done({ id: row.id })
          pane.handleInput?.('\x1b')
        }
        return { handled: true }
      }
      const index = top + event.y - 1
      if (event.type === 'wheel') {
        const delta = Math.sign(event.wheelDelta ?? 0) * 3
        if (left) select(list.findIndex(r => r.id === selected) + delta)
        else browse(delta)
      } else if (event.type === 'click' && event.button === 'left') {
        reading = !left
        if (left && event.y > 0 && event.y <= height && list[index]) {
          const row = list[index]
          select(index)
          if (event.x === 1 + (row.level ?? 0) * 2 && (list[index + 1]?.level ?? 0) > (row.level ?? 0)) fold(row.id, true)
          else if (folded.has(row.id)) fold(row.id, false)
          else if (row.action || narrow) activate(row)
        }
      } else return
      return { handled: true, render: true }
    },
  }

  function activateAndRender(row: Row) {
    activate(row)
    if (!row.action) tui.requestRender()
  }
}
