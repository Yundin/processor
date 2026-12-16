import type { ResponseFormatJSONObject, ResponseFormatJSONSchema } from 'openai/resources/shared'

export const llmResponseJsonSchema: { [key: string]: unknown } = {
  additionalProperties: false,
  properties: {
    can_cache: {
      description: 'true ONLY when no outside state was used and continue_dialog is false',
      type: 'boolean'
    },
    continue_dialog: {
      description: 'true when the dialog must be continued after this reply',
      type: 'boolean'
    },
    function_calls: {
      description: 'Function calls to execute right now; empty array when none',
      items: {
        properties: {
          args: {
            description: "Arguments object matching the function's JSON schema; pass {} when the function takes no parameters",
            type: 'object'
          },
          name: {
            description: 'Function name exactly as listed in the available functions',
            type: 'string'
          }
        },
        required: ['args', 'name'],
        type: 'object'
      },
      type: 'array'
    },
    text: {
      description: 'Reply text for the user',
      type: 'string'
    }
  },
  required: ['function_calls', 'text', 'continue_dialog', 'can_cache'],
  type: 'object'
}

export type ResponseFormatMode = 'json_object' | 'json_schema' | 'none'

export type ResponseFormatParameter = ResponseFormatJSONObject | ResponseFormatJSONSchema

export function buildResponseFormat (mode: ResponseFormatMode): ResponseFormatParameter | undefined {
  switch (mode) {
    case 'json_object': {
      return { type: 'json_object' }
    }
    case 'json_schema': {
      return {
        json_schema: {
          name: 'response',
          schema: llmResponseJsonSchema,
          strict: false
        },
        type: 'json_schema'
      }
    }
    default: {
      return undefined
    }
  }
}
