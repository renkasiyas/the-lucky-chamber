export const site = new URL(process.env.NEXT_PUBLIC_BASE_URL || process.env.NEXT_PUBLIC_API_URL || 'https://theluckychamber.com')
export const indexable = site.hostname === 'theluckychamber.com' && process.env.NEXT_PUBLIC_NETWORK === 'mainnet'
export const homeTitle = 'The Lucky Chamber | Multiplayer Russian Roulette on Kaspa'
export const description = 'Learn how KAS stakes, wallet approvals and payouts work in The Lucky Chamber. Join a quick match with optional bots or invite friends to a private table.'
