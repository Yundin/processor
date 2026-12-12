import { appendFileSync, existsSync, mkdirSync, renameSync, statSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'

// Ротация диалогового лога: 10 МБ -> .1 (один бакап, старый затирается).
const MAX_LOG_SIZE = 10 * 1024 * 1024

// Структурированный лог диалогов (JSONL): финальная распознанная фраза и
// объект ответа LLM (флаги + вызовы функций). Файл задаётся переменной
// DIALOG_LOG_PATH (в стеке — /data/dialogs.jsonl на volume ./data); без
// переменной логирование выключено. Смотрится в реальном времени:
//   bin/dialogs   (в glue-репо: ssh + tail -f + jq)
// Ошибки записи намеренно глушатся: лог не должен ломать голосовой пайплайн.
export class DialogLog {
  private readonly filePath?: string

  constructor (filePath?: string) {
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
    } catch {
      // ignore: диалоговый лог не влияет на пайплайн
    }
  }

  private rotateIfNeeded (): void {
    if (this.filePath === undefined) {
      return
    }
    try {
      if (statSync(this.filePath).size < MAX_LOG_SIZE) {
        return
      }
      const backup = `${this.filePath}.1`
      if (existsSync(backup)) {
        unlinkSync(backup)
      }
      renameSync(this.filePath, backup)
    } catch {
      // файла может ещё не быть — это нормально
    }
  }
}

// Локальное время контейнера (TZ из compose, обычно Asia/Yerevan) в
// сортируемом формате "2026-12-12 13:24:57" (sv-SE так и форматирует).
function localTimestamp (): string {
  const timeZone = process.env.TZ
  return new Date().toLocaleString('sv-SE', {
    hour12: false,
    ...(timeZone === undefined ? {} : { timeZone })
  })
}
