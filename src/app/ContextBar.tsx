import type { ReactNode } from 'react'

export type ContextBarProps = {
  title: string
  titleId?: string
  badge?: ReactNode
  leading?: ReactNode
  center?: ReactNode
  actions?: ReactNode
  className?: string
}

export function ContextBar({ title, titleId, badge, leading, center, actions, className }: ContextBarProps) {
  return (
    <header className={`ax-context-bar${className ? ` ${className}` : ''}`}>
      <div className="ax-context-bar-start">
        {leading}
        <h1 id={titleId} className="ax-context-bar-title">
          {title}
        </h1>
        {badge}
      </div>
      {center && <div className="ax-context-bar-center">{center}</div>}
      {actions && <div className="ax-context-bar-end">{actions}</div>}
    </header>
  )
}
