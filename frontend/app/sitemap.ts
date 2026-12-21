import type { MetadataRoute } from 'next'
import { site, indexable } from './site'

export default function sitemap(): MetadataRoute.Sitemap {
  return indexable ? ['/', '/how-to-play'].map(path => ({ url: new URL(path, site).href })) : []
}
