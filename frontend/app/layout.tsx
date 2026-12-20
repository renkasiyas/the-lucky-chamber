// ABOUTME: Root layout component for the Next.js app
// ABOUTME: Server component that provides HTML structure, global styles, Inter font, and metadata

import './globals.css'
import { ClientLayout } from './ClientLayout'

export { metadata, viewport } from './metadata'

export default function RootLayout({
  children,
}: Readonly<{
  children: React.ReactNode
}>) {
  return (
    <html lang="en">
      <body className="antialiased min-h-screen flex flex-col">
        <ClientLayout>{children}</ClientLayout>
      </body>
    </html>
  )
}
