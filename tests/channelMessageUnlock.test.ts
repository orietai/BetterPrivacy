import { afterEach, describe, expect, it, vi } from 'vitest'
import * as kdf from '../src/crypto/kdf'
import { createKeyring } from '../src/core/keyring'
import { createSession, unlockChannelMessages, MAX_MESSAGE_KEYS } from '../src/core/session'
import { createSettingsStore } from '../src/settings'
import { encryptText } from '../src/crypto/cipher'
import { encodeWire } from '../src/crypto/wire'
import { resolveSendKey } from '../src/core/sendKey'
import { openRecoverKeyModal } from '../src/ui/UnlockModal'
import type { PluginContext } from '../src/types'

const phrase = 'synthetic one phrase for the whole channel'
const channel = '123456789012345678'
const cleanups: Array<() => void> = []
afterEach(() => { cleanups.splice(0).forEach(fn => fn()); vi.restoreAllMocks(); vi.unstubAllGlobals() })

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(r => { resolve = r })
  return { promise, resolve }
}

/** A message encrypted with a key that is not in the keyring (its own salt, as from another device or tag). */
async function message(label: string, secret = phrase, text = 'hello') {
  const salt = await kdf.deriveSaltFromLabel(label)
  const material = await kdf.deriveKeyMaterial(secret, salt)
  const sealed = async (body: string) => {
    const encrypted = await encryptText(material.key, body)
    return encodeWire({ keyId: material.keyId, salt, iv: encrypted.iv, ciphertext: encrypted.ct })
  }
  const content = await sealed(text)
  // Same public key id and salt, but a ciphertext that fails to authenticate.
  const forged = content.replace(/\.[A-Za-z0-9_-]+>$/, `.${'A'.repeat(40)}>`)
  return { keyId: material.keyId, salt, content, forged, sealed }
}

async function harness(messages: Array<{ content: string }>) {
  const disk = new Map<string, any>()
  let modal: any
  const toasts = vi.fn()
  vi.stubGlobal('BdApi', {
    Data: { load: (_: string, key: string) => disk.get(key), save: (_: string, key: string, value: any) => disk.set(key, structuredClone(value)) },
    UI: { showToast: toasts, showConfirmationModal: (_: string, content: any, options: any) => { modal = { content, options }; return 'modal' } },
    React: { createElement: (type: any, props: any, ...children: any[]) => ({ type, props: { ...props, children } }) },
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
  cleanups.push(() => { ctx.disposers.forEach(fn => fn()); session.stop() })
  const run = () => unlockChannelMessages(ctx, channel, phrase, primary.id)
  return { ctx, keyring, session, primary, getMessages, focused, disk, toasts, run, modal: () => modal }
}

describe('one phrase opens every loaded message in the channel it can open', () => {
  it("recovers and unlocks the keys of the channel's messages that the phrase opens, and only those", async () => {
    const a = await message('tag a'), b = await message('tag b')
    const other = await message('tag c', 'a different phrase')
    const forged = await message('tag d')
    const h = await harness([{ content: 'plain text' }, { content: a.content }, { content: b.content }, { content: other.content }, { content: forged.forged }, { content: a.content }])
    const derive = vi.spyOn(kdf, 'deriveKeyMaterial')

    expect(await h.run()).toBe(2)

    expect(h.getMessages).toHaveBeenCalledWith(channel)
    for (const key of [a, b]) {
      expect(h.session.isUnlocked(key.keyId)).toBe(true)
      expect(h.keyring.get(key.keyId)).toMatchObject({ salt: key.salt, scope: channel, label: `channel:${channel}` })
    }
    for (const key of [other, forged]) {
      expect(h.session.isUnlocked(key.keyId)).toBe(false)
      expect(h.keyring.get(key.keyId)).toBeUndefined()
    }
    expect(h.ctx.forceRerender).toHaveBeenCalledTimes(2)
    // Each distinct message key is derived once to recover it (twice when it also unlocks), duplicates never.
    expect(derive.mock.calls.filter(([, salt]) => salt === a.salt)).toHaveLength(2)
    expect(derive.mock.calls.filter(([, salt]) => salt === other.salt)).toHaveLength(1)
    expect(derive.mock.calls.filter(([, salt]) => salt === h.primary.salt)).toHaveLength(0)
    expect(JSON.stringify([...h.disk.values()])).not.toContain(phrase)
  })

  it("a damaged or forged newest message cannot keep the key's older messages locked", async () => {
    const a = await message('tag with a forged newest message')
    const older = await a.sealed('older, intact')
    const h = await harness([{ content: older }, { content: a.forged }, { content: a.forged.replace('AAAA', 'BBBB') }])
    const derive = vi.spyOn(kdf, 'deriveKeyMaterial')
    expect(await h.run()).toBe(1)
    expect(h.session.isUnlocked(a.keyId)).toBe(true)
    expect(derive.mock.calls.filter(([, salt]) => salt === a.salt)).toHaveLength(2)
  })

  it.each(['implicit', 'explicit', 'none'])('keeps the %s send key and encrypt mode as they were', async kind => {
    const a = await message('send tag a'), b = await message('send tag b')
    const h = await harness([{ content: a.content }, { content: b.content }])
    const other = await h.keyring.create('second saved key', phrase, channel)
    if (kind === 'explicit') h.keyring.setActiveSendKey(channel, other.id)
    if (kind === 'implicit') h.keyring.remove(other.id)
    const sends = resolveSendKey(h.keyring, channel)?.id
    const mode = h.keyring.isEncryptModeOn(channel)
    expect(await h.run()).toBe(2)
    expect(resolveSendKey(h.keyring, channel)?.id).toBe(sends)
    expect(sends).toBe(kind === 'implicit' ? h.primary.id : kind === 'explicit' ? other.id : undefined)
    expect(h.keyring.isEncryptModeOn(channel)).toBe(mode)
  })

  it('leaves saved keys alone: those scoped elsewhere, and this channel\'s keys the keyring pass already tried', async () => {
    const elsewhere = await message('elsewhere tag'), tried = await message('tried tag', 'another phrase')
    const h = await harness([{ content: elsewhere.content }, { content: tried.content }])
    await h.keyring.recover('elsewhere', phrase, { keyId: elsewhere.keyId, salt: elsewhere.salt }, 'other-channel', async () => {})
    await h.keyring.recover('tried', 'another phrase', { keyId: tried.keyId, salt: tried.salt }, channel, async () => {})
    const derive = vi.spyOn(kdf, 'deriveKeyMaterial')
    expect(await h.run()).toBe(0)
    expect(h.session.isUnlocked(elsewhere.keyId)).toBe(false)
    expect(derive).not.toHaveBeenCalled()
  })

  it('repairs a saved key of this channel whose stored salt no longer matches its messages', async () => {
    const a = await message('stale tag')
    const h = await harness([{ content: a.content }])
    await h.keyring.recover('stale', phrase, { keyId: a.keyId, salt: a.salt }, channel, async () => {})
    h.keyring.get(a.keyId)!.salt = 'A'.repeat(22)
    expect(await h.run()).toBe(1)
    expect(h.session.isUnlocked(a.keyId)).toBe(true)
    expect(h.keyring.get(a.keyId)?.salt).toBe(a.salt)
  })

  it.each(['stop', 'switch', 'lock', 'primary'])('stops trying message keys after %s', async action => {
    const a = await message('first tag'), b = await message('second tag')
    const h = await harness([{ content: b.content }, { content: a.content }])
    const actual = kdf.deriveKeyMaterial
    vi.spyOn(kdf, 'deriveKeyMaterial').mockImplementation(async (value, salt) => {
      const result = await actual(value, salt)
      if (salt === a.salt) {
        if (action === 'stop') { (h.ctx as any).stopped = true; h.session.stop() }
        if (action === 'switch') h.focused.channel = 'other-channel'
        if (action === 'lock') h.session.lockAll('manual')
        if (action === 'primary') h.session.lockKey(h.primary.id)
      }
      return result
    })
    expect(await h.run()).toBe(0)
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
    expect(await h.run()).toBe(0)
    expect(derive).toHaveBeenCalledTimes(MAX_MESSAGE_KEYS)
  })

  it('works without a message store', async () => {
    const h = await harness([])
    ;(h.ctx.modules as any).MessageStore = null
    expect(await h.run()).toBe(0)
  })

  it('the dialog settles without waiting for the message keys, which open in the background', async () => {
    const clicked = await message('clicked tag'), later = await message('background tag')
    const h = await harness([{ content: clicked.content }, { content: later.content }])
    const actual = kdf.deriveKeyMaterial
    const gate = deferred()
    vi.spyOn(kdf, 'deriveKeyMaterial').mockImplementation(async (value, salt) => {
      if (salt === later.salt) await gate.promise
      return actual(value, salt)
    })
    const parts = { keyId: clicked.keyId, salt: clicked.salt }
    const done = openRecoverKeyModal(h.ctx, parts, channel, async () => {})
    h.modal().content.props.passRef.value = phrase
    h.modal().options.onConfirm()
    expect(await done).toBe(true)
    expect(h.session.isUnlocked(clicked.keyId)).toBe(true)
    expect(h.session.isUnlocked(later.keyId)).toBe(false)
    gate.resolve()
    await vi.waitFor(() => expect(h.session.isUnlocked(later.keyId)).toBe(true))
    await vi.waitFor(() => expect(h.toasts.mock.calls.map(call => String(call[0])).join(' ')).toContain('1 more key'))
  })
})
