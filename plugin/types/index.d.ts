export type Mode = 'off' | 'only' | 'bilingual'

export type Order = 'original-first' | 'translation-first'

export type Translation = { blocks?: string[]; whole?: string }

declare module 'claude-code' {
  interface PluginState {
    'translate-bridge': {
      mode: Mode
      order: Order
      provider: string
      translated: StateFamily<Translation>
      original: StateFamily<string>
      english: StateFamily<string>
    }
  }
}
