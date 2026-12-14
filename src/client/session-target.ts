import type { ISessions } from '@deepseek-ai/dsh-api-session-controller/client'
import type { SessionId } from '@deepseek-ai/dsh-api-remotes/client'
import type { SessionSelection } from './session-selection.ts'

/** The fields needed to present explicit conversation targets. */
export type SessionTargetSnapshot = Pick<ReturnType<ISessions['list']['getSnapshot']>, 'ids' | 'byId'>

/** A session the user can explicitly choose as the destination for an image. */
export interface ConversationSessionTarget {
  id: SessionId
  title: string
  /** Host-updated time, used to tell two same-titled conversations apart. */
  updatedAt?: number
  /** The session is producing a turn right now. */
  running?: boolean
  /** Workspace directory, shown as a short trailing hint. */
  cwd?: string
}

/**
 * Read only DSH's authoritative current selection; never infer from list order.
 * Accepts the 0.3 selection shim or a legacy 0.2 sessions face.
 */
export function currentConversationSessionId(
  source: SessionSelection | Pick<ISessions, 'list'> | undefined,
): SessionId | undefined {
  if (source === undefined) return undefined
  if (typeof (source as SessionSelection).current === 'function') return (source as SessionSelection).current()
  try {
    const current = ((source as Pick<ISessions, 'list'>).list?.getSnapshot() as { current?: SessionId } | undefined)?.current
    return typeof current === 'string' && current !== '' ? current : undefined
  } catch {
    return undefined
  }
}

/**
 * Build explicit targets from the host's listed sessions.
 *
 * @param snapshot - DSH's current session-list snapshot.
 * @returns listed sessions in host order, with the host-projected display title
 *          and the metadata the picker needs to disambiguate look-alike rows.
 */
export function conversationSessionTargets(snapshot: SessionTargetSnapshot | undefined): ConversationSessionTarget[] {
  if (snapshot === undefined) return []
  return snapshot.ids.map(id => {
    const summary = snapshot.byId[id]
    return {
      id,
      title: summary?.displayTitle || summary?.title || String(id),
      ...summary?.updatedAt === undefined ? {} : { updatedAt: summary.updatedAt },
      ...summary?.running === true ? { running: true } : {},
      ...summary?.cwd === undefined || summary.cwd === '' ? {} : { cwd: summary.cwd },
    }
  })
}
