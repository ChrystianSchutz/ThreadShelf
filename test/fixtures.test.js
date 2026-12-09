import { describe, it } from 'node:test';
import assert from 'node:assert';
import { readFile } from 'fs/promises';
import { join } from 'path';
import { fileURLToPath } from 'url';
import { parseConversationGroups, parseFile } from '../src/parser.js';

const __dirname = fileURLToPath(new URL('.', import.meta.url));
const fixturesDir = join(__dirname, 'fixtures');

const cases = [
  {
    name: 'Codex session',
    file: 'codex-session.jsonl',
    expected: [{ user: 'Find the sample parser.' }, { ai: 'The sample parser is local.' }],
  },
  {
    name: 'Claude Code session',
    file: 'claude-code-session.jsonl',
    expected: [{ user: 'Explain the fixture.' }, { ai: 'It uses synthetic data.' }],
  },
  {
    // Synthetic rollout in the real Codex shape: developer messages, an injected
    // AGENTS.md + <environment_context> user message, event_msg/reasoning/tool
    // records and a <turn_aborted> marker. Only the user's own prompts are turns.
    name: 'Codex rollout with injected context',
    file: 'codex-rollout-realistic.jsonl',
    expected: [
      {
        user: 'Why does the date parser reject 2026-02-30? Zażółć 漢字 🔐.',
        createdAt: '2026-11-02T09:00:01.000Z',
      },
      {
        ai: 'February 30 does not exist, so the calendar check rejects it.',
        createdAt: '2026-11-02T09:00:04.000Z',
      },
      { user: 'Add a test for leap years.', createdAt: '2026-11-02T09:01:05.000Z' },
      {
        ai: 'Added a test for 2024-02-29 and 2023-02-29.',
        createdAt: '2026-11-02T09:01:09.000Z',
      },
      // Injected context and a prompt in one message: only the prompt stays.
      { user: 'Now check the time parser too.', createdAt: '2026-11-02T09:02:00.000Z' },
      {
        ai: 'The time parser accepts 24:00; it should not.',
        createdAt: '2026-11-02T09:02:04.000Z',
      },
      // User-authored markup is kept.
      {
        user: '<review_request>\nCheck src/date.ts for off-by-one errors.\n</review_request>',
        createdAt: '2026-11-02T09:03:00.000Z',
      },
      { ai: 'No off-by-one errors in src/date.ts.', createdAt: '2026-11-02T09:03:06.000Z' },
      // A known wrapper the user typed (logged as a user_message event) is kept too.
      {
        user: '<user_instructions>\nPrefer tabs in this repo.\n</user_instructions>',
        createdAt: '2026-11-02T09:04:00.000Z',
      },
      { ai: 'Noted: tabs.', createdAt: '2026-11-02T09:04:02.000Z' },
    ],
  },
  {
    // Synthetic Claude Code transcript: slash-command records (no isMeta), a
    // compaction summary, a sidechain message, thinking/tool_use/tool_result blocks.
    name: 'Claude Code transcript with commands and compaction',
    file: 'claude-code-realistic.jsonl',
    expected: [
      {
        user: 'Explain the retry loop in sync.ts. Gęślą jaźń, 日本語.',
        createdAt: '2026-11-03T10:00:10.000Z',
      },
      {
        ai: 'sync() retries three times with a fixed delay.',
        model: 'claude-test-model',
        createdAt: '2026-11-03T10:00:15.000Z',
      },
      { user: 'Make the delay exponential.', createdAt: '2026-11-03T11:00:05.000Z' },
      {
        ai: 'The delay now doubles after each failed attempt.',
        model: 'claude-test-model',
        createdAt: '2026-11-03T11:00:09.000Z',
      },
      // A slash command keeps the arguments the user typed.
      { user: '/review only the retry code', createdAt: '2026-11-03T11:01:00.000Z' },
      {
        ai: 'The retry code looks correct.',
        model: 'claude-test-model',
        createdAt: '2026-11-03T11:01:05.000Z',
      },
      // A prompt that merely starts with a command-like tag is the user's.
      {
        user: '<command-example>npm run check</command-example> fails on Windows. Why?',
        createdAt: '2026-11-03T11:02:00.000Z',
      },
      {
        ai: 'A lock test races on Windows.',
        model: 'claude-test-model',
        createdAt: '2026-11-03T11:02:05.000Z',
      },
      // Command output and a prompt in one message: only the prompt stays.
      { user: 'Summarize what changed today.', createdAt: '2026-11-03T11:03:00.000Z' },
      {
        ai: 'Exponential retry delay in sync.ts.',
        model: 'claude-test-model',
        createdAt: '2026-11-03T11:03:04.000Z',
      },
      { user: '!git status --short', createdAt: '2026-11-03T11:04:00.000Z' },
    ],
  },
  {
    name: 'Gemini multilingual fixture',
    file: 'gemini-polish.json',
    expected: [
      {
        user: 'Cześć, przygotuj anonimowy plan nauki. Uwzględnij: łódź, żółć, gęślą jaźń. 中文: 你好，测试搜索。日本語: こんにちは。Español: acción, niño, pingüino.',
      },
      {
        thinking:
          'Najpierw rozbijam prośbę na cele, ograniczenia i format odpowiedzi. العربية: مرحبا. Symbols: §, €, ™, ✓.',
        model: 'models/gemini-test',
      },
      {
        ai: 'Plan: 1. Zbierz materiały. 2. Ustal priorytety. 3. Sprawdź postępy po tygodniu. Emoji smoke: 🚀 🔒 🧪.',
        model: 'models/gemini-test',
      },
    ],
  },
  {
    // Anonymized snapshot of AI Studio's undocumented Imagen history shape.
    name: 'Gemini Imagen fixture',
    file: 'gemini-imagen.json',
    expected: [
      {
        user: 'Stwórz anonimową mapę ruin. Znaki testowe: zażółć, 漢字, 🔐.',
      },
      {
        ai: '[image]',
        model: 'models/imagen-test',
      },
      {
        user: 'Dodaj więcej zieleni i kamienny most.',
      },
      {
        ai: '[image]',
        model: 'models/imagen-test',
      },
    ],
  },
  {
    name: 'Anthropic multilingual fixture',
    file: 'anthropic-polish.json',
    expected: [
      {
        user: 'Wytłumacz różnicę między testem jednostkowym a integracyjnym. Dodaj japoński przykład: 東京でテストを書く.',
      },
      {
        ai: 'Test jednostkowy sprawdza małą funkcję w izolacji. Test integracyjny sprawdza współpracę kilku elementów. 中文例子：解析器和索引器一起工作。',
        model: 'claude-test',
      },
    ],
  },
  {
    // Current Anthropic exports store project conversations in individual files
    // with `messages[].content.content`, separate from `conversations.json`.
    name: 'Anthropic project-conversation snapshot',
    file: 'anthropic-project-snapshot.json',
    expected: [
      {
        user: 'Zaplanuj bezpieczny test parsera. Znaki: zażółć gęślą jaźń, 漢字, 🔐.',
        createdAt: '2026-06-10T08:00:00.000Z',
      },
      {
        ai: 'Użyj małego syntetycznego pliku i sprawdź role, daty oraz Unicode.',
        createdAt: '2026-06-10T08:02:00.000Z',
      },
    ],
  },
  {
    name: 'OpenAI multilingual fixture',
    file: 'openai-polish.json',
    expected: [
      {
        user: 'Napisz krótką notatkę o bezpieczeństwie eksportów rozmów. Dodaj: zażółć, contraseña, corazón, mañana.',
        createdAt: '2026-02-02T02:40:00.000Z',
      },
      {
        ai: 'Eksporty rozmów powinny być traktowane jak dane prywatne: usuń dane osobowe, hasła i identyfikatory. También conserva Unicode correctamente: ¿Qué tal? ¡Bien!',
        model: 'gpt-test-response',
        createdAt: '2026-02-02T02:40:01.000Z',
      },
    ],
  },
  {
    name: 'OpenRouter multilingual fixture',
    file: 'openrouter-polish.json',
    expected: [
      {
        user: 'Jak zanonimizować historię rozmów przed testami? Użyj: gęś, 数据, かな, español, مرحبا.',
      },
      {
        ai: 'Zastąp nazwy, maile, tokeny i ścieżki neutralnymi wartościami. Zachowaj strukturę formatu oraz reprezentatywne znaki: 漢字, ひらがな, ñ, ç, ü, 🔐.',
        model: 'openrouter/test-model',
      },
    ],
  },
  {
    // Snapshot shape from LM Studio 0.4.x (.lmstudio/conversations/*.conversation.json).
    // Format is undocumented/unstable; this fixture pins the shape we tested against.
    name: 'LM Studio multilingual fixture',
    file: 'lmstudio-polish.json',
    expected: [
      {
        user: 'Jak bezpiecznie eksportować historię? Dodaj: zażółć, 数据, かな, español, مرحبا.',
        createdAt: '2023-11-14T22:13:20.000Z',
      },
      {
        thinking: 'Rozbijam prośbę na kroki. 漢字 test.',
        model: 'lmstudio-test-model',
        createdAt: '2023-11-14T22:13:20.000Z',
      },
      {
        ai: 'Zastąp dane osobowe neutralnymi wartościami. Zachowaj Unicode: ñ, ç, ü, 🔐.',
        model: 'lmstudio-test-model',
        createdAt: '2023-11-14T22:13:20.000Z',
      },
    ],
  },
  {
    // Anonymized snapshot of a Grok (x.ai) account export (prod-grok-backend.json):
    // nested `conversations[].{conversation, responses[].response}` with MongoDB
    // extended-JSON timestamps and reasoning in `agent_thinking_traces`.
    name: 'Grok multilingual fixture',
    file: 'grok-polish.json',
    expected: [
      {
        user: 'Wyjaśnij, jak działa eksport Grok. Dodaj znaki: zażółć gęślą jaźń, 漢字, 🔐.',
        createdAt: '2026-02-13T16:26:40.000Z',
      },
      {
        thinking: 'Rozkładam pytanie na kroki. 中文测试。',
        model: 'grok-test-model',
        createdAt: '2026-02-13T16:27:40.000Z',
      },
      {
        ai: 'Eksport Grok to JSON z polami conversations i responses. Unicode: ñ, ç, ü, 日本語.',
        model: 'grok-test-model',
        createdAt: '2026-02-13T16:27:40.000Z',
      },
    ],
  },
  {
    // Anonymized snapshot of a REAL LM Studio 0.4.x file: assistant multiStep with a
    // single answer contentBlock (no "thinking" step) plus a debugInfoBlock that must
    // be skipped; user message has `edited: true`. Mirrors the exact shape we hit.
    name: 'LM Studio real-shape fixture (no thinking step)',
    file: 'lmstudio-snapshot.json',
    expected: [
      {
        user: 'Napisz krótki wiersz o kodzie. Znaki: zażółć gęślą jaźń, 漢字, 🔐.',
        createdAt: '2026-01-25T15:15:10.330Z',
      },
      {
        ai: 'Kod płynie jak rzeka nocą; ñ, ç, ü, 日本語.',
        model: 'llama-test-model',
        createdAt: '2026-01-25T15:15:10.330Z',
      },
    ],
  },
  {
    // Real LM Studio histories can keep 2-4 alternative assistant versions and
    // technical status/citation/debug steps. Only `currentlySelected` is a turn.
    name: 'LM Studio selected-version snapshot',
    file: 'lmstudio-versions-snapshot.json',
    expected: [
      {
        user: 'Wybierz aktywną wersję odpowiedzi. Znaki: zażółć gęślą jaźń, 日本語, 🔐.',
        createdAt: '2026-02-08T00:00:00.000Z',
      },
      {
        thinking: 'Sprawdzam wybraną wersję bez ujawniania prywatnych danych.',
        model: 'selected-test-model',
        createdAt: '2026-02-08T00:00:00.000Z',
      },
      {
        ai: 'To jest aktywna odpowiedź: ñ, ç, ü, 中文.',
        model: 'selected-test-model',
        createdAt: '2026-02-08T00:00:00.000Z',
      },
    ],
  },
];

describe('anonymized export fixtures', () => {
  for (const testCase of cases) {
    it(`parses ${testCase.name}`, async () => {
      const result = await parseFile(join(fixturesDir, testCase.file));
      assert.strictEqual(result.error, undefined);
      assert.deepStrictEqual(result.turns, testCase.expected);
    });
  }

  it('titles agent sessions by the first real prompt, not injected context', async () => {
    for (const [file, key, title] of [
      [
        'codex-rollout-realistic.jsonl',
        'codex:0f1e2d3c-4b5a-4968-8776-655443322110',
        'Why does the date parser reject 2026-02-30? Zażółć 漢字 🔐.',
      ],
      [
        'claude-code-realistic.jsonl',
        'claude-code:7d6c5b4a-3928-4170-8e6f-5d4c3b2a1908',
        'Explain the retry loop in sync.ts. Gęślą jaźń, 日本語.',
      ],
    ]) {
      const raw = await readFile(join(fixturesDir, file), 'utf8');
      const { conversations, error } = parseConversationGroups(raw);
      assert.strictEqual(error, undefined);
      assert.deepStrictEqual(
        conversations.map((c) => [c.key, c.title]),
        [[key, title]],
      );
      const text = JSON.stringify(conversations);
      for (const leaked of [
        'AGENTS.md',
        'environment_context',
        '<cwd>',
        'turn_aborted',
        'permissions instructions',
        'command-name',
        'command-message',
        'local-command',
        'continued from a previous conversation',
        'Subagent task',
        'Expanded review template',
        '<bash-',
        'synthetic shell output',
      ])
        assert.ok(!text.includes(leaked), `${file} leaked injected context: ${leaked}`);
    }
  });

  it('drops only exact technical records when no user_message evidence exists', () => {
    const codex = [
      { type: 'session_meta', payload: { id: 's1' } },
      ...[
        '<environment_context>\n  <cwd>C:\\x</cwd>\n</environment_context>',
        '<turn_aborted>\nInterrupted.\n</turn_aborted>',
        '<review_request>\nLook at parser.ts.\n</review_request>',
        '<environment_context>not closed',
        '<turn_aborted>a</turn_aborted> and <turn_aborted>b</turn_aborted> extra',
      ].map((text) => ({
        type: 'response_item',
        payload: { type: 'message', role: 'user', content: [{ type: 'input_text', text }] },
      })),
    ];
    assert.deepStrictEqual(
      parseConversationGroups(codex.map((r) => JSON.stringify(r)).join('\n')).conversations[0]
        .turns,
      [
        { user: '<review_request>\nLook at parser.ts.\n</review_request>' },
        { user: '<environment_context>not closed' },
        { user: '<turn_aborted>a</turn_aborted> and <turn_aborted>b</turn_aborted> extra' },
      ],
    );
    const claude = [
      '<command-name>/model</command-name>\n<command-message>model</command-message>\n<command-args></command-args>',
      '<local-command-stderr>boom</local-command-stderr>',
      '<command-name>/x</command-name> and then my own question',
      '<command-args>typed</command-args>',
      '<command-name>What is this tag?</command-name>',
      '<local-command-stdout><command-args>not typed</command-args></local-command-stdout>',
    ].map((content) => ({
      type: 'user',
      sessionId: 's2',
      message: { role: 'user', content },
    }));
    assert.deepStrictEqual(
      parseConversationGroups(claude.map((r) => JSON.stringify(r)).join('\n')).conversations[0]
        .turns,
      [
        { user: '<command-name>/x</command-name> and then my own question' },
        { user: '<command-args>typed</command-args>' },
        { user: '<command-name>What is this tag?</command-name>' },
      ],
    );
  });

  it('associates authored Codex text only with its own message', () => {
    const instructions = '<user_instructions>Use tabs.</user_instructions>';
    const context = '<environment_context>Demo</environment_context>';
    const msg = (...blocks) => ({
      type: 'response_item',
      payload: {
        type: 'message',
        role: 'user',
        content: blocks.map((text) => ({ type: 'input_text', text })),
      },
    });
    const typed = (message) => ({ type: 'event_msg', payload: { type: 'user_message', message } });
    const tagged = msg(context, instructions);
    tagged.payload.internal_chat_message_metadata_passthrough = {
      content_item_kinds: ['environments.environment_context', 'user.text'],
    };
    const prompt = instructions + 'Check the parser.';
    const records = [
      { type: 'session_meta', payload: { id: 's1' } },
      msg(context),
      msg(instructions, 'Check the parser.'),
      typed(prompt),
      msg(context),
      typed(context),
      tagged,
      msg(context, instructions),
      {
        type: 'event_msg',
        payload: {
          type: 'item_completed',
          item: { type: 'UserMessage', content: [{ type: 'text', text: instructions }] },
        },
      },
    ];
    const { conversations, error } = parseConversationGroups(
      records.map((r) => JSON.stringify(r)).join('\n'),
    );
    assert.strictEqual(error, undefined);
    assert.strictEqual(conversations[0].title, prompt);
    assert.deepStrictEqual(
      conversations[0].turns.map((t) => t.user),
      [prompt, context, instructions, instructions],
    );
  });

  it('preserves representative Unicode across all fixture formats', async () => {
    const parsed = await Promise.all(
      cases.map((testCase) => parseFile(join(fixturesDir, testCase.file))),
    );
    const corpus = parsed
      .flatMap((result) => result.turns)
      .map((turn) => turn.user || turn.thinking || turn.ai || '')
      .join('\n');

    for (const token of [
      'łódź',
      '你好',
      'こんにちは',
      '東京',
      'contraseña',
      '¿Qué tal?',
      'مرحبا',
      '漢字',
      '🔐',
      '🚀',
    ]) {
      assert.ok(corpus.includes(token), `Missing Unicode token: ${token}`);
    }
  });
});
