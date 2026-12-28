export interface SecretStore {
  get(key: string): Promise<string | null>
  set(key: string, value: string): Promise<void>
  delete(key: string): Promise<void>
}

export function createMemorySecretStore(): SecretStore {
  const secrets = new Map<string, string>()
  return {
    async get(key) {
      return secrets.get(key) ?? null
    },
    async set(key, value) {
      secrets.set(key, value)
    },
    async delete(key) {
      secrets.delete(key)
    },
  }
}
