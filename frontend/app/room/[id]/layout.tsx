import type { Metadata } from 'next'

export const metadata: Metadata = {
  title: 'Game room',
  description: 'Open your invitation to view the table and entry amount.',
  robots: { index: false, follow: false },
  openGraph: { title: 'Join a table | The Lucky Chamber', description: 'Open the room to review the entry amount.' },
}

export default function RoomLayout({ children }: { children: React.ReactNode }) {
  return children
}
