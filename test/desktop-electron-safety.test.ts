import assert from "node:assert/strict"
import { mkdtemp, readFile, rm } from "node:fs/promises"
import os from "node:os"
import { join } from "node:path"
import test from "node:test"

import { DesktopSecretStore, type SecretStorageBackend } from "../src/desktop/secret-store"
import {
  canSendToFrame,
  canSendToWebContents,
  safeSendToIpcTarget,
  safeSendToWebContents,
  safeSendToWindow,
} from "../src/desktop/webcontents-safe"

test("DesktopSecretStore uses Electron async safeStorage APIs and re-encrypts when requested", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-secret-store-"))
  try {
    let version = 1
    let syncCalled = false
    let encryptCalls = 0
    let decryptCalls = 0
    let availabilityCalls = 0

    const storage: SecretStorageBackend = {
      isEncryptionAvailable() {
        syncCalled = true
        return true
      },
      encryptString() {
        syncCalled = true
        throw new Error("deprecated sync encryptString must not be called")
      },
      decryptString() {
        syncCalled = true
        throw new Error("deprecated sync decryptString must not be called")
      },
      async isAsyncEncryptionAvailable() {
        availabilityCalls += 1
        return true
      },
      async encryptStringAsync(plainText: string) {
        encryptCalls += 1
        return Buffer.from(`v${version}:${plainText}`, "utf-8")
      },
      async decryptStringAsync(encrypted: Buffer) {
        decryptCalls += 1
        const decoded = encrypted.toString("utf-8")
        const sep = decoded.indexOf(":")
        assert.notEqual(sep, -1)
        const tag = decoded.slice(0, sep)
        const plain = decoded.slice(sep + 1)
        return {
          result: plain,
          shouldReEncrypt: tag !== `v${version}`,
        }
      },
    }

    const store = new DesktopSecretStore(tempRoot, storage)
    await store.init()
    assert.equal(store.has("host.mcpToken"), false)
    assert.equal(await store.get("host.mcpToken"), null)

    await store.set("host.mcpToken", "  secret-token-value  ")
    assert.equal(store.has("host.mcpToken"), true)
    assert.equal(encryptCalls, 1)

    const reloaded = new DesktopSecretStore(tempRoot, storage)
    await reloaded.init()
    assert.equal(await reloaded.get("host.mcpToken"), "secret-token-value")
    assert.equal(decryptCalls, 1)
    assert.equal(encryptCalls, 1)

    // Simulate OS key rotation where decryptStringAsync asks for re-encryption.
    version = 2
    assert.equal(await reloaded.get("host.mcpToken"), "secret-token-value")
    assert.equal(encryptCalls, 2)

    // Subsequent read should use the re-encrypted v2 ciphertext and not re-encrypt again.
    const reloadedAfterRotation = new DesktopSecretStore(tempRoot, storage)
    await reloadedAfterRotation.init()
    assert.equal(await reloadedAfterRotation.get("host.mcpToken"), "secret-token-value")
    assert.equal(encryptCalls, 2)

    // Blank value deletes the secret.
    await reloadedAfterRotation.set("host.mcpToken", "   ")
    assert.equal(reloadedAfterRotation.has("host.mcpToken"), false)
    assert.equal(await reloadedAfterRotation.get("host.mcpToken"), null)

    assert.equal(syncCalled, false, "Deprecated sync safeStorage methods must never be invoked")
    assert.ok(availabilityCalls >= 4)
  } finally {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("DesktopSecretStore rejects get/set cleanly when async OS encryption is unavailable", async () => {
  const tempRoot = await mkdtemp(join(os.tmpdir(), "fairygui-secret-unavail-"))
  try {
    let available = true
    const storage: SecretStorageBackend = {
      async isAsyncEncryptionAvailable() {
        return available
      },
      async encryptStringAsync(plainText: string) {
        return Buffer.from(plainText, "utf-8")
      },
      async decryptStringAsync(encrypted: Buffer) {
        return { result: encrypted.toString("utf-8"), shouldReEncrypt: false }
      },
    }

    const store = new DesktopSecretStore(tempRoot, storage)
    await store.init()
    await store.set("byok.openai.apiKey", "sk-test-123")

    available = false
    await assert.rejects(() => store.get("byok.openai.apiKey"), /不可用/)
    await assert.rejects(() => store.set("byok.anthropic.apiKey", "sk-ant-123"), /拒绝明文保存/)
  } finally {
    await rm(tempRoot, { recursive: true, force: true, maxRetries: 5 })
  }
})

test("webcontents-safe skips disposed, detached, crashed, and destroyed targets without throwing", () => {
  const sent: Array<{ channel: string; args: unknown[] }> = []

  const liveFrame = { isDestroyed: () => false, detached: false }
  const disposedFrame = { isDestroyed: () => true, detached: false }
  const detachedFrame = { isDestroyed: () => false, detached: true }
  const throwingFrame = {
    isDestroyed() {
      throw new Error("Render frame was disposed before WebFrameMain could be accessed")
    },
  }

  assert.equal(canSendToFrame(null), false)
  assert.equal(canSendToFrame(liveFrame), true)
  assert.equal(canSendToFrame(disposedFrame), false)
  assert.equal(canSendToFrame(detachedFrame), false)
  assert.equal(canSendToFrame(throwingFrame), false)

  const makeWc = (opts: {
    destroyed?: boolean
    crashed?: boolean
    mainFrame?: typeof liveFrame | typeof disposedFrame | typeof detachedFrame | typeof throwingFrame | null
    throwOnMainFrame?: boolean
  }) => ({
    isDestroyed: () => Boolean(opts.destroyed),
    isCrashed: () => Boolean(opts.crashed),
    get mainFrame() {
      if (opts.throwOnMainFrame) {
        throw new Error("Render frame was disposed before WebFrameMain could be accessed")
      }
      return opts.mainFrame === undefined ? liveFrame : opts.mainFrame
    },
    send(channel: string, ...args: unknown[]) {
      sent.push({ channel, args })
    },
  })

  // Live window & IPC target succeed.
  const liveWc = makeWc({})
  assert.equal(canSendToWebContents(liveWc), true)
  assert.equal(safeSendToWindow({ isDestroyed: () => false, webContents: liveWc }, "maker:window-state", { isFocused: true }), true)
  assert.equal(safeSendToIpcTarget(liveWc, liveFrame, "maker:agent-event", { type: "turn-start" }), true)
  assert.equal(sent.length, 2)

  // Every unsafe teardown/disposal state must be skipped cleanly without invoking send().
  assert.equal(safeSendToWindow({ isDestroyed: () => true, webContents: liveWc }, "maker:window-state", {}), false)
  assert.equal(safeSendToWebContents(makeWc({ destroyed: true }), "ch"), false)
  assert.equal(safeSendToWebContents(makeWc({ crashed: true }), "ch"), false)
  assert.equal(safeSendToWebContents(makeWc({ mainFrame: null }), "ch"), false)
  assert.equal(safeSendToWebContents(makeWc({ mainFrame: disposedFrame }), "ch"), false)
  assert.equal(safeSendToWebContents(makeWc({ mainFrame: detachedFrame }), "ch"), false)
  assert.equal(safeSendToWebContents(makeWc({ mainFrame: throwingFrame }), "ch"), false)
  assert.equal(safeSendToWebContents(makeWc({ throwOnMainFrame: true }), "ch"), false)
  assert.equal(safeSendToIpcTarget(liveWc, null, "maker:agent-event", {}), false)
  assert.equal(safeSendToIpcTarget(liveWc, disposedFrame, "maker:agent-event", {}), false)
  assert.equal(safeSendToIpcTarget(liveWc, detachedFrame, "maker:agent-event", {}), false)
  assert.equal(sent.length, 2)
})

test("desktop main process avoids direct unguarded webContents.send calls", async () => {
  const mainSource = await readFile(join(process.cwd(), "src", "desktop", "main.ts"), "utf-8")
  assert.equal(mainSource.includes("webContents.send("), false, "main.ts must route webContents.send through webcontents-safe helpers")
  assert.equal(mainSource.includes("event.sender.send("), false, "main.ts must route event.sender.send through webcontents-safe helpers")
})
