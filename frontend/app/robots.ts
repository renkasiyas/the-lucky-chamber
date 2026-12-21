import type { MetadataRoute } from 'next'
import { site, indexable } from './site'

export default function robots(): MetadataRoute.Robots {
  return {
    rules: { userAgent: '*', allow: '/', disallow: '/api/' },
    sitemap: indexable ? new URL('/sitemap.xml', site).href : undefined,
  }
}
