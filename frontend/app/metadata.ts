// ABOUTME: Global metadata exports for the Next.js app
// ABOUTME: Provides SEO, Open Graph, and Twitter Card metadata for social sharing

import type { Metadata, Viewport } from 'next'

import { site, indexable, homeTitle, description as SITE_DESCRIPTION } from './site'

const SITE_NAME = 'The Lucky Chamber'
const BASE_URL = site.href

export const metadata: Metadata = {
  title: {
    default: homeTitle,
    template: `%s | ${SITE_NAME}`,
  },
  description: SITE_DESCRIPTION,
  robots: indexable ? undefined : { index: false, follow: true },
  metadataBase: new URL(BASE_URL),
  openGraph: {
    type: 'website',
    siteName: SITE_NAME,
    title: homeTitle,
    description: SITE_DESCRIPTION,
    url: BASE_URL,
  },
  twitter: {
    card: 'summary_large_image',
    title: homeTitle,
    description: SITE_DESCRIPTION,
  },
  icons: {
    icon: '/favicon.svg',
  },
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,

}
