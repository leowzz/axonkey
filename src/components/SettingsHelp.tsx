import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { CircleHelp } from 'lucide-react'
import type { ReactNode } from 'react'

export function SettingsHelp({ id, label, children }: { id: string; label: string; children: ReactNode }) {
  const [open, setOpen] = useState(false)
  const [position, setPosition] = useState<{ left: number; top: number } | null>(null)
  const button = useRef<HTMLButtonElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const insidePanel = useRef(false)
  const timer = useRef<ReturnType<typeof setTimeout>>()
  const cancel = () => clearTimeout(timer.current)
  const close = () => {
    insidePanel.current = false
    cancel()
    setOpen(false)
    setPosition(null)
  }
  const leave = () => {
    cancel()
    timer.current = setTimeout(close, 140)
  }
  useEffect(() => cancel, [])
  useEffect(() => {
    if (!open) {
      insidePanel.current = false
      return
    }
    const dismiss = (event: Event) => {
      const target = event.target as Node | null
      if (
        (event.type === 'pointerdown' || event.type === 'focusin') &&
        (button.current?.contains(target) || panel.current?.contains(target))
      )
        return
      if (event.type === 'scroll' && target && panel.current?.contains(target)) return
      close()
    }
    const key = (event: KeyboardEvent) => {
      if (event.key === 'Escape') {
        event.preventDefault()
        close()
      }
    }
    window.addEventListener('pointerdown', dismiss)
    window.addEventListener('focusin', dismiss)
    window.addEventListener('scroll', dismiss, true)
    window.addEventListener('resize', dismiss)
    window.addEventListener('keydown', key)
    return () => {
      window.removeEventListener('pointerdown', dismiss)
      window.removeEventListener('focusin', dismiss)
      window.removeEventListener('scroll', dismiss, true)
      window.removeEventListener('resize', dismiss)
      window.removeEventListener('keydown', key)
    }
  }, [open])
  useLayoutEffect(() => {
    if (!open || !button.current || !panel.current) return
    const a = button.current.getBoundingClientRect(),
      p = panel.current.getBoundingClientRect()
    // A dialog with backdrop-filter (e.g. macOS vibrancy) creates a containing block for
    // position: fixed, so panel's initial (0, 0) rect already gives that containing block's
    // viewport origin. Keep the popover within the dialog too when the dialog clips overflow.
    const host = button.current.closest('dialog')
    const hostRect = host && typeof host.getBoundingClientRect === 'function' ? host.getBoundingClientRect() : null
    const hostStyle = host && typeof window.getComputedStyle === 'function' ? window.getComputedStyle(host) : null
    const clipToHost = Boolean(
      hostRect &&
      hostRect.width > 0 &&
      hostRect.height > 0 &&
      (!hostStyle ||
        hostStyle.overflow !== 'visible' ||
        hostStyle.overflowX !== 'visible' ||
        hostStyle.overflowY !== 'visible'),
    )
    const minLeft = clipToHost && hostRect ? Math.max(8, hostRect.left + 8) : 8
    const maxRight =
      clipToHost && hostRect ? Math.min(window.innerWidth - 8, hostRect.right - 8) : window.innerWidth - 8
    const minTop = clipToHost && hostRect ? Math.max(8, hostRect.top + 8) : 8
    const maxBottom =
      clipToHost && hostRect ? Math.min(window.innerHeight - 8, hostRect.bottom - 8) : window.innerHeight - 8
    const viewportLeft = Math.max(minLeft, Math.min(a.left, maxRight - p.width))
    const viewportTop = a.bottom + p.height + 6 <= maxBottom ? a.bottom + 6 : Math.max(minTop, a.top - p.height - 6)
    setPosition({
      left: viewportLeft - p.left,
      top: viewportTop - p.top,
    })
  }, [open])
  const accessibleLabel = label.endsWith('说明') ? label : `${label}说明`
  return (
    <>
      <button
        ref={button}
        type="button"
        className="settings-help"
        aria-label={accessibleLabel}
        aria-expanded={open}
        aria-describedby={open ? id : undefined}
        onMouseEnter={() => {
          cancel()
          setOpen(true)
        }}
        onMouseLeave={leave}
        onBlur={event => {
          if (insidePanel.current || (event.relatedTarget && panel.current?.contains(event.relatedTarget as Node)))
            return
          leave()
        }}
        onClick={() => {
          cancel()
          setOpen(true)
        }}
      >
        <CircleHelp size={15} aria-hidden="true" />
      </button>
      {open &&
        createPortal(
          <div
            ref={panel}
            id={id}
            role="tooltip"
            className="settings-help-popover"
            style={position ?? { left: 0, top: 0 }}
            onPointerDown={() => {
              insidePanel.current = true
              cancel()
            }}
            onMouseEnter={() => {
              insidePanel.current = true
              cancel()
            }}
            onMouseLeave={() => {
              insidePanel.current = false
              leave()
            }}
          >
            {children}
          </div>,
          button.current?.closest('dialog') ?? document.body,
        )}
    </>
  )
}
