/**
 * Headless-browser session manager over playwright-core. One shared browser process,
 * lazily launched on first use; each opened page keeps its own console and
 * network-failure buffers so verification tools can report what happened since load.
 * @module dsh-preview/browser
 */

import type { Browser, BrowserContext, Page } from 'playwright-core'
import { chromium } from 'playwright-core'
import { throwIfAborted, withCancellation, type CancellationScope } from './cancellation.js'

export { raceAbort, throwIfAborted, withCancellation } from './cancellation.js'

/** Starts one Playwright browser for a channel; injectable so tests can use fakes. */
export type BrowserLauncher = (options: { headless: boolean; channel?: string }) => Promise<Browser>

const defaultLaunch: BrowserLauncher = ({ headless, channel }) => (
  channel === undefined ? chromium.launch({ headless }) : chromium.launch({ headless, channel })
)

/** One captured console message. */
export interface ConsoleEntry {
  /** Monotonic capture id; survives buffer eviction, so diffs stay correct. */
  seq: number
  /** Console level as reported by the page (`log`, `warning`, `error`, ...). */
  level: string
  /** Message text. */
  text: string
}

/** One failed network request. */
export interface RequestFailure {
  /** Request URL. */
  url: string
  /** Failure reason reported by the browser (e.g. `net::ERR_CONNECTION_REFUSED`). */
  reason: string
}

/** A tracked page with its capture buffers. */
export interface TrackedPage {
  /** Stable id handed to the model (`page-1`, `page-2`, ...). */
  id: string
  /** The playwright page. */
  page: Page
  /** Console messages captured since navigation, newest last, capped by the manager. */
  console: ConsoleEntry[]
  /** Failed requests captured since navigation, capped by the manager. */
  failures: RequestFailure[]
  /** Seq of the most recently captured console entry; 0 before the first. */
  lastSeq: number
}

/** Launch/viewport options fixed per manager by plugin config. */
export interface BrowserManagerOptions {
  /** Preferred browser channels in order; each is tried until one launches. */
  channels: string[]
  /** Run without a visible window. */
  headless: boolean
  /** Default viewport width in px. */
  viewportWidth: number
  /** Default viewport height in px. */
  viewportHeight: number
  /** Maximum console messages retained per page. */
  maxConsoleMessages: number
  /** Hard limit for one shared-browser step Playwright does not time bound, in milliseconds. */
  operationTimeoutMs: number
}

/**
 * Owns the browser process and the page registry. Dispose closes everything;
 * the owning plugin registers that disposal as a Cordis effect so unload/HMR
 * never leaks a browser process.
 */
export class BrowserManager {
  private browser: Browser | undefined
  private contextPromise: Promise<{ context: BrowserContext; generation: number }> | undefined
  private generation = 0
  private pages = new Map<string, TrackedPage>()
  private counter = 0
  private lastId: string | undefined
  private disposed = false

  constructor(
    private options: BrowserManagerOptions,
    private launchBrowser: BrowserLauncher = defaultLaunch,
  ) {}

  /**
   * Launch (or reuse) the browser and open a page at `url`. The page is
   * registered (and becomes the default page) only after navigation succeeds;
   * aborting `signal` closes the page, which interrupts the pending navigation.
   * @param url - absolute http(s) URL to navigate to.
   * @param timeoutMs - per-attempt navigation timeout in milliseconds.
   * @param signal - cooperative cancellation from the tool execution.
   * @returns the tracked page after `load` (or `domcontentloaded` fallback).
   */
  async open(url: string, timeoutMs: number, signal: AbortSignal): Promise<TrackedPage> {
    this.throwIfDisposed()
    throwIfAborted(signal)
    // Registered before the launch, not after the page exists: an abort fires
    // once, so a listener attached later never runs and the browser would keep
    // loading for the full navigation timeout. The handler closes whatever
    // page exists when the abort arrives.
    return withCancellation(signal, scope => this.openTracked(url, timeoutMs, signal, scope))
  }

  /**
   * Open and navigate one page, publishing it only after navigation succeeds.
   * @param url - absolute http(s) URL to navigate to.
   * @param timeoutMs - per-attempt navigation timeout in milliseconds.
   * @param signal - cooperative cancellation from the tool execution.
   * @param scope - cancellation scope; the page is registered with it as soon
   *   as it exists so an abort closes it.
   * @returns the tracked page.
   */
  private async openTracked(
    url: string,
    timeoutMs: number,
    signal: AbortSignal,
    scope: CancellationScope,
  ): Promise<TrackedPage> {
    // Capture the generation before the shared promise is created: a recycle
    // that lands while a step is pending belongs to that step's browser, and a
    // stale generation must not recycle a replacement browser.
    const generation = this.generation
    const launched = await this.hardStep('starting', generation, this.ensureContext(), signal)
    const { context } = launched
    this.throwIfDisposed()
    this.assertGeneration(launched.generation)
    scope.throwIfCancelled()
    const page = await this.hardStep(
      'opening a new page',
      launched.generation,
      context.newPage(),
      signal,
      (latePage) => { void latePage.close().catch(() => { /* aborted or recycled; nothing left to release */ }) },
    )
    scope.closeOnAbort(page)
    scope.throwIfCancelled()
    this.throwIfDisposed()
    this.assertGeneration(launched.generation)
    const id = `page-${++this.counter}`
    const tracked: TrackedPage = { id, page, console: [], failures: [], lastSeq: 0 }
    page.on('console', (msg) => this.capture(tracked, msg.type(), msg.text()))
    page.on('pageerror', (err) => this.capture(tracked, 'error', String(err)))
    page.on('requestfailed', (req) => {
      if (tracked.failures.length >= this.options.maxConsoleMessages) tracked.failures.shift()
      tracked.failures.push({ url: req.url(), reason: req.failure()?.errorText ?? 'unknown' })
    })
    // The caller's abort handler already owns closing this page, so navigation
    // needs no listener of its own.
    try {
      try {
        await page.goto(url, { timeout: timeoutMs, waitUntil: 'load' })
      } catch (err) {
        if (signal.aborted) throw err
        // `load` may hang on pages with long-polling resources; the DOM is still
        // usable after domcontentloaded, so retry once with the weaker milestone.
        // The failed attempt's captures are stale for the page we return.
        tracked.console.length = 0
        tracked.failures.length = 0
        await page.goto(url, { timeout: timeoutMs, waitUntil: 'domcontentloaded' })
      }
    } catch (err) {
      // page.close() has no timeout either, so bound the cleanup: a failed open
      // must not stay pending on a wedged browser. A hard timeout recycles the
      // browser; the load error is still what the caller needs.
      await this.hardStep(
        'closing the page after a failed load',
        launched.generation,
        page.close(),
        signal,
      ).catch(() => { /* already closed, aborted, or recycled; nothing left to release */ })
      throw signal.aborted ? new Error('cancelled while loading the page') : err
    }
    this.throwIfDisposed()
    this.assertGeneration(launched.generation)
    this.pages.set(id, tracked)
    this.lastId = id
    return tracked
  }

  /**
   * Resolve a page by id, defaulting to the most recently opened one.
   * @param pageId - explicit id, or undefined for the last opened page.
   * @returns the tracked page.
   */
  get(pageId?: string): TrackedPage {
    const id = pageId ?? this.lastId
    if (!id) throw new Error('no page is open; call browser_open first')
    const tracked = this.pages.get(id)
    if (!tracked) {
      throw new Error(`unknown pageId ${JSON.stringify(id)}; open pages: ${[...this.pages.keys()].join(', ') || 'none'}`)
    }
    return tracked
  }

  /**
   * Close one page and forget it.
   * @param pageId - explicit id, or undefined for the last opened page.
   * @returns the id that was closed.
   */
  async close(pageId?: string): Promise<string> {
    const tracked = this.get(pageId)
    this.pages.delete(tracked.id)
    if (this.lastId === tracked.id) this.lastId = [...this.pages.keys()].pop()
    await tracked.page.close().catch(() => { /* already closed by the browser; state is what we wanted */ })
    return tracked.id
  }

  /**
   * Read an open page's title under the same hard bound as the other
   * structural steps. Playwright's `page.title()` has no timeout option, so a
   * wedged shared browser would otherwise leave `browser_open` pending forever.
   * @param pageId - explicit id, or undefined for the last opened page.
   * @param signal - cooperative cancellation from the tool execution.
   * @returns the page title.
   */
  async title(pageId: string | undefined, signal: AbortSignal): Promise<string> {
    throwIfAborted(signal)
    const tracked = this.get(pageId)
    const generation = this.generation
    const title = await this.hardStep('reading the page title', generation, tracked.page.title(), signal)
    // A concurrent hard timeout can recycle the browser while this read is
    // pending; do not hand back a title for a page that no longer exists.
    this.assertGeneration(generation)
    return title
  }

  /**
   * Close every page and the browser process; safe to call twice and safe to
   * race an in-flight `open` (the launch is settled, then closed).
   */
  async dispose(): Promise<void> {
    this.disposed = true
    this.pages.clear()
    this.lastId = undefined
    const pending = this.contextPromise
    this.contextPromise = undefined
    if (pending) await pending.catch(() => undefined)
    const browser = this.browser
    this.browser = undefined
    if (browser) await browser.close().catch(() => { /* process already exited; disposal is complete either way */ })
  }

  private capture(tracked: TrackedPage, level: string, text: string): void {
    if (tracked.console.length >= this.options.maxConsoleMessages) tracked.console.shift()
    tracked.lastSeq += 1
    tracked.console.push({ seq: tracked.lastSeq, level, text })
  }

  private throwIfDisposed(): void {
    if (this.disposed) throw new Error('browser manager is disposed (plugin unloading)')
  }

  private assertGeneration(generation: number): void {
    if (this.generation !== generation) {
      throw new Error('the shared browser was recycled while this call was running; call browser_open again')
    }
  }

  /**
   * Drop the current browser generation and close its process without waiting
   * on it. A later call launches a fresh browser instead of reusing a
   * connection whose step just wedged.
   * @param generation - the generation whose step wedged; a stale generation is
   *   ignored, so concurrent timeouts cannot recycle a replacement browser.
   */
  private recycle(generation: number): void {
    if (this.generation !== generation) return
    this.generation += 1
    const browser = this.browser
    this.browser = undefined
    this.contextPromise = undefined
    this.pages.clear()
    this.lastId = undefined
    if (browser) {
      // Never awaited: a wedged connection may not answer close either, and
      // recovery depends only on forgetting this browser, not on stopping it.
      void browser.close().catch(() => { /* process may already be gone; a fresh browser is the recovery */ })
    }
  }

  /**
   * Await one structural Playwright step under a hard limit.
   *
   * `launch`, `newContext`, `newPage`, `title` and the failed-load `page.close()`
   * cleanup can wait indefinitely on an unresponsive shared browser, and the
   * tool scheduler only applies its own timeout after the tool promise settles.
   * Racing a timer here frees the caller at the limit and recycles the browser
   * generation that owns the step.
   *
   * An abort settles this caller promptly but leaves the hard timer armed: a
   * mere cancellation must not recycle a browser other sessions are using,
   * while a step that is still wedged at the hard limit still gets recycled.
   * @param label - what the step is doing, used in the model-facing error.
   * @param generation - browser generation that owns the step.
   * @param work - the Playwright promise, which may never settle.
   * @param signal - cooperative cancellation from the tool execution.
   * @param onLateValue - releases a resource that appears after the caller was
   *   already settled (for example a page created after an abort).
   * @returns the step's value.
   */
  private hardStep<T>(
    label: string,
    generation: number,
    work: Promise<T>,
    signal: AbortSignal,
    onLateValue?: (value: T) => void,
  ): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      let settled = false
      let timer: ReturnType<typeof setTimeout>
      const clear = (): void => {
        clearTimeout(timer)
        signal.removeEventListener('abort', onAbort)
      }
      const rejectOnce = (err: Error): void => {
        if (settled) return
        settled = true
        reject(err)
      }
      const onAbort = (): void => {
        // Keep the hard timer armed; a truly stuck step must still recycle.
        rejectOnce(new Error(
          `the shared browser was still busy ${label} when the tool budget ran out; retry the browser_* call`,
        ))
      }
      timer = setTimeout(() => {
        clear()
        this.recycle(generation)
        rejectOnce(new Error(
          `the shared browser timed out after ${this.options.operationTimeoutMs}ms while ${label}; `
          + 'it was recycled, so retry the browser_* call',
        ))
      }, this.options.operationTimeoutMs)
      if (signal.aborted) onAbort()
      else signal.addEventListener('abort', onAbort, { once: true })
      work.then(
        (value) => {
          clear()
          if (settled) {
            // The caller already returned (abort or hard limit). Release the
            // resource the late resolution produced instead of leaking it.
            onLateValue?.(value)
            return
          }
          settled = true
          resolve(value)
        },
        (err: unknown) => {
          clear()
          rejectOnce(err instanceof Error ? err : new Error(String(err)))
        },
      )
    })
  }

  private ensureContext(): Promise<{ context: BrowserContext; generation: number }> {
    const generation = this.generation
    this.contextPromise ??= this.launchContext(generation).then(
      context => ({ context, generation }),
      (err: unknown) => {
        if (this.generation === generation) this.contextPromise = undefined
        throw err
      },
    )
    return this.contextPromise
  }

  private async launchContext(generation: number): Promise<BrowserContext> {
    const errors: string[] = []
    let browser: Browser | undefined
    for (const channel of this.options.channels) {
      if (this.generation !== generation) {
        throw new Error('the shared browser was recycled while starting')
      }
      try {
        browser = await this.launchBrowser({
          headless: this.options.headless,
          channel: channel === 'chromium' ? undefined : channel,
        })
        break
      } catch (err) {
        errors.push(`${channel}: ${err instanceof Error ? err.message.split('\n')[0] : String(err)}`)
      }
    }
    if (!browser) {
      throw new Error(
        'no launchable browser found. Tried channels: '
        + errors.join('; ')
        + '. Install Google Chrome or Microsoft Edge, or run `npx playwright install chromium` and set browserChannels to chromium.',
      )
    }
    if (this.disposed) {
      await browser.close().catch(() => { /* dispose raced the launch; close is best-effort */ })
      throw new Error('browser manager is disposed (plugin unloading)')
    }
    if (this.generation !== generation) {
      await browser.close().catch(() => { /* recycle raced the launch; close is best-effort */ })
      throw new Error('the shared browser was recycled while starting')
    }
    this.browser = browser
    const context = await browser.newContext({
      viewport: { width: this.options.viewportWidth, height: this.options.viewportHeight },
    })
    if (this.disposed) {
      void context.close().catch(() => { /* dispose raced the context; close is best-effort */ })
      throw new Error('browser manager is disposed (plugin unloading)')
    }
    if (this.generation !== generation) {
      void context.close().catch(() => { /* recycle raced the context; close is best-effort */ })
      throw new Error('the shared browser was recycled while starting')
    }
    return context
  }
}
