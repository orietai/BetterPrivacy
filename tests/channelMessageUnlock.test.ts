import { afterEach, describe, expect, it, vi } from 'vitest'
import * as kdf from '../src/crypto/kdf'
import { createKeyring } from '../src/core/keyring'
import { createSession, unlockChannelKeys, MAX_MESSAGE_KEYS } from '../src/core/session'
import { createSettingsStore } from '../src/settings'
import { encryptText } from '../src/crypto/cipher'
import { encodeWire } from '../src/crypto/wire'
import { resolveSendKey } from '../src/core/sendKey'
import type { PluginContext } from '../src/types'

const phrase = 'synthetic one phrase for the whole channel'
const channel = '123456789012345678'
const cleanups: Array<() => void> = []
afterEach(() => { cleanups.splice(0).forEach(fn => fn()); vi.restoreAllMocks(); vi.unstubAllGlobals() })

/** A message encrypted with a key that is not in the keyring (its own salt, as from another device or tag). */
async function message(label: string, secret = phrase, text = 'hello') {
  const salt = await kdf.deriveSaltFromLabel(label)
  const material = await kdf.deriveKeyMaterial(secret, salt)
  const encrypted = await encryptText(material.key, text)
  return { keyId: material.keyId, salt, content: encodeWire({ keyId: material.keyId, salt, iv: encrypted.iv, ciphertext: encrypted.ct }) }
}

async function harness(messages: Array<{ content: string }>) {
  const disk = new Map<string, any>()
  vi.stubGlobal('BdApi', {
    Data: { load: (_: string, key: string) => disk.get(key), save: (_: string, key: string, value: any) => disk.set(key, structuredClone(value)) },
    UI: { showToast: vi.fn() },
  })
  const keyring = createKeyring(), settings = createSettingsStore(), session = createSession(keyring, settings)
  const primary = await keyring.create('primary', phrase, channel)
  await session.unlock(primary, phrase)
  const getMessages = vi.fn((id: string) => ({ toArray: () => id === channel ? messages : [{ content: 'other channel' }] }))
  const focused = { channel }
  const ctx = {
    keyring, session, settings, disposers: [], forceRerender: vi.fn(),
    modules: { failed: [], SelectedChannelStore: { getChannelId: () => focused.channel }, MessageStore: { getMessages } },
  } as unknown as PluginContext
  cleanups.push(() => session.stop())
  return { ctx, keyring, session, primary, getMessages, focused, disk }
}

describe("one phrase opens every message in the channel it can open", () => {
  it("recovers and unlocks the keys of the channel's messages that the phrase opens, and only those", async () => {
    const a = await message('tag a'), b = await message('tag b')
    const other = await message('tag c', 'a different phrase')
    const tampered = await message('tag d')
    const forged = (await message('tag e', phrase, 'x')).content
    // Right key id and salt for the phrase, but a ciphertext that fails to authenticate.
    const bad = { content: tampered.content.replace(/\.[^.]+>$/, forged.slice(forged.lastIndexOf('.'))) }
    const h = await harness([{ content: 'plain text' }, { content: a.content }, { content: b.content }, { content: other.content }, bad, { content: a.content }])
    const derive = vi.spyOn(kdf, 'deriveKeyMaterial')

    expect(await unlockChannelKeys(h.ctx, channel, phrase, h.primary.id, () => true)).toBe(3)

    expect(h.getMessages).toHaveBeenCalledWith(channel)
    for (const key of [a, b]) {
      expect(h.session.isUnlocked(key.keyId)).toBe(true)
      expect(h.keyring.get(key.keyId)).toMatchObject({ salt: key.salt, scope: channel, label: `channel:${channel}` })
    }
    for (const key of [other, tampered]) {
      expect(h.session.isUnlocked(key.keyId)).toBe(false)
      expect(h.keyring.get(key.keyId)).toBeUndefined()
    }
    expect(h.ctx.forceRerender).toHaveBeenCalledTimes(2)
    // Each distinct message key is derived once to recover it (twice when it also unlocks), duplicates never.
    expect(derive.mock.calls.filter(([, salt]) => salt === a.salt)).toHaveLength(2)
    expect(derive.mock.calls.filter(([, salt]) => salt === other.salt)).toHaveLength(1)
    expect(JSON.stringify([...h.disk.values()])).not.toContain(phrase)
  })

  it.each(['implicit', 'explicit', 'none'])('keeps the %s send key and encrypt mode as they were', async kind => {
    const a = await message('send tag a'), b = await message('send tag b')
    const h = await harness([{ content: a.content }, { content: b.content }])
    const other = await h.keyring.create('second saved key', phrase, channel)
    if (kind === 'explicit') h.keyring.setActiveSendKey(channel, other.id)
    if (kind === 'implicit') h.keyring.remove(other.id)
    const sends = resolveSendKey(h.keyring, channel)?.id
    const mode = h.keyring.isEncryptModeOn(channel)
    expect(await unlockChannelKeys(h.ctx, channel, phrase, h.primary.id, () => true)).toBe(kind === 'implicit' ? 3 : 4)
    expect(h.session.isUnlocked(a.keyId) && h.session.isUnlocked(b.keyId)).toBe(true)
    expect(resolveSendKey(h.keyring, channel)?.id).toBe(sends)
    expect(sends).toBe(kind === 'implicit' ? h.primary.id : kind === 'explicit' ? other.id : undefined)
    expect(h.keyring.isEncryptModeOn(channel)).toBe(mode)
  })

  it('leaves a saved key scoped to another channel alone, as the keyring pass does', async () => {
    const a = await message('elsewhere tag')
    const h = await harness([{ content: a.content }])
    await h.keyring.recover('elsewhere', phrase, { keyId: a.keyId, salt: a.salt }, 'other-channel', async () => {})
    const derive = vi.spyOn(kdf, 'deriveKeyMaterial')
    expect(await unlockChannelKeys(h.ctx, channel, phrase, h.primary.id, () => true)).toBe(1)
    expect(h.session.isUnlocked(a.keyId)).toBe(false)
    expect(derive).not.toHaveBeenCalled()
  })

  it('repairs a saved key of this channel whose stored salt no longer matches its messages', async () => {
    const a = await message('stale tag')
    const h = await harness([{ content: a.content }])
    await h.keyring.recover('stale', phrase, { keyId: a.keyId, salt: a.salt }, channel, async () => {})
    const saved = h.keyring.get(a.keyId)!
    saved.salt = 'A'.repeat(22)
    expect(await unlockChannelKeys(h.ctx, channel, phrase, h.primary.id, () => true)).toBe(2)
    expect(h.session.isUnlocked(a.keyId)).toBe(true)
    expect(h.keyring.get(a.keyId)?.salt).toBe(a.salt)
  })

  it.each(['cancel', 'switch', 'lock'])('stops trying message keys after %s', async action => {
    const a = await message('first tag'), b = await message('second tag')
    const h = await harness([{ content: b.content }, { content: a.content }])
    let live = true
    const actual = kdf.deriveKeyMaterial
    vi.spyOn(kdf, 'deriveKeyMaterial').mockImplementation(async (value, salt) => {
      const result = await actual(value, salt)
      if (salt === a.salt) {
        if (action === 'cancel') live = false
        if (action === 'switch') h.focused.channel = 'other-channel'
        if (action === 'lock') h.session.lockAll('manual')
      }
      return result
    })
    expect(await unlockChannelKeys(h.ctx, channel, phrase, h.primary.id, () => live)).toBe(1)
    for (const key of [a, b]) expect(h.session.isUnlocked(key.keyId)).toBe(false)
    expect(h.keyring.get(b.keyId)).toBeUndefined()
  })

  it(`tries at most ${MAX_MESSAGE_KEYS} message keys per unlock`, async () => {
    const messages = []
    for (let i = 0; i < MAX_MESSAGE_KEYS + 8; i++) {
      const id = `k${String(i).padStart(7, '0')}`
      messages.push({ content: encodeWire({ keyId: id, salt: 'B'.repeat(21) + String.fromCharCode(65 + (i % 26)), iv: 'C'.repeat(16), ciphertext: 'D'.repeat(24) }) })
    }
    const h = await harness(messages)
    const derive = vi.spyOn(kdf, 'deriveKeyMaterial').mockResolvedValue({ keyId: 'mismatch', kcv: 'x', key: {} as CryptoKey } as any)
    expect(await unlockChannelKeys(h.ctx, channel, phrase, h.primary.id, () => true)).toBe(1)
    expect(derive).toHaveBeenCalledTimes(MAX_MESSAGE_KEYS)
  })

  it('works without a message store', async () => {
    const h = await harness([])
    ;(h.ctx.modules as any).MessageStore = null
    expect(await unlockChannelKeys(h.ctx, channel, phrase, h.primary.id, () => true)).toBe(1)
  })
})
