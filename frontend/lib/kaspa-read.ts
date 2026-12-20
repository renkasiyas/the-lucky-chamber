// ABOUTME: Independent public-network reads; one transient retry, with no fallback to game-server data.
const UNAVAILABLE = 'Could not check the pot deadlines with the Kaspa network. Nothing was signed. Try again.'

export async function readIndependentDaaScore(baseUrl: string): Promise<number> {
  for (let attempt = 0; attempt < 2; attempt++) {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 8000)
    let retry = false
    let waitMs = 300
    try {
      const response = await fetch(`${baseUrl}/info/blockdag`, { cache: 'no-store', signal: controller.signal })
      if (response.ok) {
        const score = Number((await response.json()).virtualDaaScore)
        if (!Number.isSafeInteger(score) || score <= 0) throw new Error(UNAVAILABLE)
        return score
      }
      retry = response.status === 408 || response.status === 429 || response.status >= 500
      const retryAfter = response.headers?.get('retry-after')
      if (retryAfter) {
        const seconds = Number(retryAfter)
        const delay = Number.isFinite(seconds) ? seconds * 1000 : Date.parse(retryAfter) - Date.now()
        if (!Number.isFinite(delay) || delay > 2000) retry = false
        else waitMs = Math.max(waitMs, delay)
      }
    } catch (error) {
      // Invalid data stays a refusal. A lost connection may be tried once more.
      retry = error instanceof TypeError || (error instanceof Error && (error.name === 'AbortError' || error.name === 'TimeoutError'))
    } finally { clearTimeout(timer) }
    if (!retry || attempt === 1) throw new Error(UNAVAILABLE)
    await new Promise(resolve => setTimeout(resolve, waitMs))
  }
  throw new Error(UNAVAILABLE)
}
