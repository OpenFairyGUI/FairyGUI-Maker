import { randomUUID } from "node:crypto"
import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises"
import path from "node:path"
import { safeStorage } from "electron"
import { z } from "zod"

const secretKeySchema = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/)
const storedSecretsSchema = z.record(z.string(), z.string())

/**
 * Encrypts BYOK API keys using Electron safeStorage (Windows DPAPI / macOS Keychain)
 * and persists only ciphertext inside Maker's private userData directory.
 */
export class DesktopSecretStore {
  private readonly filePath: string
  private secrets: Record<string, string> = {}

  constructor(private readonly dataDir: string) {
    this.filePath = path.join(dataDir, "desktop-secrets.json")
  }

  async init() {
    try {
      const raw = JSON.parse(await readFile(this.filePath, "utf-8"))
      const parsed = storedSecretsSchema.safeParse(raw)
      this.secrets = parsed.success ? parsed.data : {}
    } catch {
      this.secrets = {}
    }
  }

  has(key: string): boolean {
    const validKey = secretKeySchema.parse(key)
    return typeof this.secrets[validKey] === "string" && this.secrets[validKey]!.length > 0
  }

  get(key: string): string | null {
    const validKey = secretKeySchema.parse(key)
    const encoded = this.secrets[validKey]
    if (!encoded) return null
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("OS 凭据加密服务当前不可用，无法解密密钥。")
    }
    return safeStorage.decryptString(Buffer.from(encoded, "base64"))
  }

  async set(key: string, value: string) {
    const validKey = secretKeySchema.parse(key)
    const trimmed = value.trim()
    if (!trimmed) {
      await this.delete(validKey)
      return
    }
    if (!safeStorage.isEncryptionAvailable()) {
      throw new Error("OS 凭据加密服务当前不可用，拒绝明文保存 API Key。")
    }
    this.secrets[validKey] = safeStorage.encryptString(trimmed).toString("base64")
    await this.persist()
  }

  async delete(key: string) {
    const validKey = secretKeySchema.parse(key)
    delete this.secrets[validKey]
    await this.persist()
  }

  private async persist() {
    await mkdir(this.dataDir, { recursive: true })
    const temp = `${this.filePath}.${randomUUID()}.tmp`
    await writeFile(temp, JSON.stringify(this.secrets, null, 2), { encoding: "utf-8", mode: 0o600 })
    await rename(temp, this.filePath)
    await chmod(this.filePath, 0o600).catch(() => undefined)
  }
}
