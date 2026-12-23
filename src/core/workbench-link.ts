/**
 * 1ACP Workbench task link. The gateway serves the UI at `/workbench/ui/` and routes a job with the hash
 * `#acp/tasks/<jobId>` (`workbench-ui` routing). `/workbench?job=` is not a route and returns 404.
 *
 * Only an http(s) base is returned. The base's query and fragment are dropped, and trailing slashes on its path
 * are trimmed, so `http://host/` and `http://host` both become `http://host/workbench/ui/#acp/tasks/...`.
 */
export function workbenchTaskHref(base: string | undefined, jobId: string | undefined): string | undefined {
  if (!base?.trim() || !jobId?.trim()) return undefined
  let url: URL
  try { url = new URL(base.trim()) } catch { return undefined }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return undefined
  const path = url.pathname.replace(/\/+$/, '')
  return `${url.origin}${path}/workbench/ui/#acp/tasks/${encodeURIComponent(jobId)}`
}
