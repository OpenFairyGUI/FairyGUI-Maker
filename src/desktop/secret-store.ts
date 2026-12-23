import { z } from "zod"

import {
  getMakerConfigFilePaths,
  readConfigTextWithLegacyFallback,
  writeConfigFileAtomic,
} from "../server/maker-paths"

const secretKeySchema = z.string().regex(/^[a-zA-Z0-9._-]{1,64}$/)
const storedSecretsSchema = z.record(z.string(), z.string())

export type SecretStorageBackend = {
  isAsyncEncryptionAvailable?: () => Promise<boolean>
  decryptStringAsync?: (encrypted: Buffer) => Promise<{ result: string; shouldReEncrypt?: boolean }>
  encryptStringAsync?: (plainText: string) => Promise<Buffer>
  isEncryptionAvailable?: () => boolean
  decryptString?: (encrypted: Buffer) => string
  encryptString?: (plainText: string) => Buffer
}

/**
 * Encrypts BYOK API keys using Electron safeStorage (Windows DPAPI / macOS Keychain)
 * and persists only ciphertext inside Maker's private userData directory.
 */
export class DesktopSecretStore {
  private readonly filePath: string
  private readonly legacyFilePath: string
  private secrets: Record<string, string> = {}
  private persistChain: Promise<void> = Promise.resolve()

  constructor(
    private readonly dataDir: string,
    private storage?: SecretStorageBackend,
  ) {
    const paths = getMakerConfigFilePaths(dataDir, "secrets")
    this.filePath = paths.path
    this.legacyFilePath = paths.legacyPath
  }

  private async getStorage(): Promise<SecretStorageBackend> {
    if (this.storage) return this.storage
    const electron = await import("electron")
    this.storage = electron.safeStorage
    return this.storage
  }

  private async isEncryptionAvailable(storage: SecretStorageBackend): Promise<boolean> {
    if (typeof storage.isAsyncEncryptionAvailable === "function") {
      return await storage.isAsyncEncryptionAvailable()
    }
    if (typeof storage.isEncryptionAvailable === "function") {
      return storage.isEncryptionAvailable()
    }
    return false
  }

  private async encryptPlainText(storage: SecretStorageBackend, plainText: string): Promise<Buffer> {
    if (typeof storage.encryptStringAsync === "function") {
      return await storage.encryptStringAsync(plainText)
    }
    if (typeof storage.encryptString === "function") {
      return storage.encryptString(plainText)
    }
    throw new Error("OS 凭据加密服务当前不可用，拒绝明文保存 API Key。")
  }

  private async decryptCiphertext(
    storage: SecretStorageBackend,
    encrypted: Buffer,
  ): Promise<{ result: string; shouldReEncrypt: boolean }> {
    if (typeof storage.decryptStringAsync === "function") {
      const decrypted = await storage.decryptStringAsync(encrypted)
      return {
        result: decrypted.result,
        shouldReEncrypt: Boolean(decrypted.shouldReEncrypt),
      }
    }
    if (typeof storage.decryptString === "function") {
      return {
        result: storage.decryptString(encrypted),
        shouldReEncrypt: false,
      }
    }
    throw new Error("OS 凭据加密服务当前不可用，无法解密密钥。")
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

  async get(key: string): Promise<string | null> {
    const validKey = secretKeySchema.parse(key)
    const encoded = this.secrets[validKey]
    if (!encoded) return null
    const storage = await this.getStorage()
    if (!(await this.isEncryptionAvailable(storage))) {
      throw new Error("OS 凭据加密服务当前不可用，无法解密密钥。")
    }
    const { result, shouldReEncrypt } = await this.decryptCiphertext(storage, Buffer.from(encoded, "base64"))
    if (shouldReEncrypt && this.secrets[validKey] === encoded) {
      try {
        const reEncrypted = await this.encryptPlainText(storage, result)
        if (this.secrets[validKey] === encoded) {
          this.secrets[validKey] = reEncrypted.toString("base64")
          await this.persist()
        }
      } catch {
        // Keep decrypted value; re-encryption can retry on a subsequent read.
      }
    }
    return result
  }

  async set(key: string, value: string) {
    const validKey = secretKeySchema.parse(key)
    const trimmed = value.trim()
    if (!trimmed) {
      await this.delete(validKey)
      return
    }
    const storage = await this.getStorage()
    if (!(await this.isEncryptionAvailable(storage))) {
      throw new Error("OS 凭据加密服务当前不可用，拒绝明文保存 API Key。")
    }
    const encrypted = await this.encryptPlainText(storage, trimmed)
    this.secrets[validKey] = encrypted.toString("base64")
    await this.persist()
  }

  async delete(key: string) {
    const validKey = secretKeySchema.parse(key)
    delete this.secrets[validKey]
    await this.persist()
  }

  private persist(): Promise<void> {
    const next = this.persistChain.then(() =>
      writeConfigFileAtomic(this.filePath, JSON.stringify(this.secrets, null, 2), {
        mode: 0o600,
        legacyPath: this.legacyFilePath,
      }),
    )
    this.persistChain = next.catch(() => undefined)
    return next
  }
}
