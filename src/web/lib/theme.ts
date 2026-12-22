import { getDesktopApi } from "@/lib/desktop-bridge"
import type { DesktopThemePreference } from "../../desktop/ipc-contract"

export type ThemePreference = DesktopThemePreference
export type ResolvedTheme = "dark" | "light"

export const THEME_STORAGE_KEY = "fairygui-maker.desktop.theme.v1"
export const THEME_PREFS_EVENT = "fairygui-maker:theme-prefs-changed"

export function isThemePreference(value: unknown): value is ThemePreference {
  return value === "dark" || value === "light" || value === "system"
}

export function loadThemePreference(): ThemePreference {
  try {
    const raw = localStorage.getItem(THEME_STORAGE_KEY)
    if (isThemePreference(raw)) return raw
  } catch {
    // Ignore storage errors.
  }
  return "dark"
}

export function resolveTheme(pref: ThemePreference, systemPrefersDark: boolean): ResolvedTheme {
  if (pref === "system") return systemPrefersDark ? "dark" : "light"
  return pref
}

export function getSystemPrefersDark(): boolean {
  if (typeof window === "undefined" || typeof window.matchMedia !== "function") return true
  return window.matchMedia("(prefers-color-scheme: dark)").matches
}

export function applyThemeToDocument(pref: ThemePreference): ResolvedTheme {
  const resolved = resolveTheme(pref, getSystemPrefersDark())
  if (typeof document !== "undefined") {
    const root = document.documentElement
    root.classList.toggle("dark", resolved === "dark")
    root.dataset.theme = resolved
    root.style.colorScheme = resolved
  }
  void getDesktopApi()?.setNativeTheme?.(pref).catch(() => undefined)
  return resolved
}

export function saveThemePreference(pref: ThemePreference): ResolvedTheme {
  try {
    localStorage.setItem(THEME_STORAGE_KEY, pref)
  } catch {
    // Ignore storage errors.
  }
  const resolved = applyThemeToDocument(pref)
  if (typeof window !== "undefined") {
    window.dispatchEvent(new Event(THEME_PREFS_EVENT))
  }
  return resolved
}

export function cycleThemePreference(current: ThemePreference): ThemePreference {
  if (current === "dark") return "light"
  if (current === "light") return "system"
  return "dark"
}

export function themePreferenceLabel(pref: ThemePreference): string {
  if (pref === "light") return "浅色"
  if (pref === "system") return "跟随系统"
  return "深色"
}

let themeInitialized = false

export function initDesktopTheme(): void {
  const initial = loadThemePreference()
  applyThemeToDocument(initial)
  if (themeInitialized || typeof window === "undefined") return
  themeInitialized = true

  if (typeof window.matchMedia === "function") {
    const media = window.matchMedia("(prefers-color-scheme: dark)")
    const handleMediaChange = () => {
      if (loadThemePreference() === "system") {
        applyThemeToDocument("system")
        window.dispatchEvent(new Event(THEME_PREFS_EVENT))
      }
    }
    media.addEventListener("change", handleMediaChange)
  }

  window.addEventListener("storage", (event) => {
    if (event.key === THEME_STORAGE_KEY) {
      applyThemeToDocument(loadThemePreference())
      window.dispatchEvent(new Event(THEME_PREFS_EVENT))
    }
  })
}
