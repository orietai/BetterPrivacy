/**
 * BetterPrivacy — in-memory session of unlocked keys (spec §7).
 *
 * Holds derived CryptoKeys in memory ONLY. Implements lockdown relocking on
 * channel switch and the inactivity-timeout sweep. Nothing here ever touches
 * BdApi.Data.
 */

import { PLUGIN_NAME, type KeyEntry, type Keyring, type PluginContext, type RelockReason, type Session, type SettingsStore, type WireParts } from '../types'
import { deriveKeyMaterial } from '../crypto/kdf'
import { decryptText } from '../crypto/cipher'
import { parseWire } from '../crypto/wire'
import { resolveSendKey } from './sendKey'
import { channelKeyLabel } from '../ui/labels'
import { t } from '../i18n'

const SWEEP_INTERVAL_MS = 60_000

/** Most distinct message keys one unlock tries beyond the keyring: each costs one or two PBKDF2 derivations. */
export const MAX_MESSAGE_KEYS = 32
/** Messages per key tried to authenticate it, newest first: one bad or forged message cannot keep a key locked. */
export const MAX_MESSAGES_PER_KEY = 8

interface MessageKey { keyId: string; salt: string; envelopes: WireParts[] }

/** Keys (key id and salt) used by the channel's loaded messages, newest first, with their newest envelopes. */
function channelMessageKeys(ctx: PluginContext, channelId: string): MessageKey[] {
  let messages: unknown[] = []
  try {
    const list = ctx.modules.MessageStore?.getMessages?.(channelId)
    const all = typeof list?.toArray === 'function' ? list.toArray() : list?._array
    if (Array.isArray(all)) messages = all
  } catch { return [] }
  const keys = new Map<string, MessageKey>()
  for (let i = messages.length - 1; i >= 0; i--) {
    const content = (messages[i] as { content?: unknown } | null)?.content
    const parts = typeof content === 'string' ? parseWire(content) : null
    if (!parts) continue
    const id = `${parts.keyId}.${parts.salt}`
    let key = keys.get(id)
    if (!key) keys.set(id, key = { keyId: parts.keyId, salt: parts.salt, envelopes: [] })
    if (key.envelopes.length < MAX_MESSAGES_PER_KEY) key.envelopes.push(parts)
  }
  return [...keys.values()]
}

/** Internal extension: modal cancellation is local to its attempt, not a lock
 * of every other reader using this key. Keep the public Session API unchanged. */
export function unlockIfCurrent(session: Session, entry: KeyEntry, phrase: string, current: () => boolean): Promise<boolean> {
  return (session.unlock as (entry: KeyEntry, phrase: string, current?: () => boolean) => Promise<boolean>)(entry, phrase, current)
}

/** True while the session, the selected channel and the just-unlocked primary
 * key are as they were when a batch started. */
function batchValidity(ctx: PluginContext, primaryId: string, current: () => boolean): () => boolean {
  const { session, keyring } = ctx
  const revision = session.revision
  const selectedChannel = ctx.modules.SelectedChannelStore?.getChannelId?.()
  const primaryKey = session.getKey(primaryId)
  const savedPrimary = keyring.get(primaryId)
  const primary = savedPrimary ? { ...savedPrimary } : undefined
  return (): boolean => current() && !ctx.stopped && ctx.session === session && ctx.keyring === keyring &&
    session.revision === revision && ctx.modules.SelectedChannelStore?.getChannelId?.() === selectedChannel &&
    !!primaryKey && session.getKey(primaryId) === primaryKey && !!primary &&
    keyring.get(primaryId)?.salt === primary.salt && keyring.get(primaryId)?.check === primary.check &&
    keyring.get(primaryId)?.scope === primary.scope
}

/** Finite, sequential history unlock of the channel's saved keys (and global
 * ones). The phrase lives only in this operation; selection, mode, metadata
 * and keys belonging to other channels are untouched. */
export async function unlockChannelKeys(
  ctx: PluginContext, channelId: string | null, phrase: string, primaryId: string, current: () => boolean,
): Promise<number> {
  const { session, keyring } = ctx
  const valid = batchValidity(ctx, primaryId, current)
  if (!valid()) return 0
  if (!channelId) return 1
  // Snapshot once: additions during the batch cannot extend its lifetime.
  const candidates = keyring.forChannel(channelId)
    .filter(entry => entry.id !== primaryId && (entry.scope === 'global' || entry.scope === channelId))
    .map(entry => ({ ...entry }))
  let count = 1
  for (const entry of candidates) {
    const unchanged = (): boolean => {
      const saved = keyring.get(entry.id)
      return valid() && saved?.salt === entry.salt && saved?.check === entry.check && saved?.scope === entry.scope
    }
    if (!unchanged()) break
    if (session.isUnlocked(entry.id)) continue
    let unlocked = false
    try { unlocked = await unlockIfCurrent(session, entry, phrase, unchanged) } catch { /* Unrelated keys must not fail the primary unlock. */ }
    if (!unchanged()) break
    if (unlocked) count++
  }
  return count
}

/**
 * Follow-up to a successful unlock and its unlockChannelKeys pass: tries the
 * phrase on every other key the channel's loaded messages were encrypted
 * with, against each message's own salt. A key that matches and decrypts one
 * of its messages is saved and unlocked, exactly as clicking that message
 * would do, so one phrase opens every loaded message it can open.
 *
 * Runs in the background after the dialog settles, so neither the dialog nor
 * a waiting send waits for it. A relock, channel switch, plugin stop or change
 * to the primary key stops it. The sending key and mode stay as they were, and
 * keys saved for other channels are untouched. Returns the keys it opened.
 */
export async function unlockChannelMessages(
  ctx: PluginContext, channelId: string | null, phrase: string, primaryId: string,
): Promise<number> {
  const { session, keyring } = ctx
  const valid = batchValidity(ctx, primaryId, () => true)
  if (!channelId || !valid()) return 0
  // A channel whose only key sends without an explicit choice would stop
  // sending (several keys, none chosen) once a message key is saved for it:
  // keep that key as the explicit choice, so recipients stay the same.
  const implicitSend = keyring.getActiveSendKey(channelId) ? undefined : resolveSendKey(keyring, channelId)
  let opened = 0
  let attempts = 0
  for (const messageKey of channelMessageKeys(ctx, channelId)) {
    if (!valid()) break
    if (session.isUnlocked(messageKey.keyId)) continue
    const saved = keyring.get(messageKey.keyId)
    // Saved with this salt: unlockChannelKeys has already tried this phrase on it.
    // Saved for another channel: not this batch's to open.
    if (saved && (saved.salt === messageKey.salt || (saved.scope !== 'global' && saved.scope !== channelId))) continue
    if (attempts++ >= MAX_MESSAGE_KEYS) break
    let unlocked = false
    try {
      const entry = await keyring.recover(channelKeyLabel(channelId), phrase,
        { keyId: messageKey.keyId, salt: messageKey.salt }, channelId,
        async (key) => {
          for (const parts of messageKey.envelopes) {
            if (!valid()) throw new Error('BP_BATCH_CANCELLED')
            try {
              await decryptText(key, parts.iv, parts.ciphertext)
              if (valid()) return
            } catch { /* A damaged or forged message: try the key's next one. */ }
          }
          throw new Error('BP_BATCH_UNAUTHENTICATED')
        })
      if (!saved && implicitSend && !keyring.getActiveSendKey(channelId)) keyring.setActiveSendKey(channelId, implicitSend.id)
      if (valid()) unlocked = await unlockIfCurrent(session, entry, phrase, valid)
    } catch { /* Another phrase's key, or no message of it authenticates: leave it locked. */ }
    if (!valid()) break
    if (unlocked) {
      opened++
      try { ctx.forceRerender() } catch { /* The caller re-renders once the batch ends. */ }
    }
  }
  return opened
}

interface UnlockedKey {
  key: CryptoKey
  unlockedAt: number
  lastUsedAt: number
}

export function createSession(keyring: Keyring, settings: SettingsStore): Session {
  const unlocked = new Map<string, UnlockedKey>()
  const relockListeners: Array<(keyIds: string[] | 'all', reason: RelockReason) => void> = []
  let sweepTimer: ReturnType<typeof setInterval> | null = null
  let generation = 0
  let revision = 0
  let stopped = false
  const keyGenerations = new Map<string, number>()

  function fireRelock(keyIds: string[] | 'all', reason: RelockReason): void {
    for (const cb of relockListeners) {
      try {
        cb(keyIds, reason)
      } catch (err) {
        console.error(`[${PLUGIN_NAME}] onRelock listener failed`, err)
      }
    }
  }

  function lockAll(reason: RelockReason): void {
    // Also invalidate pending PBKDF2 work when no key has finished unlocking.
    generation++
    revision++
    unlocked.clear()
    fireRelock('all', reason)
  }

  function sweep(): void {
    const timeoutSec = settings.get().decryptTimeoutSec
    if (timeoutSec <= 0) return // 0 = never expire
    const now = Date.now()
    const purged: string[] = []
    for (const [keyId, entry] of unlocked) {
      if (now - entry.lastUsedAt > timeoutSec * 1000) {
        unlocked.delete(keyId)
        keyGenerations.set(keyId, (keyGenerations.get(keyId) ?? 0) + 1)
        purged.push(keyId)
      }
    }
    if (purged.length > 0) {
      revision++
      fireRelock(purged, 'timeout')
      BdApi.UI.showToast(t('ses.expired'), { type: 'info' })
    }
  }

  return {
    get revision(): number { return revision },
    async unlock(entry: KeyEntry, passphrase: string, current: () => boolean = () => true): Promise<boolean> {
      if (stopped || !current()) return false
      const started = generation
      const keyStarted = keyGenerations.get(entry.id) ?? 0
      const { id, salt, check, scope } = entry
      let derived
      try {
        derived = await deriveKeyMaterial(passphrase, salt)
      } catch (err) {
        console.error(`[${PLUGIN_NAME}] key derivation failed`, err)
        return false
      }
      // Wrong passphrase => different derived bits => KCV and keyId both
      // diverge from the stored entry. Check both for defense in depth.
      if (derived.kcv !== check || derived.keyId !== id) return false
      const saved = keyring.get(id)
      if (stopped || !current() || generation !== started || (keyGenerations.get(id) ?? 0) !== keyStarted ||
          saved?.salt !== salt || saved?.check !== check || saved?.scope !== scope) return false
      const now = Date.now()
      unlocked.set(entry.id, { key: derived.key, unlockedAt: now, lastUsedAt: now })
      return true
    },

    getKey(keyId: string): CryptoKey | null {
      const entry = unlocked.get(keyId)
      if (!entry) return null
      entry.lastUsedAt = Date.now()
      return entry.key
    },

    isUnlocked(keyId: string): boolean {
      return unlocked.has(keyId)
    },

    lockKey(keyId: string): void {
      revision++
      keyGenerations.set(keyId, (keyGenerations.get(keyId) ?? 0) + 1)
      unlocked.delete(keyId)
      fireRelock([keyId], 'manual')
    },

    lockAll,

    handleChannelSwitch(prevChannelId: string | null, _nextChannelId: string): void {
      if (settings.get().relockScope === 'all') {
        lockAll('lockdown')
        return
      }
      generation++
      revision++
      // 'previousChannelOnly': lock only keys scoped to the channel we left.
      if (prevChannelId === null) { fireRelock([], 'lockdown'); return }
      const toLock: string[] = []
      for (const keyId of unlocked.keys()) {
        const entry = keyring.get(keyId)
        if (entry && entry.scope === prevChannelId) toLock.push(keyId)
      }
      for (const keyId of toLock) unlocked.delete(keyId)
      for (const keyId of toLock) keyGenerations.set(keyId, (keyGenerations.get(keyId) ?? 0) + 1)
      fireRelock(toLock, 'lockdown')
    },

    start(): void {
      stopped = false
      if (sweepTimer !== null) return
      sweepTimer = setInterval(sweep, SWEEP_INTERVAL_MS)
    },

    stop(): void {
      stopped = true
      if (sweepTimer !== null) {
        clearInterval(sweepTimer)
        sweepTimer = null
      }
      lockAll('stop')
    },

    onRelock(cb: (keyIds: string[] | 'all', reason: RelockReason) => void): void {
      relockListeners.push(cb)
    },
  }
}
