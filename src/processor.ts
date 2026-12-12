import { continueTrace, Span, startInactiveSpan, startSpan } from '@sentry/node'
import { JSONParser } from '@streamparser/json'
import { processorClientWebSocketMessage, ProcessorProcessMetadata, ProcessorServerWebSocketMessage } from '@v3rt3p/types/processor'
import { Sema } from 'async-sema'
import { LRUCache } from 'lru-cache'
import { randomUUID } from 'node:crypto'
import { OpenAI } from 'openai'
import { ReasoningEffort } from 'openai/resources/shared.js'
import { WebSocket } from 'ws'
import z from 'zod'

import { Differ, isDiffEmpty, mergeDiffs } from './differ'
import { DialogLog } from './dialog-log'
import { DirectiveFunctionServer, DirectiveResult } from './llm/function/directive'
import { FunctionCall, FunctionInfo, Functions, FunctionServer } from './llm/function/types'
import { PromptGenerator } from './llm/prompt-generator/types'
import { ResponseFormatParameter } from './llm/response-format'
import { State, StateServer } from './llm/state/types'
import {
  LLMMessage
} from './llm/types'
import { getLogger } from './logger'
import { NlpServiceClient } from './nlp/client'
import { SessionStorage } from './session-storage/types'

const logger = getLogger()

type ExtendedFunctionInfo = FunctionInfo & {
  server: FunctionServer
}

type ExtendedFunctions = Record<string, ExtendedFunctionInfo>

interface ProcessorParameters {
  cacheSize: number;
  dialogLog: DialogLog;
  errorResponseText: string;
  functionServers: FunctionServer[];
  model: string;
  nlpService: NlpServiceClient;
  openAI: OpenAI;
  promptGenerator: PromptGenerator;
  reasoningEffort?: string;
  responseFormat?: ResponseFormatParameter;
  sessionStorage: SessionStorage<LLMMessage[]>;
  stateFunctionsMessagesType: 'system' | 'tool';
  stateServers: StateServer[];
}

const functionCallType = z.object({
  args: z.unknown().optional(),
  name: z.string(),
  schedule: z.string().optional()
})

interface StructuredResponse {
  canCache: boolean
  functionCalls: FunctionCall[]
  requireMoreInput: boolean
  text: string
}

// Keep in sync with llmResponseJsonSchema (src/llm/response-format.ts).
const llmResponseType = z.object({
  can_cache: z.boolean().optional(),
  continue_dialog: z.boolean().optional(),
  function_calls: z.array(functionCallType).optional(),
  text: z.string().optional()
})

const scheduleTimeRegexes: { coefficient: number; regex: RegExp, }[] = [
  {
    coefficient: 1, regex: /^(?<value>[.\d]+)ms$/
  },
  {
    coefficient: 1000, regex: /^(?<value>[.\d]+)s$/
  },
  {
    coefficient: 60 * 1000, regex: /^(?<value>[.\d]+)m$/
  },
  {
    coefficient: 60 * 60 * 1000, regex: /^(?<value>[.\d]+)h$/
  },
  {
    coefficient: 24 * 60 * 60 * 1000, regex: /^(?<value>[.\d]+)d$/
  },
]

interface SentryContext {
  baggage: string | undefined,
  sentryTrace: string | undefined
}

export class Processor {
  private readonly cache: LRUCache<string, string>
  private readonly logger = getLogger<Processor>()

  constructor (private readonly parameters: ProcessorParameters) {
    this.cache = new LRUCache({
      max: parameters.cacheSize
    })
  }

  async openSession (webSocket: WebSocket, sentryContext: SentryContext): Promise<Promise<void>> {
    const span = continueTrace(sentryContext, () => {
      return startInactiveSpan({
        name: 'Processor processing',
        op: 'processor'
      })
    })

    const lock = new Sema(1)
    const messages: LLMMessage[] = []
    const sessionId = randomUUID()
    let isFirstRequest = true
    // specs/dialog-log: номер LLM-поворота внутри текущей фразы
    let phraseTurn = 0

    const independentFunctions = new Differ<ExtendedFunctionInfo>(() => '')
    const dependentFunctions = new Differ<ExtendedFunctionInfo>(() => '')
    const independentState = new Differ<State[string]>(value => value.value)
    const dependentState = new Differ<State[string]>(value => value.value)
    let directiveFunctionServer: FunctionServer | null = null

    async function send (message: ProcessorServerWebSocketMessage): Promise<void> {
      return new Promise<void>((resolve, reject) => webSocket.send(JSON.stringify(message), (error) => {
        if (error) {
          reject(error)
        } else {
          resolve()
        }
      }))
    }

    webSocket.addEventListener('error', error => {
      this.logger.warn(`WebSocket session error: ${error.error}`)
    })
    webSocket.addEventListener('close', error => {
      // 1005/1006 — штатные закрытия (клиент ушёл без кода / сеть) — шумим только в debug
      this.logger.debug(`WebSocket session closed: ${error.code}`)
      span.end()
    })
    webSocket.addEventListener('message', async message => {
      await lock.acquire()
      try {
        const decodedData = processorClientWebSocketMessage.parse(JSON.parse(message.data.toString()))

        switch (decodedData.type) {
          case 'prepare': {
            this.logger.debug(`Session ${sessionId} prepare`)
            await startSpan({
              name: 'Processor preparing',
              op: 'prepare',
              parentSpan: span
            }, async prepareSpan => {
              messages.push({
                content: this.parameters.promptGenerator.generate(),
                role: 'system'
              })

              directiveFunctionServer = new DirectiveFunctionServer(decodedData.data.directiveFunctions)

              const stateDiff = independentState.addNewData(await this.getIndependentState(prepareSpan))
              const functionsDiff = independentFunctions.addNewData(await this.getIndependentFunctions(
                [directiveFunctionServer, ...this.parameters.functionServers], prepareSpan))

              if (!isDiffEmpty(stateDiff)) {
                messages.push({
                  content: this.parameters.promptGenerator.generateState(stateDiff),
                  role: this.parameters.stateFunctionsMessagesType
                })
              }
              if (!isDiffEmpty(functionsDiff)) {
                messages.push({
                  content: this.parameters.promptGenerator.generateFunctions(functionsDiff),
                  role: this.parameters.stateFunctionsMessagesType
                })
              }
            })
            break
          }
          case 'process': {
            const request = decodedData.data

            this.logger.debug(`Session ${sessionId} process: ${JSON.stringify({
              ...request,
              metadata: '...'
            })}`)

            // specs/dialog-log: фиксируем финальную распознанную фразу.
            phraseTurn = 0
            const dialogDevice = typeof request.metadata.internal?.deviceId === 'string'
              ? request.metadata.internal.deviceId
              : undefined
            this.parameters.dialogLog.write({
              type: 'request',
              session: sessionId,
              device: dialogDevice,
              text: request.text
            })
            await startSpan({
              name: 'Processor processing request',
              op: 'process',
              parentSpan: span
            }, async processSpan => {
              const independentStateDiff = independentState.addNewData(await this.getIndependentState(processSpan))
              const independentFunctionsDiff = independentFunctions.addNewData(await this.getIndependentFunctions(
                directiveFunctionServer
                  ? [directiveFunctionServer, ...this.parameters.functionServers]
                  : this.parameters.functionServers, processSpan))

              const dependentStateDiff = dependentState.addNewData(await this.getState(sessionId,
                decodedData.data.metadata, processSpan))
              const dependentFunctionsDiff = dependentFunctions.addNewData(await this.getFunctions(sessionId,
                decodedData.data.metadata, this.parameters.functionServers, processSpan))

              const stateDiff = mergeDiffs(independentStateDiff, dependentStateDiff)
              const functionsDiff = mergeDiffs(independentFunctionsDiff, dependentFunctionsDiff)

              if (!isDiffEmpty(stateDiff)) {
                messages.push({
                  content: this.parameters.promptGenerator.generateState(stateDiff),
                  role: this.parameters.stateFunctionsMessagesType
                })
              }
              if (!isDiffEmpty(functionsDiff)) {
                messages.push({
                  content: this.parameters.promptGenerator.generateFunctions(functionsDiff),
                  role: this.parameters.stateFunctionsMessagesType
                })
              }

              const functions = {
                ...independentFunctions.getAll(),
                ...dependentFunctions.getAll()
              }

              const text = request.text.trim()

              if (text === '') {
                await send({
                  data: {
                    directives: [],
                    finished: true,
                    shouldListen: false,
                    text: ''
                  },
                  type: 'partialResponse'
                })
                webSocket.close()
                return
              }

              try {
                const nlpResult = await this.parameters.nlpService.parse(text, functions, request.metadata, sessionId)
                if (nlpResult?.kind === 'response') {
                  isFirstRequest = false
                  await send({
                    data: {
                      directives: [],
                      finished: true,
                      shouldListen: false,
                      text: nlpResult.text
                    },
                    type: 'partialResponse'
                  })
                  webSocket.close()
                  return
                }
                if (nlpResult?.kind === 'function_calls' && nlpResult.functionCalls.length > 0) {
                  const [directives, noResponsePromises, responsePromises] = await this.callFunctions(
                    sessionId,
                    request.metadata.internal,
                    functions,
                    nlpResult.functionCalls,
                    processSpan
                  )
                  await Promise.all(noResponsePromises).catch(error => this.logger.warn('Failed to call NLP functions: ', error))
                  const responseResults = await Promise.all(responsePromises)
                  const resultText = responseResults
                    .map(([function_, value]) => `${function_}: ${value}`)
                    .join(String.raw`\n`)
                  await send({
                    data: {
                      directives,
                      ...(responsePromises.length === 0
                        ? { finished: true, shouldListen: false }
                        : { finished: false }),
                      text: resultText
                    },
                    type: 'partialResponse'
                  })
                  if (responsePromises.length === 0) webSocket.close()
                  return
                }

                messages.push({
                  content: text,
                  role: 'user'
                })

                while (true) {
                  if (!await startSpan({
                    name: 'Single agent operation',
                    op: 'single-agent-operation',
                    parentSpan: processSpan
                  }, async singleOperationSpan => {
                    this.logger.debug(`Processing ${messages.length} messages`)

                    const directiveResults: DirectiveResult[] = []
                    const hasResponsePromises: Promise<[string, string]>[] = []
                    const noResponsePromises: Promise<void>[] = []

                    let responseContent: string = ''
                    let structuredResponse: StructuredResponse
                    let responseSource: 'llm' | 'cache' = 'llm'

                    const cachedResponse = this.cache.get(text)

                    if (isFirstRequest && cachedResponse) {
                      responseContent = cachedResponse
                      responseSource = 'cache'
                      this.logger.debug(`Received answer from cache: ${responseContent}`)

                      structuredResponse = parseLLMResponse(JSON.parse(responseContent))

                      const [newDirectiveResults, functionsPromises, functionsWithResponsePromises] =
                      await this.callFunctions(sessionId, request.metadata.internal, functions,
                        structuredResponse.functionCalls, singleOperationSpan)

                      directiveResults.push(...newDirectiveResults)
                      hasResponsePromises.push(...functionsWithResponsePromises)
                      noResponsePromises.push(...functionsPromises)
                    } else {
                      this.logger.debug('Querying LLM')
                      const callFunctionsPromises: Promise<[DirectiveResult[], Promise<void>,
                        Promise<[string, string]>]>[] = []

                      const jsonParser = new JSONParser()
                      // Сигнатуры function_calls, уже исполненных стриминговым парсером
                      // (нужны, чтобы после tolerant-фолбэка не исполнить их повторно;
                      // не индексы — parseLLMResponse отфильтровывает невалидные элементы
                      // и сдвигает индексы относительно стрима).
                      const executedCallSignatures = new Set<string>()
                      const callSignature = (call: FunctionCall): string =>
                        JSON.stringify([call.name, call.arguments, call.schedule])
                      jsonParser.onValue = async (value) => {
                        if (value.stack.length === 2 && value.stack[0]?.key === undefined &&
                        value.stack[1]?.key === 'function_calls' && typeof value.key === 'number') {
                          this.logger.debug(`Found function call: ${JSON.stringify(value.value)}`)
                          try {
                            const parsed = parseFunctionCall(value.value)
                            if (!parsed) {
                              throw new Error('empty')
                            }
                            executedCallSignatures.add(callSignature(parsed))
                            const [newDirectiveResults, functionsPromises, functionsWithResponsePromises] =
                            await this.callFunctions(sessionId, request.metadata.internal, functions,
                              [parsed], singleOperationSpan)

                            directiveResults.push(...newDirectiveResults)
                            hasResponsePromises.push(...functionsWithResponsePromises)
                            noResponsePromises.push(...functionsPromises)
                          } catch (error) {
                            this.logger.warn('Failed to parse function call: ', error)
                          }
                        }
                      }

                      let firstWasPrint = false
                      // Патч: LLM иногда начинает ответ не с '{' (нарушает JSON-контракт)
                      let jsonParserFailed = false

                      const beforeTime = new Date()
                      const llmCompletionsFullSpan = startInactiveSpan({
                        name: 'LLM full processing',
                        op: 'llm-full',
                        parentSpan: singleOperationSpan
                      })
                      const llmTTFTSpan = startInactiveSpan({
                        name: 'LLM TTFT',
                        op: 'llm-ttft',
                        parentSpan: llmCompletionsFullSpan
                      })

                      logger.debug(`LLM messages: ${JSON.stringify(messages, undefined, 2)}`)

                      const response = await this.parameters.openAI.chat.completions.create({
                      // eslint-disable-next-line @typescript-eslint/no-explicit-any
                        messages: messages as any,
                        model: this.parameters.model,
                        reasoning_effort: this.parameters.reasoningEffort as ReasoningEffort,
                        ...(this.parameters.responseFormat ? { response_format: this.parameters.responseFormat } : {}),
                        stream: true
                      })

                      for await (const chunk of response) {
                        if (!firstWasPrint) {
                          logger.debug(`TTFT: ${Date.now() - beforeTime.getTime()}ms`)
                          llmTTFTSpan.end()
                          firstWasPrint = true
                        }
                        const part = chunk.choices[0]?.delta?.content
                        if (!part) {
                          continue
                        }
                        responseContent += part
                        if (!jsonParserFailed) {
                          try {
                            jsonParser.write(part)
                          } catch (error) {
                            jsonParserFailed = true
                            this.logger.warn('Stream JSON parser failed, will use tolerant fallback: ', error)
                          }
                        }
                      }
                      logger.debug(`Full query time: ${Date.now() - beforeTime.getTime()}ms`)
                      llmCompletionsFullSpan.end()

                      const result = await Promise.all(callFunctionsPromises)

                      for (const part of result) {
                        directiveResults.push(...part[0])
                        part[1].catch(error => this.logger.error('Failed to call functions: ', error))
                      }

                      this.logger.debug(`Received answer from LLM: '${responseContent}'`)

                      structuredResponse = parseTolerantLLMResponse(responseContent)

                      // Патч: если стриминговый парсер не дошёл до части function_calls
                      // (LLM нарушил JSON-контракт), исполняем их из восстановленного ответа —
                      // иначе директивы теряются молча (текст говорим, действие не делаем).
                      const pendingCalls = structuredResponse.functionCalls
                        .filter(call => !executedCallSignatures.has(callSignature(call)))
                      if (pendingCalls.length > 0) {
                        this.logger.debug(`Executing ${pendingCalls.length} function call(s) recovered by tolerant parse`)
                        const [newDirectiveResults, functionsPromises, functionsWithResponsePromises] =
                        await this.callFunctions(sessionId, request.metadata.internal, functions,
                          pendingCalls, singleOperationSpan)
                        directiveResults.push(...newDirectiveResults)
                        hasResponsePromises.push(...functionsWithResponsePromises)
                        noResponsePromises.push(...functionsPromises)
                      }
                    }

                    await Promise.all(noResponsePromises).catch(error => this.logger.warn(`Failed to call no-response functions: ${error}`))

                    messages.push({
                      content: responseContent,
                      role: 'assistant'
                    })

                    if (!structuredResponse.requireMoreInput && structuredResponse.canCache &&
                    isFirstRequest && hasResponsePromises.length === 0) {
                      this.cache.set(text, responseContent)
                      this.logger.debug(`Saved answer to cache: '${text}' -> ${responseContent}`)
                    }

                    isFirstRequest = false

                    // specs/dialog-log: объект ответа LLM (флаги + вызовы функций)
                    phraseTurn += 1
                    this.parameters.dialogLog.write({
                      type: 'response',
                      session: sessionId,
                      device: dialogDevice,
                      turn: phraseTurn,
                      source: responseSource,
                      text: structuredResponse.text,
                      can_cache: structuredResponse.canCache,
                      require_more_input: structuredResponse.requireMoreInput,
                      function_calls: structuredResponse.functionCalls.map(call => ({
                        name: call.name,
                        args: call.arguments,
                        ...(call.schedule === undefined ? {} : { schedule: call.schedule })
                      })),
                      raw: parseRawResponseForLog(responseContent)
                    })

                    await send({
                      data: {
                        directives: directiveResults,
                        finished: hasResponsePromises.length === 0,
                        shouldListen: structuredResponse.requireMoreInput,
                        text: structuredResponse.text
                      },
                      type: 'partialResponse'
                    })

                    if (hasResponsePromises.length === 0) {
                      // Патч specs/always-listen (D12, 11.12.2026): не рвём
                      // WS после continue_dialog:false. Раньше сессия (и
                      // контекст LLM в ней) умирала через ~2-11мс после
                      // ответа, и флаг always-listen marusya-server не мог
                      // продолжить диалог с контекстом: follow-up 0chunk с
                      // тем же dialogId переиспользовал мёртвую сессию.
                      // Жизненный цикл сессии теперь полностью на клиенте:
                      // marusya-server закрывает её вместе с диалогом
                      // (finished && !shouldListen, тишина, «стоп»). Без
                      // нашего marusya-server не использовать: апстримный
                      // не закрывает сессии детерминированно на этот случай.
                      return false
                    }

                    const result = await Promise.all(hasResponsePromises)
                    let toolCallResult = ''
                    for (const [function_, value] of result) {
                      toolCallResult += `${function_}: ${value}\n`
                    }

                    messages.push({
                      content: toolCallResult,
                      // Результат функций (hasResponse) идёт с ролью из конфига (как и
                      // каталог/стейт выше). OpenRouter отвергает role:'tool' без
                      // tool_call_id (assistant отвечает текстом, не нативным tool
                      // calling) — при STATE_FUNCTIONS_MESSAGES_TYPE=system результат
                      // идёт как system-сообщение. Патч спеки home-functions §D2,
                      // довыполнен web-functions (приёмка 08.12.2026).
                      role: this.parameters.stateFunctionsMessagesType
                    })

                    return true
                  })) {
                    break
                  }
                }
              } catch (error) {
                this.logger.error(error)
                if (this.parameters.responseFormat) {
                  this.logger.warn('OPENAI_RESPONSE_FORMAT was set — if this error repeats, the model/backend may not support the requested response format')
                }
                await send({
                  data: {
                    directives: [],
                    finished: true,
                    shouldListen: false,
                    text: this.parameters.errorResponseText
                  },
                  type: 'partialResponse'
                })
                webSocket.close()
              }
            })
          }
        }
      } catch (error) {
        logger.error('Failed on WebSocket message handling: ', error)
      } finally {
        lock.release()
      }
    })
  }

  private async callFunctions (sessionId: string, metadata: object, functions: ExtendedFunctions,
    functionCalls: FunctionCall[], parentSpan: Span): Promise<[DirectiveResult[], Promise<void>[],
      Promise<[string, string]>[]]> {
    const directiveResults: DirectiveResult[] = []

    const noResponsePromises: Promise<void>[] = []
    const hasResponsePromises: Promise<[string, string]>[] = []

    for (const call of functionCalls) {
      const function_ = functions[call.name]
      if (!function_) {
        this.logger.warn(`Tried to call non-existent function '${call.name}'`)
        continue
      }

      if (function_.server instanceof DirectiveFunctionServer) {
        const directive = await function_.server.callDirectiveFunction(sessionId, metadata,
          call.name, call.arguments, parentSpan)
        if (!directive) {
          continue
        }
        directiveResults.push(directive)
        continue
      }

      if (function_.hasResponse && call.schedule) {
        this.logger.warn(`Tried to call function with resposing using schedule: '${call.schedule}'`)
        continue
      }

      if (function_.hasResponse) {
        hasResponsePromises.push((async () => {
          try {
            const arguments_ = function_.argumentsSchema.safeParse(call.arguments)
            if (!arguments_.success) {
              this.logger.warn(`Failed to parse arguments: '${call.name}' '${JSON.stringify(call.arguments)}' '${JSON.stringify(arguments_.error.issues)}'`)
              return [call.name, `Arguments parse error: ${JSON.stringify(arguments_.error.issues)}`]
            }
            return [call.name, await function_.server.callFunction(sessionId, metadata, call.name,
              arguments_.data, parentSpan)]
          } catch (error) {
            this.logger.warn(`Failed to call function '${call.name}' with parameters ${JSON.stringify(call.arguments)}: `, error)
            return [call.name, `Error: ${error}`]
          }
        })())
      } else {
        noResponsePromises.push((async () => {
          try {
            const arguments_ = function_.argumentsSchema.safeParse(call.arguments)
            if (!arguments_.success) {
              this.logger.warn(`Failed to parse arguments: '${call.name}' '${JSON.stringify(call.arguments)}' '${JSON.stringify(arguments_.error.issues)}'`)
              return
            }
            if (call.schedule) {
              (async () => {
                try {
                  this.logger.debug(`Calling ${call.name} with ${JSON.stringify(arguments_.data)} after ${call.schedule} milliseconds`)
                  await new Promise(resolve => setTimeout(resolve, call.schedule))
                  await function_.server.callFunction(sessionId, metadata, call.name, arguments_.data ?? {}, parentSpan)
                } catch (error) {
                  this.logger.warn(`Failed to call function '${call.name}' with parameters ${JSON.stringify(call.arguments)}: `, error)
                }
              })()
              return
            }
            await function_.server.callFunction(sessionId, metadata, call.name, arguments_.data ?? {}, parentSpan)
          } catch (error) {
            this.logger.warn(`Failed to call function '${call.name}' with parameters ${JSON.stringify(call.arguments)}: `, error)
          }
        })())
      }
    }

    return [directiveResults, noResponsePromises, hasResponsePromises]
  }

  private async getFunctions (sessionId: string, metadata: ProcessorProcessMetadata,
    functionServers: FunctionServer[], parentSpan: Span): Promise<ExtendedFunctions> {
    return startSpan({
      name: 'Requesting functions',
      op: 'get-functions',
      parentSpan
    }, async span => {
      const promises: Promise<[FunctionServer, Functions, undefined | unknown]>[] = []
      for (const server of functionServers) {
        promises.push((async () => {
          try {
            const functions = await server.getFunctions(sessionId, metadata, span)
            return [server, functions, undefined]
          } catch (error) {
            return [server, {}, error]
          }
        })())
      }
      const resultFunctions: ExtendedFunctions = {}
      const results = await Promise.all(promises)
      for (const [server, state, error] of results) {
        if (error) {
          this.logger.warn(`Function server ${server.getName()} returned error while fetching functions: `, error)
          continue
        }
        for (const [key, functionInfo] of Object.entries(state)) {
          if (resultFunctions[key]) {
            this.logger.warn(`Function server ${server.getName()} returned duplicate function entry '${key}'`)
            continue
          }
          resultFunctions[key] = {
            ...functionInfo,
            server
          }
        }
      }
      return resultFunctions
    })
  }

  private async getIndependentFunctions (functionServers: FunctionServer[], parentSpan: Span):
  Promise<ExtendedFunctions> {
    return startSpan({
      name: 'Requesting independent functions',
      op: 'get-functions',
      parentSpan
    }, async span => {
      const promises: Promise<[FunctionServer, Functions, undefined | unknown]>[] = []
      for (const server of functionServers) {
        promises.push((async () => {
          try {
            const functions = await server.getIndependentFunctions(span)
            return [server, functions, undefined]
          } catch (error) {
            return [server, {}, error]
          }
        })())
      }
      const resultFunctions: ExtendedFunctions = {}
      const results = await Promise.all(promises)
      for (const [server, state, error] of results) {
        if (error) {
          this.logger.warn(`Function server ${server.getName()} returned error while fetching independent functions: `, error)
          continue
        }
        for (const [key, functionInfo] of Object.entries(state)) {
          if (resultFunctions[key]) {
            this.logger.warn(`Function server ${server.getName()} returned duplicate function entry '${key}'`)
            continue
          }
          resultFunctions[key] = {
            ...functionInfo,
            server
          }
        }
      }
      return resultFunctions
    })
  }

  private async getIndependentState (parentSpan: Span): Promise<State> {
    return startSpan({
      name: 'Requesting independent state',
      op: 'get-independent-state',
      parentSpan
    }, async (span) => {
      const promises: Promise<[StateServer, State, undefined | unknown]>[] = []
      for (const server of this.parameters.stateServers) {
        promises.push((async () => {
          try {
            const state = await server.getIndependentState(span)
            return [server, state, undefined]
          } catch (error) {
            return [server, {}, error]
          }
        })())
      }
      const resultState: State = {}
      const results = await Promise.all(promises)
      for (const [server, state, error] of results) {
        if (error) {
          this.logger.warn(`State server ${server.getName()} returned error: `, error)
          continue
        }
        for (const [key, stateEntry] of Object.entries(state)) {
          if (resultState[key]) {
            this.logger.warn(`State server ${server.getName()} returned duplicate state entry '${key}'`)
            continue
          }
          resultState[key] = stateEntry
        }
      }
      return resultState
    })
  }

  private async getState (sessionId: string, metadata: ProcessorProcessMetadata, parentSpan: Span): Promise<State> {
    return startSpan({
      name: 'Requesting state',
      op: 'get-state',
      parentSpan
    }, async span => {
      const promises: Promise<[StateServer, State, undefined | unknown]>[] = []
      for (const server of this.parameters.stateServers) {
        promises.push((async () => {
          try {
            const state = await server.getState(sessionId, metadata.internal, span)
            return [server, state, undefined]
          } catch (error) {
            return [server, {}, error]
          }
        })())
      }

      let resultState: State = {}
      const results = await Promise.all(promises)
      for (const [server, state, error] of results) {
        if (error) {
          this.logger.warn(`State server ${server.getName()} returned error: `, error)
          continue
        }
        for (const [key, stateEntry] of Object.entries(state)) {
          if (resultState[key]) {
            this.logger.warn(`State server ${server.getName()} returned duplicate state entry '${key}'`)
            continue
          }
          resultState[key] = stateEntry
        }
      }

      resultState = {
        ...resultState,
        ...metadata.readyToUse
      }

      return resultState
    })
  }
}

function parseFunctionCall (rawCall: unknown): FunctionCall | null {
  const call = functionCallType.parse(rawCall)
  return {
    arguments: call.args ?? null,
    name: call.name,
    ...(call.schedule
      ? {
          schedule: parseSchedule(call.schedule)
        }
      : {})
  }
}

// specs/dialog-log: raw-ответ LLM кладём в лог разобранным JSON-ом;
// если модель нарушила JSON-контракт — оставляем как строку.
function parseRawResponseForLog (content: string): unknown {
  try {
    return JSON.parse(content)
  } catch {
    return content
  }
}

function parseLLMResponse (rawResponse: unknown): StructuredResponse {
  const response = llmResponseType.parse(rawResponse)
  return {
    canCache: response.can_cache ?? false,
    functionCalls: response.function_calls?.map(call => parseFunctionCall(call))?.filter(item => item !== null) ?? [],
    requireMoreInput: response.continue_dialog ?? false,
    text: response.text ?? ''
  }
}

// Патч: LLM иногда нарушает формат (начинает ответ текстом, оборачивает JSON
// в markdown-забор). Пробуем достать объект из ответа, иначе весь ответ —
// обычный текст (без функций, без продолжения диалога, без кеша).
function parseTolerantLLMResponse (responseContent: string): StructuredResponse {
  try {
    return parseLLMResponse(JSON.parse(responseContent))
  } catch {
    const start = responseContent.indexOf('{')
    const end = responseContent.lastIndexOf('}')
    if (start !== -1 && end > start) {
      try {
        return parseLLMResponse(JSON.parse(responseContent.slice(start, end + 1)))
      } catch {
        // не JSON даже внутри — ниже отдаём как текст
      }
    }
    return {
      canCache: false,
      functionCalls: [],
      requireMoreInput: false,
      text: responseContent.trim()
    }
  }
}

function parseSchedule (schedule: string): number {
  const parts = schedule.split(' ').filter(Boolean)
  let result = 0
  for (const part of parts) {
    let matched = false
    for (const { coefficient, regex } of scheduleTimeRegexes) {
      const match = part.match(regex)
      if (!match) {
        continue
      }
      matched = true
      result += coefficient * Number.parseFloat(match.groups?.value ?? '0')
    }
    if (!matched) {
      logger.warn(`Failed to parse 'schedule' part from LLM: '${part}'`)
    }
  }
  return result
}
