/**
 * Current-conversation selection, across DSH shell generations.
 *
 * DSH 0.2 exposed the selected conversation as
 * `sessions.list.getSnapshot().current`; 0.3 removed that field and moved the
 * selection to `uiSession.adapter.current` (a `StandardSourceBinding` whose
 * `key` is the selected Session id). Navigation also moved from
 * `sessions.open(id)` to `uiWorkspace.openSession(id)`. This shim reads the
 * modern surfaces first and falls back to the legacy ones, so the studio keeps
 * following the native conversation on both shells.
 */

import type { Context } from '@deepseek-ai/cordis'
import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'

/** Observable source over one selection value (host-observable subset). */
interface SelectionSource<T> {
  getSnapshot(): T
  subscribe(listener: () => void): () => void
}

/** Structural `uiSession` face: only the scope adapter's current binding. */
interface UiSessionFace {
  readonly adapter?: {
    readonly current?: SelectionSource<{ readonly key?: unknown }>
  }
}

/** Structural `uiWorkspace` face: only Session navigation. */
interface UiWorkspaceFace {
  openSession?(target: SessionId): void
}

/** Legacy 0.2 session-list snapshot fields this shim still reads. */
interface LegacyListState {
  current?: SessionId
}

/** Legacy 0.2 sessions face: list selection and direct Session open. */
interface LegacySessionsFace {
  readonly list?: {
    getSnapshot(): LegacyListState
    subscribe(listener: () => void): () => void
  }
  open?(target: SessionId): void
}

/** The current-conversation face the studio consumes. */
export interface SessionSelection {
  /** Selected Session id, or undefined while no conversation is selected. */
  current(): SessionId | undefined
  /** Observe selection changes. */
  subscribe(listener: () => void): () => void
  /** Open (or reveal) one Session in the native surface; best-effort. */
  open(sessionId: SessionId): void
}

/**
 * Build the selection shim over the live client context.
 * @param ctx - client root context; services are resolved lazily because some
 *   bundles mount after this plugin.
 * @param sessions - the `sessions` service snapshot captured at mount time.
 * @returns the selection face.
 */
export function createSessionSelection(
  ctx: Pick<Context, 'get'>,
  sessions: ISessions | undefined,
): SessionSelection {
  const uiSession = (): UiSessionFace | undefined => {
    try {
      return ctx.get('uiSession') as UiSessionFace | undefined
    } catch {
      return undefined
    }
  }
  const uiWorkspace = (): UiWorkspaceFace | undefined => {
    try {
      return ctx.get('uiWorkspace') as UiWorkspaceFace | undefined
    } catch {
      return undefined
    }
  }
  const legacy = sessions as unknown as LegacySessionsFace | undefined

  const legacySnapshot = (): LegacyListState | undefined => {
    try {
      return legacy?.list?.getSnapshot()
    } catch {
      return undefined
    }
  }

  return {
    current: () => {
      const key = uiSession()?.adapter?.current?.getSnapshot().key
      if (typeof key === 'string' && key !== '') return key as SessionId
      const current = legacySnapshot()?.current
      return typeof current === 'string' && current !== '' ? current : undefined
    },
    subscribe: (listener) => {
      const modern = uiSession()?.adapter?.current
      if (modern !== undefined) return modern.subscribe(listener)
      try {
        return legacy?.list?.subscribe(listener) ?? (() => {})
      } catch {
        return () => {}
      }
    },
    open: (sessionId) => {
      const workspace = uiWorkspace()
      if (typeof workspace?.openSession === 'function') {
        try {
          workspace.openSession(sessionId)
          return
        } catch {
          /* fall through to the legacy verb */
        }
      }
      try {
        legacy?.open?.(sessionId)
      } catch {
        /* navigation is best-effort */
      }
    },
  }
}
