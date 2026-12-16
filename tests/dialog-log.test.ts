import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'

import { mkdirSync, statSync } from 'node:fs'
import { DialogLog } from '../src/dialog-log'

describe('DialogLog', () => {
  it('без пути — выключен, запись не падает', () => {
    const log = new DialogLog(undefined)
    log.write({ type: 'request', text: 'привет' })
    const disabled = new DialogLog('')
    disabled.write({ type: 'request', text: 'привет' })
    assert.ok(true)
  })

  it('пишет JSONL: одна строка на событие, ts внутри', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'dialog-log-test-'))
    const file = path.join(directory, 'nested', 'dialogs.jsonl')
    try {
      const log = new DialogLog(file)
      log.write({ type: 'request', session: 's1', text: 'включи таймер' })
      log.write({ type: 'response', session: 's1', text: 'готово' })
      const lines = readFileSync(file, 'utf8').trim().split('\n')
      assert.strictEqual(lines.length, 2)
      const first = JSON.parse(lines[0]!)
      assert.strictEqual(first.type, 'request')
      assert.strictEqual(first.text, 'включи таймер')
      assert.ok(typeof first.ts === 'string')
      assert.deepEqual(JSON.parse(lines[1]!).text, 'готово')
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })
})

describe('DialogLog ротация', () => {
  it('copy-truncate: inode жив после ротации, бэкап создан, tail -f не умирает', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'dialog-log-rot-'))
    const file = path.join(directory, 'dialogs.jsonl')
    try {
      const log = new DialogLog(file, 100)
      for (let i = 0; i < 10; i++) {
        log.write({ type: 'request', i })
      }
      const inoBefore = statSync(file).ino
      log.write({ type: 'response', i: 99 })
      const inoAfter = statSync(file).ino
      assert.strictEqual(inoAfter, inoBefore)
      assert.ok(statSync(`${file}.1`).size > 0)
      assert.ok(readFileSync(file, 'utf8').includes('"i":99'))
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })

  it('кривая TZ не убивает лог: строка всё равно пишется', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'dialog-log-tz-'))
    const file = path.join(directory, 'dialogs.jsonl')
    const prevTz = process.env.TZ
    process.env.TZ = 'Not/ARealZone'
    try {
      const log = new DialogLog(file)
      log.write({ type: 'request', text: 'привет' })
      assert.ok(readFileSync(file, 'utf8').includes('привет'))
    } finally {
      if (prevTz === undefined) delete process.env.TZ
      else process.env.TZ = prevTz
      rmSync(directory, { force: true, recursive: true })
    }
  })
})

describe('DialogLog onError', () => {
  it('первая ошибка записи вызывает onError ровно один раз, повторные глушатся', () => {
    const directory = mkdtempSync(path.join(tmpdir(), 'dialog-log-err-'))
    const target = path.join(directory, 'blocker-dir')
    mkdirSync(target)
    const errors: unknown[] = []
    const log = new DialogLog(target, undefined, e => errors.push(e))
    try {
      for (let i = 0; i < 3; i++) {
        log.write({ type: 'request', i })
      }
      assert.strictEqual(errors.length, 1, `onError вызван ${errors.length} раз`)
    } finally {
      rmSync(directory, { force: true, recursive: true })
    }
  })
})
