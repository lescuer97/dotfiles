import type { Component, TUI } from '@earendil-works/pi-tui'
import type { ParentBus } from './bus/rpc.ts'

export type Context = {
  cwd: string
  hasUI: boolean
  isProjectTrusted(): boolean
  sessionManager: { getSessionId(): string; getBranch(): unknown[] }
  ui: {
    chatSkills?(): Promise<{ name: string; description: string }[]>
    waitForChat?(input: Promise<string | undefined>): Promise<string | undefined>
    confirm(title: string, message: string): Promise<boolean>
    notify(message: string, kind?: 'info' | 'error'): void
    select(title: string, options: string[]): Promise<string | undefined>
    input(title: string, placeholder?: string): Promise<string | undefined>
    editor(title: string, prefill?: string): Promise<string | undefined>
    setWidget?(key: string, factory: (() => Component) | undefined): void
    setStatus(key: string, value?: string): void
    custom<T>(
      factory: (tui: TUI, theme: unknown, keys: unknown, done: (value: T) => void) => Component,
      options: object,
    ): Promise<T>
  }
}
export type Handler = (args: string, ctx: Context) => Promise<void>
export type Host = {
  getCommands?(): { name: string; description?: string; source: string; sourceInfo?: { path?: string } }[]
  events: ParentBus
  registerCommand(name: string, command: { description: string; handler: Handler }): void
  registerShortcut(key: string, options: { description: string; handler: (ctx: Context) => Promise<void> }): void
  on(event: 'session_shutdown' | 'session_start', handler: (event: unknown, ctx: Context) => Promise<void>): void
}
export const clean = (s: string) => s.replace(/[\x00-\x09\x0b-\x1f\x7f-\x9f\u202a-\u202e\u2066-\u2069]/g, '?')
