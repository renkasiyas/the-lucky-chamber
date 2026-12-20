// ABOUTME: Responsive five-step progress through a game, without horizontal scrolling.
'use client'

interface StepHeaderProps { currentStep: number; className?: string }
const steps = ['Connect', 'Join', 'Deposit', 'Chamber', 'Result']

export function StepHeader({ currentStep, className = '' }: StepHeaderProps) {
  return (
    <nav aria-label="Game progress" className={`w-full py-3 ${className}`}>
      <ol className="grid grid-cols-5 gap-1">
        {steps.map((label, index) => {
          const completed = index + 1 < currentStep
          const current = index + 1 === currentStep
          return (
            <li key={label} className="flex min-w-0 flex-col items-center gap-2">
              <div aria-current={current ? 'step' : undefined} className={`w-8 h-8 rounded-full flex items-center justify-center text-xs font-medium border ${current ? 'bg-gold text-void border-gold' : completed ? 'text-alive-light border-alive-light/40 bg-alive/10' : 'text-ember border-edge bg-smoke'}`}>
                {completed ? <span aria-label="Completed">✓</span> : index + 1}
              </div>
              <span className={`text-[11px] sm:text-xs ${current ? 'text-gold font-medium' : completed ? 'text-alive-light' : 'text-ember'}`}>{label}</span>
            </li>
          )
        })}
      </ol>
    </nav>
  )
}
