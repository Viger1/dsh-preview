import { describe, expect, it, vi } from 'vitest'
import type { Browser } from 'playwright-core'
import { BrowserManager, type BrowserLauncher, type BrowserManagerOptions } from '../src/browser.js'

// Short enough that the whole file stays under a second, long enough that a
// real setTimeout never fires early enough to confuse the assertions.
const OP_TIMEOUT = 80

interface FakePage {
  on: ReturnType<typeof vi.fn>
  goto: ReturnType<typeof vi.fn>
  title: ReturnType<typeof vi.fn>
  close: ReturnType<typeof vi.fn>
}

function createPage(overrides: Partial<FakePage> = {}): FakePage {
  return {
    on: vi.fn(),
    goto: vi.fn(async () => undefined),
    title: vi.fn(async () => 'Fake page'),
    close: vi.fn(async () => undefined),
    ...overrides,
  }
}

function createBrowser(options: {
  newContext?: () => Promise<unknown>
  newPage?: () => Promise<unknown>
  page?: FakePage
} = {}) {
  const page = options.page ?? createPage()
  const context = {
    newPage: vi.fn(options.newPage ?? (async () => page)),
    close: vi.fn(async () => undefined),
  }
  const browser = {
    newContext: vi.fn(options.newContext ?? (async () => context)),
    close: vi.fn(async () => undefined),
  }
  return { browser, context, page }
}

function createManager(
  launches: ReturnType<typeof createBrowser>[],
  operationTimeoutMs = OP_TIMEOUT,
) {
  let next = 0
  const launch = vi.fn(async () => {
    const fake = launches[next++]
    if (!fake) throw new Error('unexpected browser launch')
    return fake.browser as unknown as Browser
  })
  const manager = new BrowserManager({
    channels: ['chromium'],
    headless: true,
    viewportWidth: 1280,
    viewportHeight: 800,
    maxConsoleMessages: 100,
    operationTimeoutMs,
  } satisfies BrowserManagerOptions, launch as unknown as BrowserLauncher)
  return { manager, launch }
}

function elapsedSince(started: number): number {
  return Date.now() - started
}

describe('BrowserManager hard step timeouts', () => {
  it('abandons a never-resolving newPage at the hard limit and recycles the browser', async () => {
    const stalled = createBrowser({ newPage: () => new Promise(() => {}) })
    const healthy = createBrowser()
    const { manager, launch } = createManager([stalled, healthy])
    const signal = new AbortController().signal

    const started = Date.now()
    await expect(manager.open('http://127.0.0.1:1/health', 1000, signal))
      .rejects.toThrow(/timed out after 80ms while opening a new page; it was recycled/)
    const elapsed = elapsedSince(started)

    expect(elapsed).toBeGreaterThanOrEqual(OP_TIMEOUT - 20)
    expect(elapsed).toBeLessThan(OP_TIMEOUT + 2000)
    expect(stalled.browser.close).toHaveBeenCalledTimes(1)
    expect(launch).toHaveBeenCalledTimes(1)

    // The next call must not reuse the stuck browser/context.
    const recovered = await manager.open('http://127.0.0.1:1/health', 1000, signal)
    expect(recovered.page).toBe(healthy.page)
    expect(launch).toHaveBeenCalledTimes(2)
    expect(healthy.page.goto).toHaveBeenCalledWith('http://127.0.0.1:1/health', {
      timeout: 1000,
      waitUntil: 'load',
    })
  })

  it('abandons a never-resolving browser start at the hard limit and recycles the browser', async () => {
    const stalled = createBrowser({ newContext: () => new Promise(() => {}) })
    const healthy = createBrowser()
    const { manager, launch } = createManager([stalled, healthy])
    const signal = new AbortController().signal

    const started = Date.now()
    await expect(manager.open('http://127.0.0.1:1/health', 1000, signal))
      .rejects.toThrow(/timed out after 80ms while starting; it was recycled/)
    expect(elapsedSince(started)).toBeLessThan(OP_TIMEOUT + 2000)
    expect(stalled.browser.close).toHaveBeenCalledTimes(1)

    const recovered = await manager.open('http://127.0.0.1:1/health', 1000, signal)
    expect(recovered.page).toBe(healthy.page)
    expect(launch).toHaveBeenCalledTimes(2)
  })

  it('recovers when the launch itself never resolves', async () => {
    const healthy = createBrowser()
    let launches = 0
    const launch = vi.fn(async () => {
      launches += 1
      // First launch never settles; the second must happen after recycling.
      if (launches === 1) return new Promise<Browser>(() => {})
      return healthy.browser as unknown as Browser
    })
    const manager = new BrowserManager({
      channels: ['chromium'],
      headless: true,
      viewportWidth: 1280,
      viewportHeight: 800,
      maxConsoleMessages: 100,
      operationTimeoutMs: OP_TIMEOUT,
    } satisfies BrowserManagerOptions, launch as unknown as BrowserLauncher)
    const signal = new AbortController().signal

    await expect(manager.open('http://127.0.0.1:1/health', 1000, signal))
      .rejects.toThrow(/timed out after 80ms while starting; it was recycled/)

    const recovered = await manager.open('http://127.0.0.1:1/health', 1000, signal)
    expect(recovered.page).toBe(healthy.page)
    expect(launch).toHaveBeenCalledTimes(2)
  })

  it('bounds page.title(), which Playwright gives no timeout, and recycles the browser', async () => {
    const stalled = createBrowser({
      page: createPage({ title: vi.fn(() => new Promise(() => {})) }),
    })
    const healthy = createBrowser()
    const { manager, launch } = createManager([stalled, healthy])
    const signal = new AbortController().signal

    const tracked = await manager.open('http://127.0.0.1:1/health', 1000, signal)
    const started = Date.now()
    await expect(manager.title(tracked.id, signal))
      .rejects.toThrow(/timed out after 80ms while reading the page title; it was recycled/)
    expect(elapsedSince(started)).toBeLessThan(OP_TIMEOUT + 2000)
    expect(stalled.browser.close).toHaveBeenCalledTimes(1)

    const recovered = await manager.open('http://127.0.0.1:1/health', 1000, signal)
    expect(recovered.page).toBe(healthy.page)
    expect(launch).toHaveBeenCalledTimes(2)
  })

  it('releases a caller on tool abort without recycling a browser whose step later finishes', async () => {
    let resolvePage: (page: FakePage) => void = () => {}
    const pendingPage = new Promise<FakePage>((resolve) => { resolvePage = resolve })
    const page = createPage()
    const browser = createBrowser({ newPage: () => pendingPage })
    const { manager } = createManager([browser])
    const controller = new AbortController()

    const opening = manager.open('http://127.0.0.1:1/health', 1000, controller.signal)
    // Let open() reach the pending newPage before the tool budget expires.
    await new Promise(resolve => setTimeout(resolve, 10))
    controller.abort()

    await expect(opening).rejects.toThrow(/was still busy opening a new page when the tool budget ran out/)
    expect(browser.browser.close).not.toHaveBeenCalled()

    // The step completes before the hard limit: the late page is closed and
    // the browser stays available for other sessions and the next call.
    resolvePage(page)
    await new Promise(resolve => setTimeout(resolve, 10))
    expect(page.close).toHaveBeenCalledTimes(1)
    expect(browser.browser.close).not.toHaveBeenCalled()
  })

  it('still recycles when an aborted step stays stuck past the hard limit', async () => {
    const stalled = createBrowser({ newPage: () => new Promise(() => {}) })
    const { manager } = createManager([stalled])
    const controller = new AbortController()

    const opening = manager.open('http://127.0.0.1:1/health', 1000, controller.signal)
    await new Promise(resolve => setTimeout(resolve, 10))
    controller.abort()

    await expect(opening).rejects.toThrow(/was still busy opening a new page when the tool budget ran out/)
    expect(stalled.browser.close).not.toHaveBeenCalled()

    // The abort released the caller, but the hard timer stays armed so a step
    // that never settles still gets its browser recycled.
    await new Promise(resolve => setTimeout(resolve, OP_TIMEOUT + 30))
    expect(stalled.browser.close).toHaveBeenCalledTimes(1)
  })
})
