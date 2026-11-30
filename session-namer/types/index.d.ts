export type NamerState = {
  /** The last title this mod set; how a manual /rename is told apart. */
  lastTitle?: string
  /** The person renamed the session by hand: the mod leaves it alone. */
  isManual: boolean
  /** "Project" or "Project (branch)", fixed for the session. */
  project?: string
  /** "YYYY-MM-DD HH:mm", when the session started. */
  started?: string
  /** A name made from the first prompt, until Claude's own title exists. */
  fallbackName?: string
}

declare module 'claude-code' {
  interface PluginState {
    'session-namer': {
      namer: Shaped<NamerState>
    }
  }
}
