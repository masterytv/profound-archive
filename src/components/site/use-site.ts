"use client"

import { useSelectedLayoutSegment } from "next/navigation"
import type { SiteId } from "@/lib/site/sites"

/**
 * True when the page being rendered comes from the /uap route tree. On
 * profoundufo.com the browser URL has no /uap prefix (the proxy rewrites it
 * on), so usePathname() can't tell; the layout segment can, on the server
 * render too.
 */
export function useIsUapRoute(): boolean {
  return useSelectedLayoutSegment() === "uap"
}

/**
 * Which site's chrome (header/footer) to show. Before the split goes live
 * (UFO_SITE_LIVE) everything keeps the combined Project Profound chrome.
 */
export function useSiteId(ufoLive: boolean): SiteId {
  const isUap = useIsUapRoute()
  return ufoLive && isUap ? "ufo" : "nde"
}
