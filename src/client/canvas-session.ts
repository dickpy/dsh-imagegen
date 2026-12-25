import type { CanvasConnection, CanvasDocument, CanvasNode } from '../protocol.ts'

type SaveCanvas = (document: CanvasDocument, expectedRevision: number) => Promise<CanvasDocument>

/** One mounted editor. Mutations and navigation see the latest draft even
 * before React commits the next render. Only our own saves advance its base. */
export class CanvasDraft {
  current: CanvasDocument | null = null
  private base: CanvasDocument | null = null
  private synced = ''
  private writing?: Promise<void>

  open(stored: CanvasDocument, draft = stored): void {
    this.base = stored
    this.synced = JSON.stringify(stored)
    this.current = draft
  }

  get dirty(): boolean {
    return this.current !== null && this.current !== this.base && JSON.stringify(this.current) !== this.synced
  }

  /** The debounce timer and navigation share a write. If edits landed in the
   * meantime, save those with the returned revision before allowing a switch.
   * On a conflict leave the draft intact and propagate the error, never retry
   * a stale document against a freshly fetched revision. */
  async flush(save: SaveCanvas, onSaved: (stored: CanvasDocument, draft: CanvasDocument) => void): Promise<void> {
    while (this.writing !== undefined || this.dirty) {
      if (!this.writing) {
        const snapshot = this.current!
        const base = this.base!
        this.writing = save(snapshot, base.revision).then(stored => {
          if (this.base !== base || !this.current) return
          const latest = this.current === snapshot ? stored : { ...this.current, revision: stored.revision, updatedAt: stored.updatedAt }
          this.open(stored, latest)
          onSaved(stored, latest)
        }).finally(() => { this.writing = undefined })
      }
      await this.writing
    }
  }
}

export interface LayerBatch {
  canvasId: string
  sourceId: string
  assetId: string
  nodes: CanvasNode[]
  connections: CanvasConnection[]
}

/** Never attach results to a different canvas, even if node ids coincide.
 * Ignore replayed nodes and connections whose source was removed mid-run. */
export function appendCanvasOutput(
  document: CanvasDocument, canvasId: string, nodes: CanvasNode[], connections: CanvasConnection[],
): CanvasDocument {
  if (document.id !== canvasId) return document
  const known = new Set(document.nodes.map(node => node.id))
  const added = nodes.filter(node => !known.has(node.id))
  if (!added.length) return document
  const ids = new Set(added.map(node => node.id))
  return {
    ...document,
    nodes: [...document.nodes, ...added],
    connections: [...document.connections, ...connections.filter(edge => ids.has(edge.toNodeId)
      && (known.has(edge.fromNodeId) || ids.has(edge.fromNodeId)))],
  }
}

export function applyLayerBatch(document: CanvasDocument, batch: LayerBatch): CanvasDocument {
  const source = document.nodes.find(node => node.id === batch.sourceId)
  if (source?.type !== 'image' || source.metadata?.asset?.assetId !== batch.assetId) return document
  return appendCanvasOutput(document, batch.canvasId, batch.nodes, batch.connections)
}
