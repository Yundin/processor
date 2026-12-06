# processor

Processor for voice agent speaker servers that uses local hosted LLM

Docs ([en](https://v3rt3p.github.io/en/services/processor.html)/[ru](https://v3rt3p.github.io/ru/services/processor.html))

### Response format

Set `OPENAI_RESPONSE_FORMAT` to ask the backend to guarantee a JSON reply:

- `none` (default) — no `response_format` is sent;
- `json_object` — widely supported «JSON mode»: valid JSON, no schema;
- `json_schema` — structured outputs: the reply must match the built-in
  response schema (mirrors the default prompt contract). Needs model/backend
  support (OpenRouter: `supported_parameters=structured_outputs`, enable
  `require_parameters` in provider preferences). Sent with `strict: false`
  because function args are dynamic.
