import { useEffect, useMemo, useRef } from 'react'

/** Each request supersedes the last one. Check signal.aborted after parsing too:
 * aborting fetch alone cannot prevent an already-resolved promise committing. */
export function useRequest() {
  const active = useRef<AbortController | null>(null)
  const request = useMemo(() => ({
    start() {
      active.current?.abort()
      active.current = new AbortController()
      return active.current.signal
    },
    cancel() { active.current?.abort() },
  }), [])
  useEffect(() => request.cancel, [request])
  return request
}
