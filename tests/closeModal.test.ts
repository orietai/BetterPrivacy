import { afterEach, describe, expect, it, vi } from 'vitest'

afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.resetModules() })

async function load(bdApi: any) {
  vi.stubGlobal('BdApi', bdApi)
  return (await import('../src/ui/closeModal')).closeModalByKey
}
const byStrings = (...strings: string[]) => ({ strings })

describe('closing a dialog by key', () => {
  it("finds Discord's mangled close action by source, as BetterDiscord does", async () => {
    const closeModal = vi.fn()
    const getMangled = vi.fn(() => ({ closeModal }))
    const getByKeys = vi.fn()
    const close = await load({ UI: {}, Webpack: { getMangled, getByKeys, Filters: { byStrings } } })
    close('modal-key')
    expect(getMangled).toHaveBeenCalledWith('?.stackNextByDefault', { closeModal: { strings: ['.setState', '.getState()['] } })
    expect(closeModal).toHaveBeenCalledWith('modal-key')
    expect(getByKeys).not.toHaveBeenCalled()
  })

  it("prefers the host's own closeModal (the Vencord shim)", async () => {
    const closeModal = vi.fn()
    const getMangled = vi.fn()
    const close = await load({ UI: { closeModal }, Webpack: { getMangled, Filters: { byStrings } } })
    close('modal-key')
    expect(closeModal).toHaveBeenCalledWith('modal-key')
    expect(getMangled).not.toHaveBeenCalled()
  })

  it('falls back to unmangled exports', async () => {
    const closeModal = vi.fn()
    const close = await load({ UI: {}, Webpack: { getMangled: () => undefined, getByKeys: () => ({ closeModal }), Filters: { byStrings } } })
    close('modal-key')
    expect(closeModal).toHaveBeenCalledWith('modal-key')
  })

  it('warns once and never throws when no close action is found', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const close = await load({ UI: {}, Webpack: { getMangled: () => { throw new Error('lookup failed') }, Filters: { byStrings } } })
    expect(() => close('modal-key')).not.toThrow()
    const quiet = await load({ UI: {}, Webpack: {} })
    quiet('a'); quiet('b')
    expect(warn).toHaveBeenCalledOnce()
  })

  it.each([undefined, '', 7])('ignores a missing key (%j)', async key => {
    const closeModal = vi.fn()
    const close = await load({ UI: { closeModal }, Webpack: {} })
    close(key)
    expect(closeModal).not.toHaveBeenCalled()
  })
})
