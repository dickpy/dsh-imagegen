import type { CanvasPresencePayload } from './protocol.ts'

export interface CanvasPresenceSnapshot extends CanvasPresencePayload {
  updatedAt: number
}

/**
 * Last canvas state reported by the browser. The canvas is a browser surface;
 * its active document and selection only exist in the client, so Agent tools
 * read this small mirror instead of guessing from the saved project list.
 */
export class CanvasPresence {
  private current: CanvasPresenceSnapshot | null = null

  update(payload: CanvasPresencePayload): CanvasPresenceSnapshot {
    this.current = { ...payload, updatedAt: Date.now() }
    return this.current
  }

  read(): CanvasPresenceSnapshot | null {
    return this.current
  }

  clear(): void {
    this.current = null
  }
}
