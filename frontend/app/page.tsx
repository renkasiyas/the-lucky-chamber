import HomeScreen from './HomeScreen'
import { site, description } from './site'

export const metadata = { alternates: { canonical: '/' } }

export default function Home() {
  const game = {
    '@context': 'https://schema.org', '@type': 'VideoGame', name: 'The Lucky Chamber',
    url: site.href, description, gamePlatform: 'Web browser', inLanguage: 'en',
    playMode: 'https://schema.org/MultiPlayer', contentRating: '18+',
    creator: { '@type': 'Organization', name: 'Kasanova Wallet', url: 'https://kasanova.app/' },
  }
  return <>
    <script type="application/ld+json" dangerouslySetInnerHTML={{ __html: JSON.stringify(game).replace(/</g, '\\u003c') }} />
    <HomeScreen />
  </>
}
