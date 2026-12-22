import { safeStorage } from "electron"
import { z } from "zod"

import {
  getMakerConfigFilePaths,
  readConfigTextWithLegacyFallback,
  writeConfigFileAtomic,
} from "../server/maker-paths"

const secretKeySchema = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/)
const storedSecretsSchema = z.record(z.string(), z.string())

/**
 * Encrypts BYOK API keys using Electron safeStorage (Windows DPAPI / macOS Keychain)
 * and persists only ciphertext inside Maker's private userData directory.
 */
export class DesktopSecretStore {
  private readonly filePath: string
  private readonly legacyFilePath: string
  private secrets: Record<string, string> = {}

  constructor(private readonly dataDir: string) {
    const paths = getMakerConfigFilePaths(dataDir, "secrets")
    this.filePath = paths.path
    this.legacyFilePath = paths.legacyPath
  }

  async init() {
    try {
      const text = await readConfigTextWithLegacyFallback(this.filePath, this.legacyFilePath, { mode: 0o600 })
      if (!text) {
        this.secrets = {}
        return
      }
      const raw = JSON.parse(text)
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
    await writeConfigFileAtomic(this.filePath, JSON.stringify(this.secrets, null, 2), {
      mode: 0o600,
      legacyPath: this.legacyFilePath,
    })
  }
}
