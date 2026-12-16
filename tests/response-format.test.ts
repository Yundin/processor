import assert from 'node:assert/strict'
import { describe, it } from 'node:test'

import { buildResponseFormat, llmResponseJsonSchema } from '../src/llm/response-format'
import { isStrictJson, parseTolerantLLMResponse } from '../src/processor'

describe('buildResponseFormat', () => {
  it('none — response_format не отправляется', () => {
    assert.strictEqual(buildResponseFormat('none'), undefined)
  })

  it('json_object — JSON-режим', () => {
    assert.deepEqual(buildResponseFormat('json_object'), { type: 'json_object' })
  })

  it('json_schema — схема с именем response, strict:false (args динамические)', () => {
    const format = buildResponseFormat('json_schema')
    assert.ok(format)
    assert.strictEqual(format.type, 'json_schema')
    if (format.type !== 'json_schema') return
    assert.strictEqual(format.json_schema.name, 'response')
    assert.strictEqual(format.json_schema.strict, false)
  })
})

describe('llmResponseJsonSchema (контракт ответа)', () => {
  const properties = llmResponseJsonSchema.properties as {
    function_calls: { items: { properties: Record<string, unknown>, required: string[] } }
  }

  it('args обязателен в function_calls: без него модели omit-или args целиком', () => {
    const required = properties.function_calls.items.required
    assert.ok(required.includes('args'))
    assert.ok(required.includes('name'))
  })

  it('schedule отсутствует: промпт его запрещает, реклама в схеме давала мусорные schedule вместо args', () => {
    assert.ok(!('schedule' in properties.function_calls.items.properties))
  })

  it('required на верхнем уровне — все ключи контракта', () => {
    assert.deepEqual([...llmResponseJsonSchema.required as string[]].sort(),
      ['can_cache', 'continue_dialog', 'function_calls', 'text'])
  })
})

describe('parseTolerantLLMResponse', () => {
  it('валидный JSON разбирается как раньше', () => {
    const response = parseTolerantLLMResponse(JSON.stringify({
      can_cache: true,
      continue_dialog: false,
      function_calls: [],
      text: 'привет'
    }))
    assert.strictEqual(response.text, 'привет')
    assert.strictEqual(response.canCache, true)
    assert.strictEqual(response.functionCalls.length, 0)
  })

  it('markdown-забор вокруг JSON — объект достаётся', () => {
    const response = parseTolerantLLMResponse('```json\n{"function_calls": [], "text": "ок", "continue_dialog": false}\n```')
    assert.strictEqual(response.text, 'ок')
  })

  it('текст перед JSON — объект достаётся из хвоста', () => {
    const response = parseTolerantLLMResponse('Вот ответ: {"function_calls": [], "text": "готово", "continue_dialog": false}')
    assert.strictEqual(response.text, 'готово')
  })

  it('не JSON вообще — весь ответ становится текстом (без функций, без кеша)', () => {
    const response = parseTolerantLLMResponse('Просто обычный текст ответа')
    assert.strictEqual(response.text, 'Просто обычный текст ответа')
    assert.strictEqual(response.canCache, false)
    assert.strictEqual(response.functionCalls.length, 0)
    assert.strictEqual(response.requireMoreInput, false)
  })

  it('обрезанный JSON (стрим оборвался) — текстовый фолбэк, а не падение', () => {
    const response = parseTolerantLLMResponse('{"function_calls": [{"name": "timerSe')
    assert.strictEqual(response.functionCalls.length, 0)
    assert.ok(response.text.length > 0)
  })
})

describe('isStrictJson', () => {
  it('валидный JSON -> true', () => {
    assert.strictEqual(isStrictJson('{"text":"ok"}'), true)
    assert.strictEqual(isStrictJson('  {"text":"ok"}  '), true)
  })

  it('markdown-забор, преамбула, мусор -> false (такое нельзя класть в кэш)', () => {
    assert.strictEqual(isStrictJson('```json\n{"text":"ok"}\n```'), false)
    assert.strictEqual(isStrictJson('Вот ответ: {"text":"ok"}'), false)
    assert.strictEqual(isStrictJson('Просто текст'), false)
    assert.strictEqual(isStrictJson(''), false)
  })
})

describe('parseTolerantLLMResponse: fallback text', () => {
  it('не-JSON с fallbackText -> текст ошибки вместо сырого ответа', () => {
    const response = parseTolerantLLMResponse('Просто текст без JSON', 'Произошла ошибка')
    assert.strictEqual(response.text, 'Произошла ошибка')
    assert.strictEqual(response.canCache, false)
    assert.strictEqual(response.functionCalls.length, 0)
  })

  it('без fallbackText — прежнее поведение (сырой текст)', () => {
    const response = parseTolerantLLMResponse('Просто текст без JSON')
    assert.strictEqual(response.text, 'Просто текст без JSON')
  })

  it('JSON-ответ fallbackText не затрагивает', () => {
    const response = parseTolerantLLMResponse('{"function_calls": [], "text": "ок", "continue_dialog": false}', 'Произошла ошибка')
    assert.strictEqual(response.text, 'ок')
  })
})
