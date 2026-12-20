// ABOUTME: Game progress remains readable and accessible at every stage.
import { describe, it, expect } from 'vitest'
import { render, screen } from '@testing-library/react'
import { StepHeader } from '../../../components/ui/StepHeader'

describe('StepHeader', () => {
  it('names all five ordered stages and marks only the current one', () => {
    const { container } = render(<StepHeader currentStep={3} />)
    expect(screen.getByRole('navigation', { name: 'Game progress' })).toBeInTheDocument()
    expect(screen.getAllByRole('listitem')).toHaveLength(5)
    for (const label of ['Connect', 'Join', 'Deposit', 'Chamber', 'Result']) expect(screen.getByText(label)).toBeInTheDocument()
    const current = container.querySelectorAll('[aria-current="step"]')
    expect(current).toHaveLength(1)
    expect(current[0].parentElement).toHaveTextContent('Deposit')
    expect(screen.getAllByLabelText('Completed')).toHaveLength(2)
  })
  it('advances the completed markers with the game', () => {
    const { rerender } = render(<StepHeader currentStep={1} />)
    expect(screen.queryAllByLabelText('Completed')).toHaveLength(0)
    rerender(<StepHeader currentStep={5} />)
    expect(screen.getAllByLabelText('Completed')).toHaveLength(4)
  })
  it('does not force a viewport wider than a phone', () => {
    const { container } = render(<StepHeader currentStep={2} className="custom" />)
    expect(container.querySelector('ol')).toHaveClass('grid-cols-5')
    expect(container.querySelector('[class*="min-w-[400px]"]')).toBeNull()
    expect(screen.getByRole('navigation')).toHaveClass('custom')
  })
})
