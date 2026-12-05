import { useEffect, useState } from 'react'

/**
 * True once the window `load` event has fired. Media that mounts before then holds the event back
 * (a video delays it until its first frame), so the feed waits for it before mounting videos.
 */
export function usePageLoaded(): boolean {
  const [loaded, setLoaded] = useState(false)
  useEffect(() => {
    if (document.readyState === 'complete') {
      setLoaded(true)
      return
    }
    const onLoad = () => setLoaded(true)
    window.addEventListener('load', onLoad, { once: true })
    return () => window.removeEventListener('load', onLoad)
  }, [])
  return loaded
}
