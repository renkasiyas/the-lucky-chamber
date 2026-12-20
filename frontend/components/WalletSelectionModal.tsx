// ABOUTME: Modal for selecting wallet provider on mobile devices
// ABOUTME: Shows Kasware (disabled) and Kasanova (opens via Airbridge deeplink)

'use client'

import { useEffect, useRef, useId } from 'react'
import Image from 'next/image'
import { createPortal } from 'react-dom'
import { Button } from './ui/Button'

interface WalletSelectionModalProps {
  isOpen: boolean
  onClose: () => void
}

// Kasanova wallet deeplink - configured per environment in .env files
const KASANOVA_DEEPLINK = process.env.NEXT_PUBLIC_KASANOVA_DEEPLINK || 'https://dev-go.kasanova.app/theluckychamber'

export function WalletSelectionModal({ isOpen, onClose }: WalletSelectionModalProps) {
  const dialogRef = useRef<HTMLDivElement>(null)
  const titleId = useId()
  useEffect(() => {
    if (!isOpen) return
    const previousFocus = document.activeElement as HTMLElement | null
    const previousOverflow = document.body.style.overflow
    document.body.style.overflow = 'hidden'
    const dialog = dialogRef.current!
    const controls = () => Array.from(dialog.querySelectorAll<HTMLElement>('button:not([disabled]), a[href], [tabindex="0"]'))
    controls()[0]?.focus()
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') { event.preventDefault(); onClose() }
      if (event.key !== 'Tab') return
      const elements = controls()
      const first = elements[0], last = elements[elements.length - 1]
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus() }
      else if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus() }
    }
    document.addEventListener('keydown', onKey)
    return () => {
      document.removeEventListener('keydown', onKey)
      document.body.style.overflow = previousOverflow
      previousFocus?.focus()
    }
  }, [isOpen, onClose])

  if (!isOpen) return null

  const handleKasanovaClick = () => {
    window.location.href = KASANOVA_DEEPLINK
  }

  const handleBackdropClick = (e: React.MouseEvent) => {
    if (e.target === e.currentTarget) {
      onClose()
    }
  }

  return createPortal(
    <div
      className="fixed inset-0 z-50 flex items-center justify-center p-4 bg-void/90 backdrop-blur-sm animate-fade-in"
      onClick={handleBackdropClick}
    >
      <div ref={dialogRef} role="dialog" aria-modal="true" aria-labelledby={titleId} className="w-full max-w-sm max-h-[90dvh] overflow-y-auto border border-edge bg-noir rounded-2xl p-6 shadow-2xl animate-slide-up">
        <h2 id={titleId} className="font-display text-xl tracking-wide text-chalk text-center mb-6">
          Connect Wallet
        </h2>

        <div className="space-y-3">
          {/* Kasware - Disabled */}
          <div className="border border-edge bg-noir/50 rounded-lg p-4 opacity-50 cursor-not-allowed">
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full overflow-hidden bg-noir border border-edge flex items-center justify-center">
                <Image
                  src="/images/wallets/kasware.png"
                  alt="Kasware"
                  width={32}
                  height={32}
                  className="grayscale"
                />
              </div>
              <div>
                <div className="text-chalk font-medium">Kasware</div>
                <div className="text-xs text-ember">Desktop only</div>
              </div>
            </div>
          </div>

          {/* Kasanova - Enabled */}
          <button
            onClick={handleKasanovaClick}
            className="w-full border border-gold/50 bg-noir hover:bg-gold/5 rounded-lg p-4 transition-all duration-200 hover:border-gold hover:shadow-gold/20 hover:shadow-lg group"
          >
            <div className="flex items-center gap-3">
              <div className="w-10 h-10 rounded-full overflow-hidden bg-noir border border-gold/50 flex items-center justify-center group-hover:border-gold transition-colors">
                <Image
                  src="/images/wallets/kasanova.png"
                  alt="Kasanova"
                  width={32}
                  height={32}
                />
              </div>
              <div className="text-left">
                <div className="text-gold font-medium group-hover:text-gold-light transition-colors">Kasanova</div>
                <div className="text-xs text-ash">Open in app</div>
              </div>
              <svg className="w-5 h-5 text-gold/50 ml-auto group-hover:text-gold group-hover:translate-x-1 transition-all" fill="none" stroke="currentColor" viewBox="0 0 24 24">
                <path strokeLinecap="round" strokeLinejoin="round" strokeWidth={2} d="M9 5l7 7-7 7" />
              </svg>
            </div>
          </button>
        </div>

        <div className="mt-6">
          <Button variant="ghost" fullWidth onClick={onClose}>
            Cancel
          </Button>
        </div>
      </div>
    </div>,
    document.body
  )
}
