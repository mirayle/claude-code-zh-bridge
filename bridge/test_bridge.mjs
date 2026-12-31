#!/usr/bin/env node
/**
 * Integration & unit test for local free-translate OpenAI-compatible bridge.
 */
import assert from 'node:assert/strict'

const BASE = process.env.BRIDGE_URL || 'http://127.0.0.1:18787/v1'

async function call(system, user, asJson = false) {
  const res = await fetch(`${BASE}/chat/completions`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: 'Bearer local-free-bridge' },
    body: JSON.stringify({
      model: 'free-translate',
      stream: false,
      messages: [
        { role: 'system', content: system },
        { role: 'user', content: user },
      ],
      ...(asJson ? { response_format: { type: 'json_object' } } : {}),
    }),
  })
  const rawText = await res.text()
  assert.equal(res.status, 200, `Expected HTTP 200, got ${res.status}: ${rawText}`)
  const data = JSON.parse(rawText)
  return data.choices[0].message.content
}

async function main() {
  // 1. Health check
  const health = await fetch(BASE.replace(/\/v1$/, '/health')).then(r => r.json())
  assert.equal(health.status, 'ok')
  console.log('[PASS] /health:', JSON.stringify(health))

  // 2. Chinese + English mixed coding prompt -> Pure English, preserving path/flag/identifier
  const mixedPrompt =
    '帮我检查一下 /workspace/demo-project/train.py 里的 `batch_size` 和 `--lr=1e-4` 为什么会报 OOM 错误？'
  const en = await call(
    'You translate a message that a user wrote to an AI coding assistant into English. The message is most likely in Simplified Chinese.',
    mixedPrompt,
  )
  console.log('[TEST 2] CN->EN:', en)
  assert.ok(!/\p{Script=Han}/u.test(en), `Leaked Chinese characters in English output: ${en}`)
  assert.ok(en.includes('/workspace/demo-project/train.py'), 'File path corrupted')
  assert.ok(en.includes('`batch_size`'), 'Inline code corrupted')
  assert.ok(en.includes('`--lr=1e-4`'), 'CLI flag corrupted')
  console.log('[PASS] Mixed prompt -> pure English with code/paths preserved')

  // 3. Reply blocks JSON mode -> Simplified Chinese, preserving markdown & inline code & paths
  const blocks = [
    '### Root Cause',
    'The memory spike happens in `train_epoch()` inside /workspace/demo-project/train.py when `--batch-size=64` is used.',
    '- Reduce `batch_size` or enable gradient accumulation.\n- Call `torch.cuda.empty_cache()` after validation.',
  ]
  const rawBlocksOut = await call(
    'You translate markdown blocks from an AI coding assistant\'s reply into Simplified Chinese. Reply with a JSON object {"blocks": [...]} holding exactly as many strings.',
    JSON.stringify(blocks),
    true,
  )
  const parsed = JSON.parse(rawBlocksOut)
  console.log('[TEST 3] EN->ZH blocks:', JSON.stringify(parsed, null, 2))
  assert.equal(parsed.blocks.length, blocks.length)
  assert.ok(parsed.blocks[0].startsWith('### '), 'Heading prefix lost')
  assert.ok(parsed.blocks[1].includes('`train_epoch()`'), 'Inline code lost in block 1')
  assert.ok(parsed.blocks[1].includes('/workspace/demo-project/train.py'), 'Path lost in block 1')
  assert.ok(parsed.blocks[1].includes('`--batch-size=64`'), 'Flag lost in block 1')
  assert.ok(parsed.blocks[2].includes('- ') && parsed.blocks[2].includes('`torch.cuda.empty_cache()`'), 'List or code lost in block 2')
  assert.ok(/\p{Script=Han}/u.test(parsed.blocks[1]), 'Expected Chinese translation in block 1')
  console.log('[PASS] JSON blocks EN->ZH with Markdown & code preserved')

  // 4. Tool step label mode
  const label = await call(
    'You translate a short status label from an AI coding tool into Simplified Chinese. Output one line, only the translation.',
    'Check git status and inspect train.py',
  )
  console.log('[TEST 4] Label EN->ZH:', label)
  assert.ok(!label.includes('\n'), 'Label should be single line')
  assert.ok(label.includes('train.py'), 'Filename in label corrupted')
  assert.ok(/\p{Script=Han}/u.test(label), 'Expected Chinese in label')
  console.log('[PASS] Tool label EN->ZH')

  console.log('\nALL BRIDGE TESTS PASSED!')
}

main().catch(err => {
  console.error('[FAIL]', err)
  process.exit(1)
})
