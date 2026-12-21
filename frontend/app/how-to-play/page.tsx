import StakeExample from './StakeExample'
import { site } from '../site'

const title = 'How to play on Kaspa and check your KAS stake'
const description = 'Compare your wallet input with the combined pot, see a six-seat payout example and learn what happens if you miss a turn.'
export const metadata = {
  title, description, alternates: { canonical: '/how-to-play' },
  openGraph: { title, description, url: new URL('/how-to-play', site) },
  twitter: { title, description, card: 'summary_large_image' },
}

export default function Guide() {
  return <article className="max-w-2xl mx-auto px-5 py-8 sm:py-16 space-y-8 text-ash leading-relaxed [&_h2]:text-xl [&_h2]:font-semibold [&_h2]:text-chalk [&_h2]:mb-3 [&_a]:text-gold">
    <a href="/" className="inline-flex items-center min-h-11">← The Lucky Chamber</a>
    <header className="space-y-4">
      <h1 className="text-4xl font-semibold tracking-tight text-chalk">How to play The Lucky Chamber</h1>
      <p>Players put equal amounts of KAS into one pot on Kaspa. Take turns pulling the virtual trigger. One seat is eliminated and the survivors share the payout after fees.</p>
      <p className="border-l-2 border-gold pl-4 text-chalk">18+ only. You can lose your entire stake. Stay online until the result appears.</p>
    </header>
    <nav aria-label="Jump to a question" className="flex flex-wrap gap-x-5 border-y border-edge py-2 text-sm">
      <a className="inline-flex items-center min-h-11" href="#wallet">Wallet amounts</a>
      <a className="inline-flex items-center min-h-11" href="#start">Start time</a>
      <a className="inline-flex items-center min-h-11" href="#payouts">Payouts</a>
    </nav>
    <section><h2>How do I join a table?</h2>
      <p>Open the game in a compatible wallet such as <a className="underline" href="https://kasanova.app/dapps">Kasanova’s dApp browser</a>. Quick Match lets you choose whether bots can fill empty seats. Turn bots off to wait for people, or create a custom room and share its invite link with friends.</p>
    </section>
    <section id="wallet"><h2>Why does my wallet show 150 KAS for a 25 KAS seat?</h2>
      <p>Six stakes of 25 KAS make a 150 KAS pot. “External outputs” can show the entire pot. Look under “You sign” for the input from your wallet.</p>
      <StakeExample />
      <p>The first approval prepares the exact coin at your own address and may incur a separate network fee. The second signs your input for the shared pot. Check the network, input, destination and fees. Close the prompt if anything differs from the review.</p>
    </section>
    <section id="start"><h2>Why is everyone seated but the game hasn’t started?</h2>
      <p>Each player must finish both approvals. The table then waits for Kaspa to confirm the pot and for each browser to verify funding. The progress bar follows the network. Keep the game open. You can use Leave room while waiting before you sign. After signing, leaving can cost you your stake.</p>
    </section>
    <section id="payouts"><h2>How much do survivors receive?</h2>
      <p>For six 25 KAS stakes the closing fee is 0.04 KAS. A 5% house cut on the remaining 149.96 KAS leaves 142.462 KAS. Each of five survivors receives 28.4924 KAS, including their original stake. The eliminated seat receives zero.</p>
    </section>
    <section><h2>How do I check the result?</h2>
      <p>Use Verify fairness after the game to review the round. Follow the payout transaction link when it appears to check the outputs on Kaspa. A missed turn can cause a loss even if your connection dropped.</p>
    </section>
    <a href="/" className="inline-flex min-h-12 items-center font-semibold underline underline-offset-4">Return to the game →</a>
  </article>
}
