// Catch-all proxy: every request that is not a static asset goes to the
// OpenAlgo backend, so the browser only ever sees this one origin and the
// session cookie, CSRF check and Socket.IO keep working unchanged.

interface Env {
  BACKEND_ORIGIN: string
  ORIGIN_SECRET: string
}

export const onRequest: PagesFunction<Env> = async ({ request, env }) => {
  if (!env.BACKEND_ORIGIN || !env.ORIGIN_SECRET) {
    return new Response('The server address is not configured on this deployment.', { status: 503 })
  }

  const incoming = new URL(request.url)
  const target = new URL(incoming.pathname + incoming.search, env.BACKEND_ORIGIN)

  const headers = new Headers(request.headers)
  headers.set('X-Origin-Auth', env.ORIGIN_SECRET)
  headers.set('X-Forwarded-Host', incoming.host)
  headers.set('X-Forwarded-Proto', 'https')
  // nginx turns this into the client address OpenAlgo logs and rate-limits on.
  headers.set('X-OA-Client-IP', request.headers.get('CF-Connecting-IP') ?? '')

  // WebSocket upgrades pass straight through with the original request.
  return fetch(new Request(target.toString(), new Request(request, { headers, redirect: 'manual' })))
}
