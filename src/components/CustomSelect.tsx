import { useCallback, useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { useI18n } from '../hooks/useI18n'

export interface CustomSelectOption<T extends string = string> {
  value: T
  label: string
  icon?: React.ReactNode
  disabled?: boolean
  badge?: string
  badgeVariant?: 'default' | 'success'
}

/**
 * Desktop dropdown control whose listbox popover portals directly to `document.body`
 * so scroll/overflow containers inside modals never clip the option menu.
 */
export function CustomSelect<T extends string = string>({
  value,
  onChange,
  options,
  placeholder,
  emptyText,
  className = '',
  size = 'md',
  direction = 'down',
  disabled = false
}: {
  value: T
  onChange: (val: T) => void
  options: CustomSelectOption<T>[]
  placeholder?: string
  emptyText?: string
  className?: string
  size?: 'sm' | 'md'
  direction?: 'up' | 'down'
  disabled?: boolean
}): JSX.Element {
  const { t } = useI18n()
  const [open, setOpen] = useState(false)
  const ref = useRef<HTMLDivElement>(null)
  const popoverRef = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ top: number; left: number; width: number; maxH: number } | null>(null)

  const close = useCallback(() => setOpen(false), [])

  const openWithPosition = useCallback(() => {
    const el = ref.current
    if (!el) return
    const rect = el.getBoundingClientRect()
    const gap = 6
    const vh = window.innerHeight || document.documentElement.clientHeight || 0
    const maxBelow = vh - rect.bottom - gap
    const maxAbove = rect.top - gap
    const maxH = Math.max(96, Math.min(240, direction === 'up' ? maxAbove : maxBelow))
    const openUp = direction === 'up' ? maxAbove >= maxH : maxBelow < maxH && maxAbove >= maxH
    if (openUp) {
      setPos({ top: rect.top - maxH - gap, left: rect.left, width: rect.width, maxH })
    } else {
      setPos({ top: rect.bottom + gap, left: rect.left, width: rect.width, maxH })
    }
    setOpen(true)
  }, [direction])

  useEffect(() => {
    const handleClickOutside = (e: MouseEvent) => {
      const target = e.target as Node
      const insideTrigger = ref.current?.contains(target)
      const insidePopover = popoverRef.current?.contains(target)
      if (!insideTrigger && !insidePopover) close()
    }
    const handleKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') close()
    }
    const handleScroll = () => close()
    if (open) {
      document.addEventListener('mousedown', handleClickOutside)
      document.addEventListener('keydown', handleKeyDown)
      window.addEventListener('scroll', handleScroll, true)
      window.addEventListener('resize', handleScroll)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
      document.removeEventListener('keydown', handleKeyDown)
      window.removeEventListener('scroll', handleScroll, true)
      window.removeEventListener('resize', handleScroll)
    }
  }, [open, close])

  const resolvedPlaceholder = placeholder ?? t('common.select')
  const selectedOption = options.find((o) => o.value === value)

  return (
    <div className={`relative inline-block text-left ${open ? 'z-40' : 'z-10'} ${className}`} ref={ref}>
      <button
        type="button"
        disabled={disabled}
        onClick={() => {
          if (disabled) return
          if (open) close()
          else openWithPosition()
        }}
        style={{
          backgroundColor: 'rgb(var(--text-primary) / 0.06)',
          borderRadius: '10px',
          minHeight: size === 'sm' ? '36px' : '40px'
        }}
        className={`w-full flex items-center justify-between gap-2 text-text transition-colors select-none ${
          disabled ? 'opacity-70 cursor-default' : 'hover:opacity-95 cursor-pointer'
        } ${size === 'sm' ? 'px-3 py-2 text-xs' : 'px-3.5 py-2.5 text-xs'}`}
      >
        <span className="flex items-center gap-2 truncate">
          {selectedOption?.icon}
          <span className={`truncate ${selectedOption ? 'text-text font-medium' : 'text-text-muted font-normal'}`}>
            {selectedOption?.label || resolvedPlaceholder}
          </span>
        </span>
        <span className="flex items-center gap-1.5 shrink-0">
          {selectedOption?.badge && (
            <span
              style={
                selectedOption.badgeVariant === 'success'
                  ? {
                      backgroundColor: 'rgb(var(--success) / 0.14)',
                      color: 'rgb(var(--success))'
                    }
                  : {
                      backgroundColor: 'rgb(var(--text-primary) / 0.08)'
                    }
              }
              className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                selectedOption.badgeVariant === 'success'
                  ? ''
                  : 'text-text-muted'
              }`}
            >
              {selectedOption.badge}
            </span>
          )}
          <svg
            style={open ? { color: 'rgb(var(--accent))' } : undefined}
            className={`w-3.5 h-3.5 text-text-muted shrink-0 transition-transform duration-150 ${open ? 'rotate-180' : ''}`}
            viewBox="0 0 24 24"
            fill="none"
            stroke="currentColor"
            strokeWidth="2.2"
          >
            <polyline points="6 9 12 15 18 9" />
          </svg>
        </span>
      </button>

      {open && pos && createPortal(
        <div
          ref={popoverRef}
          role="listbox"
          style={{
            top: pos.top,
            left: pos.left,
            width: pos.width,
            maxHeight: pos.maxH,
            zIndex: 110,
            borderRadius: '12px',
            boxShadow: '0 14px 36px rgb(0 0 0 / 0.32), inset 0 1px 0 rgb(var(--text-primary) / 0.06)',
            backdropFilter: 'blur(12px)'
          }}
          className="fixed z-[100] bg-card overflow-y-auto py-1"
        >
          {options.length === 0 && emptyText ? (
            <div className="px-3 py-2 text-xs text-text-muted">
              {emptyText}
            </div>
          ) : null}
          {options.map((opt) => {
            const isSelected = opt.value === value
            const isDisabled = !!opt.disabled
            return (
              <button
                key={opt.value}
                type="button"
                role="option"
                aria-selected={isSelected}
                disabled={isDisabled}
                onClick={() => {
                  if (isDisabled) return
                  onChange(opt.value)
                  close()
                }}
                style={
                  !isDisabled && isSelected
                    ? { backgroundColor: 'rgb(var(--accent) / 0.16)' }
                    : undefined
                }
                className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-left text-xs transition-colors ${
                  isDisabled
                    ? 'opacity-40 cursor-not-allowed text-text-muted bg-transparent'
                    : isSelected
                      ? 'text-text font-semibold cursor-pointer'
                      : 'text-text hover:bg-input cursor-pointer'
                }`}
              >
                <span className="flex items-center gap-2 truncate">
                  {opt.icon}
                  <span className="truncate">{opt.label}</span>
                </span>
                <span className="flex items-center gap-1.5 shrink-0">
                  {opt.badge && (
                    <span
                      style={
                        opt.badgeVariant === 'success'
                          ? {
                              backgroundColor: 'rgb(var(--success) / 0.14)',
                              color: 'rgb(var(--success))'
                            }
                          : {
                              backgroundColor: 'rgb(var(--text-primary) / 0.08)'
                            }
                      }
                      className={`text-[10px] px-1.5 py-0.5 rounded-full font-medium ${
                        opt.badgeVariant === 'success'
                          ? ''
                          : 'text-text-muted'
                      }`}
                    >
                      {opt.badge}
                    </span>
                  )}
                  {isSelected && (
                    <span
                      className="w-1.5 h-1.5 rounded-full shrink-0"
                      style={{ backgroundColor: 'rgb(var(--success))' }}
                    />
                  )}
                </span>
              </button>
            )
          })}
        </div>,
        document.body
      )}
    </div>
  )
}
