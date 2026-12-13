import { Redo2, Undo2 } from 'lucide-react'

type BehaviorHistoryActionsProps = {
  canUndo: boolean
  canRedo: boolean
  onUndo: () => void
  onRedo: () => void
}

export function BehaviorHistoryActions({ canUndo, canRedo, onUndo, onRedo }: BehaviorHistoryActionsProps) {
  return (
    <div className="mapping-history-actions" role="group" aria-label="行为编辑历史">
      <button
        type="button"
        className="behavior-history-button"
        title="撤销"
        aria-label="撤销行为更改"
        disabled={!canUndo}
        onClick={onUndo}
      >
        <Undo2 size={15} aria-hidden="true" />
      </button>
      <button
        type="button"
        className="behavior-history-button"
        title="重做"
        aria-label="重做行为更改"
        disabled={!canRedo}
        onClick={onRedo}
      >
        <Redo2 size={15} aria-hidden="true" />
      </button>
    </div>
  )
}
