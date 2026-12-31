# translate-bridge (Hardened Zero-API Local Edition)

A Claude Code Mod derived from MIT-licensed `xiaobaaaa/translate-bridge` that gives you a seamless Chinese-English bilingual workflow while keeping **100% pure English isolation** from Claude.

## How It Works

- **Before Claude sees your prompt**: Any prompt containing Chinese characters outside code spans is translated to pure English via the local zero-API bridge (`http://127.0.0.1:18787/v1`). On fatal translation failure, the prompt is dropped (`{ drop: true }`) rather than leaking Chinese to Claude.
- **After Claude replies**: Claude's raw English response and multi-turn session history stay 100% untouched (preserving Prompt Caching, Thinking signatures, and tool calls), while the terminal UI renders English and Simplified Chinese side-by-side with code blocks left intact.

## Commands Inside Claude Code

- `/translate on` — Bilingual mode (default)
- `/translate translation-first` — Put Simplified Chinese above English
- `/translate original-first` — Put English above Simplified Chinese
- `/translate only` — Show Simplified Chinese only
- `/translate off` — Pause translation
- `/translate status` — Check active mode and provider
- `/translate provider <local|zhipu|deepseek|qwen|openai|openrouter|ollama|default>` — Switch translation backend
