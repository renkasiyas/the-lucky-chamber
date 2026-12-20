// ABOUTME: Reusable button component with variants and loading state
// ABOUTME: Supports primary, secondary, danger, ghost variants with accessible focus states

'use client'

import { forwardRef, ButtonHTMLAttributes } from 'react'
import { useSound } from '../../hooks/useSound'

type ButtonVariant = 'primary' | 'secondary' | 'danger' | 'ghost'
type ButtonSize = 'sm' | 'md' | 'lg'

interface ButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: ButtonVariant
  size?: ButtonSize
  loading?: boolean
  fullWidth?: boolean
}

const variantStyles: Record<ButtonVariant, string> = {
  primary: `
    bg-gradient-to-r from-gold to-gold-dark text-void font-semibold
    hover:from-gold-light hover:to-gold
    shadow-sm hover:brightness-110
    disabled:from-gold/40 disabled:to-gold-dark/40 disabled:cursor-not-allowed disabled:shadow-none
  `,
  secondary: `
    bg-transparent border-2 border-edge text-chalk
    hover:border-gold/50 hover:text-gold hover:bg-gold/5
    disabled:opacity-50 disabled:cursor-not-allowed disabled:hover:border-edge disabled:hover:text-chalk disabled:hover:bg-transparent
  `,
  danger: `
    bg-gradient-to-r from-blood to-blood-light text-chalk font-semibold
    hover:from-blood-light hover:to-blood
    shadow-sm hover:brightness-110
    disabled:from-blood/40 disabled:to-blood/40 disabled:cursor-not-allowed disabled:shadow-none
  `,
  ghost: `
    bg-transparent text-ash
    hover:text-chalk hover:bg-steel/50
    disabled:opacity-50 disabled:cursor-not-allowed
  `,
}

const sizeStyles: Record<ButtonSize, string> = {
  sm: 'min-h-11 px-3 py-2 text-sm rounded-lg gap-1.5',
  md: 'min-h-12 px-5 py-3 text-base rounded-lg gap-2',
  lg: 'min-h-13 px-7 py-3.5 text-lg rounded-xl gap-2.5',
}

export const Button = forwardRef<HTMLButtonElement, ButtonProps>(
  (
    {
      variant = 'primary',
      size = 'md',
      loading = false,
      fullWidth = false,
      disabled,
      children,
      className = '',
      onClick,
      ...props
    },
    ref
  ) => {
    const { play } = useSound()
    const isDisabled = disabled || loading

    const handleClick = (e: React.MouseEvent<HTMLButtonElement>) => {
      play('click')
      onClick?.(e)
    }

    return (
      <button
        ref={ref}
        disabled={isDisabled}
        onClick={handleClick}
        className={`
          inline-flex items-center justify-center
          transition-[background-color,border-color,color,box-shadow,transform] duration-150 ease-out
          focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-gold focus-visible:ring-offset-2 focus-visible:ring-offset-void
          active:scale-[0.98]
          ${variantStyles[variant]}
          ${sizeStyles[size]}
          ${fullWidth ? 'w-full' : ''}
          ${className}
        `.trim().replace(/\s+/g, ' ')}
        {...props}
      >
        {loading && (
          <svg
            className="animate-spin h-4 w-4"
            xmlns="http://www.w3.org/2000/svg"
            fill="none"
            viewBox="0 0 24 24"
            aria-hidden="true"
          >
            <circle
              className="opacity-25"
              cx="12"
              cy="12"
              r="10"
              stroke="currentColor"
              strokeWidth="4"
            />
            <path
              className="opacity-75"
              fill="currentColor"
              d="M4 12a8 8 0 018-8V0C5.373 0 0 5.373 0 12h4zm2 5.291A7.962 7.962 0 014 12H0c0 3.042 1.135 5.824 3 7.938l3-2.647z"
            />
          </svg>
        )}
        {children}
      </button>
    )
  }
)

Button.displayName = 'Button'
