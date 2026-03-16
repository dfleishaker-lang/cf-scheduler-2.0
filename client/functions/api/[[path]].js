/**
 * Cloudflare Pages Function — proxies all /api/* requests to the Worker.
 * Uses a Service Binding (env.WORKER) when available, falls back to fetch.
 */
export async function onRequest(context) {
  try {
    const url = new URL(context.request.url);
    const isBodyless = ['GET', 'HEAD'].includes(context.request.method);

    // Prefer Service Binding (zero-latency, same-datacenter)
    if (context.env.WORKER) {
      const workerUrl = `https://smart-meeting-scheduler.askit-infra-staging.workers.dev${url.pathname}${url.search}`;
      const req = new Request(workerUrl, {
        method:  context.request.method,
        headers: context.request.headers,
        body:    isBodyless ? undefined : context.request.body,
        duplex:  isBodyless ? undefined : 'half',
      });
      return await context.env.WORKER.fetch(req);
    }

    // Fallback: plain fetch
    const workerUrl = `https://smart-meeting-scheduler.askit-infra-staging.workers.dev${url.pathname}${url.search}`;
    return await fetch(workerUrl, {
      method:  context.request.method,
      headers: context.request.headers,
      body:    isBodyless ? undefined : context.request.body,
      duplex:  isBodyless ? undefined : 'half',
    });
  } catch (err) {
    console.error('[Pages proxy] 502:', err.message);
    return new Response(JSON.stringify({ error: 'Service temporarily unavailable. Please try again.' }), {
      status: 502,
      headers: { 'Content-Type': 'application/json' },
    });
  }
}
