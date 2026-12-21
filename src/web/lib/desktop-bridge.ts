import type { MakerDesktopApi } from "../../desktop/ipc-contract"

declare global {
  interface Window {
    makerDesktop?: MakerDesktopApi
  }
}

export function getDesktopApi(): MakerDesktopApi | null {
  if (typeof window === "undefined") return null
  return window.makerDesktop?.isDesktop ? window.makerDesktop : null
}

export function isDesktopApp(): boolean {
  return getDesktopApi() !== null
}
