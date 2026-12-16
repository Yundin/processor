import { appendFileSync, copyFileSync, mkdirSync, statSync, truncateSync } from 'node:fs'
import { dirname } from 'node:path'

const MAX_LOG_SIZE = 10 * 1024 * 1024

export class DialogLog {
  private readonly filePath?: string
  private readonly maxLogSize: number
  private readonly onError?: (error: unknown) => void
  private warnPending = false

  constructor (filePath?: string, maxLogSize: number = MAX_LOG_SIZE,
    onError?: (error: unknown) => void) {
    this.maxLogSize = maxLogSize
    this.onError = onError
    if (filePath === undefined || filePath === '') {
      this.filePath = undefined
      return
    }
    this.filePath = filePath
    try {
      mkdirSync(dirname(filePath), { recursive: true })
    } catch {
      this.filePath = undefined
    }
  }

  write (event: Record<string, unknown>): void {
    if (this.filePath === undefined) {
      return
    }
    try {
      this.rotateIfNeeded()
      appendFileSync(this.filePath, `${JSON.stringify({ ts: localTimestamp(), ...event })}\n`, 'utf8')
      this.warnPending = false
    } catch (error) {
      if (!this.warnPending) {
        this.warnPending = true
        this.onError?.(error)
      }
    }
  }

  private rotateIfNeeded (): void {
    if (this.filePath === undefined) {
      return
    }
    try {
      if (statSync(this.filePath).size < this.maxLogSize) {
        return
      }
      copyFileSync(this.filePath, `${this.filePath}.1`)
      truncateSync(this.filePath)
    } catch {
    }
  }
}

function localTimestamp (): string {
  try {
    const timeZone = process.env.TZ
    return new Date().toLocaleString('sv-SE', {
      hour12: false,
      ...(timeZone === undefined ? {} : { timeZone })
    })
  } catch {
    return new Date().toISOString()
  }
}
