export type SendableFrameLike = {
  isDestroyed(): boolean
  detached?: boolean
}

export type SendableWebContentsLike = {
  isDestroyed(): boolean
  isCrashed?: () => boolean
  mainFrame?: SendableFrameLike | null
  send(channel: string, ...args: unknown[]): void
}

export type SendableWindowLike = {
  isDestroyed(): boolean
  webContents?: SendableWebContentsLike | null
}

/**
 * Checks whether a WebFrameMain is still alive and attached so Electron does not
 * emit "Render frame was disposed before WebFrameMain could be accessed".
 */
export function canSendToFrame(frame: SendableFrameLike | null | undefined): frame is SendableFrameLike {
  if (!frame) return false
  try {
    if (frame.isDestroyed()) return false
    if (frame.detached) return false
    return true
  } catch {
    return false
  }
}

export function canSendToWebContents(
  webContents: SendableWebContentsLike | null | undefined,
): webContents is SendableWebContentsLike {
  if (!webContents) return false
  try {
    if (webContents.isDestroyed()) return false
    if (typeof webContents.isCrashed === "function" && webContents.isCrashed()) return false
    return canSendToFrame(webContents.mainFrame)
  } catch {
    return false
  }
}

export function safeSendToWebContents(
  webContents: SendableWebContentsLike | null | undefined,
  channel: string,
  ...args: unknown[]
): boolean {
  if (!canSendToWebContents(webContents)) return false
  try {
    webContents.send(channel, ...args)
    return true
  } catch {
    return false
  }
}

export function safeSendToWindow(
  win: SendableWindowLike | null | undefined,
  channel: string,
  ...args: unknown[]
): boolean {
  if (!win) return false
  try {
    if (win.isDestroyed()) return false
    return safeSendToWebContents(win.webContents, channel, ...args)
  } catch {
    return false
  }
}

export function safeSendToIpcTarget(
  sender: SendableWebContentsLike | null | undefined,
  senderFrame: SendableFrameLike | null | undefined,
  channel: string,
  ...args: unknown[]
): boolean {
  if (senderFrame !== undefined && !canSendToFrame(senderFrame)) return false
  return safeSendToWebContents(sender, channel, ...args)
}
