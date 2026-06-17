# TestDuel — спецификация MVP v0.2

**Что это:** локальный оркестратор, в котором две разные LLM (GPT-writer и Claude-reviewer) в цикле пишут и кросс-валидируют автотесты для JS/TS проекта. Финальный арбитр — реальный прогон тестов, а не мнение модели.
**Версия:** 0.2 · **`generated_at`:** проставляется автоматически в рантайме (не хардкодим дату).
**Статус:** свёл твою валидацию и v0.1 в один финальный план.

---

## 0. Что изменилось от v0.1 (и почему)

Твоя валидация принята почти целиком — вот вердикт по каждому пункту:

| Правка | Вердикт | Что сделано в v0.2 |
|---|---|---|
| Stryker не на каждом раунде | ✅ верно | staged gates: fast каждый раунд, Stryker только на candidate-final (§4, §6) |
| Не абсолютные 90/80 на юнит | ✅ верно | coverage по **delta на target**, не глобально (§6) |
| Objective gates считает orchestrator, не Claude | ✅✅ ключевое | Claude больше **не возвращает метрики**, только `evidence`; истина в `run_result` (§5) |
| `approve` + `major` противоречивы | ✅ верно | инвариант: `blocker/major>0 → request_changes`, валидируется оркестратором (§5.3) |
| Custom-mutant tie-breaker — не MVP | ✅ согласен | используем **уже выживших** мутантов из Stryker; синтез мутанта → roadmap (§7, §12) |
| Нужен plan-first | ✅ верно | фаза «план → ревью плана» до кода (§4) |

Плюс мои добавления поверх твоего ревью:

1. **Flaky-гейт.** Fast-прогон гоняет targeted-тесты **дважды**; расхождение → reject. Дёшево, ловит недетерминизм до спора.
2. **Статик-гейты не руками, а ESLint.** `no .only / no skip / no empty assertions` — это готовые правила `eslint-plugin-vitest` (`no-focused-tests`, `no-disabled-tests`, `expect-expect`). Не пишем свой AST-парсер.
3. **Coverage-delta — это анти-регресс, а не метрика качества.** Если у target ещё нет тестов, baseline = 0 и `delta ≥ 0` проходит тривиально. Поэтому **реальный гейт качества — mutation score на target**, а delta лишь страхует от ухудшения.
4. **Модели — только из конфига.** Не хардкодим `gpt-5.5` / `claude-opus-4`: лайны версий меняются. На этапе setup проверяем актуальные ID и кладём в `testduel.config.yaml` (резолвер модели).
5. **Дата.** Мелочь из твоего ревью: не хардкодим — `generated_at` в рантайме.

---

## 1. Цель и scope

Автоматически покрыть JS/TS код качественными тестами через диалог двух моделей, где факты решает раннер.

**В scope MVP:**

```text
JS/TS project · Vitest · локальный репозиторий
один target-файл за раз
no production code changes (writer трогает только тест-файлы)
no GitHub · no Docker · no UI
```

**Вне scope (→ roadmap §12):** мульти-файл/весь репозиторий, GitHub PR, Docker-sandbox, веб-дашборд, свап ролей, синтез кастомных мутантов.

---

## 2. Ключевой принцип: объективный судья

> Две LLM, спорящие между собой, легко приходят к согласию, которое неверно. Поэтому источник истины по фактам — **оркестратор + раннер кода, а не модель.**

| Кто судит | Что оценивает | Чем меряется |
|---|---|---|
| **Orchestrator + Runner (объективно)** | Тесты проходят? Не сломан ли прод? Покрытие выросло? Ловят ли тесты баги? | vitest, eslint, coverage-delta, **mutation score** (Stryker) |
| **Две LLM (субъективно)** | Читаемость, осмысленность ассертов, полнота кейсов, over-mocking, флаки-риски | спор по рубрике + ссылки на `evidence` |

**Mutation testing — сердце объективной части.** Stryker ломает исходник (меняет `>`→`>=`, инвертирует условия, удаляет строки) и проверяет, упадёт ли тест. Выживший мутант = непокрытое поведение. Это отсеивает пустышки (`toBeDefined()` на всё), которые дают coverage, но ничего не валидируют.

**Жёсткое правило v0.2:** Claude **не сообщает числа** (coverage/mutation). Он только ссылается на `evidence` (например `survived_mutant:M3`). Сами числа считает `sandbox.js` и хранит `run_result`. Это убирает риск галлюцинации метрик и делает согласие модели вторичным по отношению к фактам.

---

## 3. Архитектура и компоненты

```
                    ┌─────────────────────────────────────────────┐
                    │                 ORCHESTRATOR                  │
                    │  state machine (не LLM): фазы, раунды,        │
                    │  валидация инвариантов, расчёт gates,         │
                    │  единственный источник истины по метрикам     │
                    └────┬──────────────┬──────────────┬───────────┘
            plan/code    │    review     │     run      │
                         ▼               ▼              ▼
                ┌─────────────┐  ┌──────────────┐  ┌──────────────────┐
                │ writer-     │  │ reviewer-    │  │     sandbox      │
                │ openai.js   │  │ claude.js    │  │ vitest · eslint  │
                │ (2 режима:  │  │ (2 режима:   │  │ coverage·stryker │
                │ plan/code)  │  │ plan/code)   │  │ → run_result     │
                └─────────────┘  └──────────────┘  └──────────────────┘
```

Модули (см. §9 структуру):

- **orchestrator.js** — цикл §4, валидация инварианта §5.3, вызов gates.
- **sandbox.js** — копия проекта во temp, применяет тест-файл, гоняет vitest/eslint/coverage/stryker, парсит в `run_result`. **Единственный, кто производит числа.**
- **gates.js** — детерминированные проверки §6 + тай-брейкер §7.
- **writer-openai.js / reviewer-claude.js** — обёртки API со structured output (JSON Schema).
- **schemas.js** — zod-схемы для writer/reviewer/run_result (валидируем ответы моделей).
- **context-builder.js** — собирает минимальный контекст на вызов (код target + текущий тест + краткий run_result), без всего репозитория.

---

## 4. Протокол цикла (v0.2)

Один target за раз. Plan-first, затем code-loop со staged-гейтами.

```text
для target (MVP: задаётся вручную, напр. src/math.ts):

  0. BASELINE
     run = Sandbox.fast(target)            # проект green ДО AI? иначе стоп.

  1. PLAN  (дёшево, без кода)
     plan = GPT.plan(target, rules)        # намерение: поведение, кейсы, ассерты
     pv   = Claude.reviewPlan(plan, rules)
     while pv == request_changes and planRound < max_plan_rounds:
         plan = GPT.replan(pv); pv = Claude.reviewPlan(plan, rules)

  2. CODE-LOOP
     test = GPT.writeTest(target, plan, rules)
     round = 0
     loop:
        # --- fast gates (каждый раунд, дёшево) ---
        run = Sandbox.fast(target, test)   # vitest targeted ×2 (flaky) + eslint static
        if not run.tests_pass or not run.static_ok:
            test = GPT.fix(run); round++; continue   # объективный провал → спор не нужен

        # --- субъективное ревью (на зелёном) ---
        verdict = Claude.reviewCode(target, test, run, rules)   # БЕЗ чисел, только evidence
        Orchestrator.validateInvariant(verdict)                 # major ⇒ request_changes

        if verdict == approve:
            # --- candidate-final gates (дорого, только тут) ---
            cand = Sandbox.candidateFinal(target, test)  # coverage-delta + targeted Stryker
            if Gates.pass(cand):
                commit(test); break                       # ✅ КОНСЕНСУС
            else:
                # модель сказала ок, но факты — нет: оркестратор сам делает findings
                verdict = Gates.findingsFrom(cand)        # из survived mutants / coverage gaps

        round++
        if round >= max_rounds: tiebreak(target, test, run, verdict); break
        reply   = GPT.respond(verdict)         # по каждому finding: accept / reject+rationale
        if reply has reject:
            verdict = Claude.reconsider(reply) # уступает (снимает) или держится
        test = reply.files ?? test
```

Почему так:

- **Plan-first** отсекает плохое направление до генерации кода — самый дешёвый фильтр.
- **Stryker только на candidate-final** — mutation дорогой; не гоняем на каждую мелкую правку.
- **Объективный провал не идёт в спор.** Если тесты красные / есть `.only` / нет ассертов — это не предмет дискуссии, writer чинит сразу.
- **Если Claude approve, но gates красные** — оркестратор сам синтезирует findings из выживших мутантов и дыр покрытия. Истину держит раннер, а не согласие моделей.

---

## 5. Формат сообщений (JSON-схемы)

Строгий structured output обязателен. Обе модели вызываются по JSON Schema (OpenAI Structured Outputs; Anthropic strict tool use), ответы дополнительно валидируются zod в `schemas.js`.

### 5.1 Writer output (GPT → orchestrator)

Фаза `plan`:

```json
{
  "phase": "plan",
  "target": "src/math.ts",
  "test_intent": {
    "behavior": "sum returns correct total; clamp bounds a value to [min,max]",
    "cases": ["positive numbers", "negative numbers", "empty array", "below min", "above max", "in range"],
    "assertions": ["exact returned number"]
  },
  "response_to_findings": [],
  "files": []
}
```

Фаза `code` (первичная генерация или фикс):

```json
{
  "phase": "code",
  "target": "src/math.ts",
  "test_intent": null,
  "response_to_findings": [
    {
      "finding_id": "F1",
      "stance": "accept",
      "rationale": "Negative-number case was indeed missing.",
      "action": "Added it('handles negatives') asserting sum([-1,-2]) === -3."
    },
    {
      "finding_id": "F2",
      "stance": "reject",
      "rationale": "Targets an internal cache (implementation detail); test would be brittle and violates no-impl-details.",
      "action": "No change."
    }
  ],
  "files": [
    {
      "path": "src/math.test.ts",
      "operation": "upsert",
      "content": "import { describe, it, expect } from 'vitest';\nimport { sum } from './math';\n// ..."
    }
  ]
}
```

- `phase`: `"plan"` | `"code"` — оркестратор роутит по фазе.
- `files[].operation`: `"upsert"`; `files[].path` обязан попадать в allowed-paths (`*.test.ts`, `*.spec.ts`, `test-utils/**`). Иначе оркестратор отклоняет (защита прода).
- `response_to_findings` пуст на первой генерации; заполняется при ответе на вердикт.

### 5.2 Reviewer output (Claude → orchestrator) — без метрик

```json
{
  "phase": "code_review",
  "verdict": "request_changes",
  "summary": "Happy path covered; the negative-number branch is unproven.",
  "findings": [
    {
      "id": "F1",
      "severity": "major",
      "rule": "edge-cases",
      "location": "src/math.test.ts:12",
      "issue": "No test proves negative numbers are summed correctly.",
      "evidence": ["survived_mutant:M3", "coverage:branch_missing:src/math.ts:7"],
      "suggestion": "Add sum([-1,-2]) === -3."
    }
  ]
}
```

- `phase`: `"plan_review"` | `"code_review"`.
- `verdict`: `"approve"` | `"request_changes"`.
- `severity`: `"blocker"` | `"major"` | `"minor"` | `"nit"`.
- **Нет поля с числами.** Есть только `evidence` — ссылки на факты из `run_result` (выжившие мутанты, непокрытые ветки). Claude интерпретирует факты, но не является их источником.

### 5.3 Инвариант вердикта (валидирует оркестратор)

```text
count(severity in {blocker, major}) > 0   ⇒  verdict == "request_changes"
findings все в {minor, nit} (или пусто)    ⇒  verdict == "approve" допустим
```

Если модель прислала `approve` с `major` — оркестратор **не доверяет тексту**, а перетрактовывает как `request_changes` (или просит переформатировать). Согласованность не на совести модели.

### 5.4 run_result (производит ТОЛЬКО sandbox.js)

```json
{
  "target": "src/math.ts",
  "round": 2,
  "stage": "candidate_final",
  "tests_pass": true,
  "flaky": false,
  "static_ok": true,
  "static": {
    "no_focused_tests": true,
    "no_skipped_tests": true,
    "no_empty_assertions": true,
    "no_production_changes": true
  },
  "coverage": { "target_line": 0.95, "target_branch": 0.88, "line_delta": 0.30, "branch_delta": 0.25 },
  "mutation": { "mode": "target_file", "score": 0.80, "survived": ["M3", "M7"] }
}
```

Это единственный носитель истины по числам. Вердикты моделей с ним лишь сверяются.

---

## 6. Объективные ворота (staged)

Считает `gates.js` по `run_result`. Дешёвое — каждый раунд, дорогое — только на candidate-final.

| Гейт | Стадия | Default | Назначение |
|---|---|---|---|
| `tests_pass` | fast (×2) | true | базовая корректность |
| `flaky_check` | fast | runs:2, must_match | детерминизм |
| `no_focused_or_skipped_tests` | fast | true | через `eslint-plugin-vitest` |
| `no_empty_assertions` | fast | true | `expect-expect` |
| `no_production_changes` | fast | true | diff только в allowed-paths |
| `coverage.target_delta` | candidate-final | line ≥ 0, branch ≥ 0 | анти-регресс на target |
| `mutation.min_score` | candidate-final | 0.70 (target_file) | **реальное качество тестов** |

```yaml
gates:
  tests_pass: true
  no_production_changes: true
  no_focused_or_skipped_tests: true
  no_empty_assertions: true
  flaky_check: { runs: 2, must_match: true }

  coverage:
    mode: target_delta          # не глобальные 90%, а улучшение конкретного файла
    min_line_delta: 0
    min_branch_delta: 0

  mutation:
    mode: target_file           # Stryker `mutate` ограничен target-файлом
    min_score: 0.70
    run_only_on_candidate_final: true
    enforcement: warning        # MVP: сначала warning, после калибровки → blocking

  review:
    allow_minor_nits: true
    block_on: ["blocker", "major"]
```

`mutation.enforcement: warning` на старте — чтобы MVP не падал, пока не откалибруем порог; потом переключаем в `blocking`.

### 6.3 Урок с прогонов (M0–M5): «эквивалентность» мутанта нельзя утверждать на глаз

На `sample-project` руками (M0) и слабой моделью (M3) тест давал **coverage 100%, mutation 83%** — выживали два мутанта `EqualityOperator` в `clamp` (`<`→`<=`, `>`→`>=`). Мы (и эта спека) поспешно назвали их «эквивалентными»: мол, при `min ≤ max` поведение в точке `value == min/max` совпадает.

**Это оказалось неверным.** На M5 writer (даже nano) довёл mutation до **100%**, убив их законно и в рамках контракта — тестом со знаковым нулём: при `clamp(-0, 0, 0)` `-0` лежит в диапазоне `[0,0]`, оригинал возвращает `value` (`-0`), а мутант `<=`/`>=` — `min`/`max` (`+0`); `Object.is(-0, +0) === false` → мутант убит. Это **настоящее (хоть и крошечное) отклонение**, а не эквивалент.

Выводы для дизайна:

1. **«Эквивалентность» мутанта почти невозможно надёжно утверждать на глаз** (сродни проблеме остановки). Авторитет — раннер, а не рассуждение (включая моё в этой спеке): машина нашла убийцу там, где человек списал мутанта в «эквивалент».
2. **Mutation gate всё равно `warning`, а не жёсткий 100%** — настоящие эквиваленты существуют (их и не убить), но поспешно записывать survivor в «эквивалент» нельзя; спорное — к человеку.
3. **Тонкая грань с контрактом.** Тест на `-0` законен (вход в диапазоне), но фиксирует поведение, о котором JSDoc молчит (знаковый ноль) — мелкая over-specification. «Заботимся ли о `-0`» — вопрос контракта.
4. **v8 branch-coverage врёт:** в M1 при непокрытом `clamp` v8 показал `branch: 100%`. Опора — line-delta + mutation, не branch; нужна точность по веткам → провайдер `istanbul`.

> Practical takeaway: `survived` ≠ автоматически «эквивалент». Survivor — это вопрос «должно ли это поведение фиксироваться контрактом?»; спорное решает человек. (`survived` и `no_coverage` — разные сигналы, оба недетектнуты в score.)

---

## 7. Условия выхода и тай-брейкер

**Консенсус (нормальный выход):**

```text
verdict == approve
  И tests_pass И static_ok И not flaky
  И coverage delta-гейты пройдены
  И mutation.score >= min_score (или enforcement=warning)
```

Согласие модели **необходимо, но недостаточно** — финально решают gates.

**Тай-брейкер (нет консенсуса за `max_rounds`):**

1. Все спорные пункты субъективны **и** объективные gates пройдены → принять, разногласие → warning в лог.
2. Спор объективный («кейс не покрыт» vs «покрыт») → смотрим **уже выживших мутантов** в Stryker-отчёте (scope = target). Мутант для спорного поведения выжил → прав reviewer; убит → прав writer. Решает отчёт, а не риторика.
3. Иначе → эскалация человеку: сохраняем транскрипт + оба вердикта + `run_result`.

> Синтез кастомного мутанта под конкретный спор — сильная идея, но это **v1.1** (§12). В MVP хватает мутантов, которые Stryker и так сгенерировал.

### 7.1 Контракт — источник истины (споры о факте vs о намерении)

Survived-мутант или непокрытая ветка — «реальная дыра» только если её закрытие **требует контракт** тестируемого кода (его ТЗ / JSDoc / типы). Без контракта reviewer гадает и впадает в крайности: либо пропускает важное, либо требует мусорные тесты. Поэтому контракт **передаётся обеим моделям** как мерило (в MVP — через `targetSource`: JSDoc и типы видны напрямую).

Два типа споров:

1. **О факте** («кейс X покрыт?») — объективный: решает раннер/мутация, человек не нужен.
2. **О намерении** («X вообще ДОЛЖЕН тестироваться?») — про контракт: решает контракт; молчит/неоднозначен → **человек** (тай-брейкер п.3).

**Источник контракта:** MVP — из самого target (JSDoc + типы). Roadmap — отдельный файл контракта/ТЗ на target или шаг «извлечь контракт» перед циклом.

> Пример (M0–M4): два `EqualityOperator`-мутанта `clamp` эквивалентны **при контракте `min ≤ max`** — по контракту убивать их не нужно. Контракт зафиксирован в JSDoc `clamp` (precondition `min ≤ max`; `NaN` passthrough), и обе модели читают его прямо из исходника.

---

## 8. Правила (рубрики) — «конституция»

Общие для обеих моделей, версионируются в `rules/`.

### 8.1 Writer — написание тестов (Vitest, JS/TS)

1. **AAA-структура**, один проверяемый смысл на `it()`.
2. **Поведение, не реализация** — публичный контракт, не приватные функции/внутренние вызовы.
3. **Осмысленные ассерты** — конкретные значения/ошибки; тест падает, если поведение сломалось.
4. **Покрытие кейсов** — happy path; краевые (`[]`, `null/undefined`, 0, границы); ошибочные (`toThrow`).
5. **Детерминизм** — мокать время/random/сеть/fs (`vi.mock`, `vi.useFakeTimers`).
6. **Изоляция** — нет общего состояния; сброс в `beforeEach`.
7. **Без логики в тестах** — никаких `if/for`, повторяющих код.
8. **Без over-mocking** — не мокать предмет теста.
9. **Именование** — описывает поведение (`returns 0 for empty array`).
10. **Allowed-paths** — только `*.test.ts`/`*.spec.ts`/`test-utils`; прод не трогаем.

### 8.2 Reviewer — проверка (и плана, и кода)

1. По каждому правилу — вердикт с **доказательством** (ссылка на строку / `evidence`).
2. **Анти-гейминг:** «упадёт ли тест, если сломать поведение?» Опора на выживших мутантов.
3. **Полнота кейсов** против контракта функции.
4. **Тривиальность** — флагать пустышки/тавтологии.
5. **Флаки/детерминизм, изоляция, over-mocking.**
6. **Severity-дисциплина:** `blocker/major` — только за реальные дыры; стиль → `minor/nit`.
7. **Не выдавать числа** — только ссылки на `evidence`.
8. **Plan-review (фаза plan):** быстро оценить намерение — покрывает ли план контракт, нет ли лишних тестов на детали реализации; approve/request_changes без придирок к формулировкам.

### 8.3 System-промпты (каркас)

**Writer (GPT), 2 режима:**
```text
Ты — инженер по тестам. Режимы: plan (намерение, без кода) и code (тест-файл или фикс).
Следуй правилам §8.1. Трогаешь только тест-файлы (allowed-paths).
В режиме code на вердикт ревьюера отвечай по каждому finding: accept/reject + rationale.
Цель — пройти объективные gates осмысленными тестами, не накрутить coverage пустышками.
Отвечай СТРОГО по JSON Schema §5.1.
```

**Reviewer (Claude), 2 режима:**
```text
Ты — строгий ревьюер. Режимы: plan_review (быстрая оценка намерения) и code_review.
Проверяй по §8.2. На вход дают target, тест и факты из run_result (pass, выжившие мутанты, дыры покрытия).
НЕ выдавай числа — только ссылайся на evidence. Не approve при наличии major/blocker.
Отвечай СТРОГО по JSON Schema §5.2.
```

---

## 9. Тех-стек и структура

Raw API + свой orchestrator (никаких LangGraph/AutoGen/agent-CLI в MVP — нужен контролируемый state machine).

```bash
npm init -y
npm i openai @anthropic-ai/sdk zod yaml execa fs-extra simple-git
npm i -D vitest @vitest/coverage-v8 @stryker-mutator/core @stryker-mutator/vitest-runner \
         eslint eslint-plugin-vitest
```

- **Модели — из конфига**, не хардкод. На setup сверить актуальные frontier-ID (writer: OpenAI Responses API + Structured Outputs; reviewer: Anthropic strict tool use). Известный пример ID для Claude — `claude-opus-4-...`; точные строки фиксируем при подключении.
- **Coverage** — `@vitest/coverage-v8`, JSON-reporter для машинного парсинга.
- **Mutation** — Stryker + `vitest-runner`, scope через `mutate` на target; позже incremental mode.
- **Static** — `eslint-plugin-vitest` (`no-focused-tests`, `no-disabled-tests`, `expect-expect`).

```text
testduel/
  testduel.config.yaml
  src/
    orchestrator.js
    sandbox.js
    gates.js
    writer-openai.js
    reviewer-claude.js
    schemas.js
    context-builder.js
  rules/
    writer.md
    reviewer.md
    plan-review.md
  runs/                 # транскрипты + run_result по target/раунду
  sample-project/       # подопытный JS/TS (готовишь ты)
```

```yaml
# testduel.config.yaml
models:
  writer:   { provider: openai,    model: ${OPENAI_WRITER_MODEL} }     # из env/конфига
  reviewer: { provider: anthropic, model: ${ANTHROPIC_REVIEWER_MODEL} }

loop:
  max_rounds: 4
  max_plan_rounds: 2

target:
  repo: ./sample-project
  files: [ src/math.ts ]        # MVP: по одному
  allowed_test_paths: [ "**/*.test.ts", "**/*.spec.ts", "test-utils/**" ]
  test_command: "npx vitest run"
  coverage_command: "npx vitest run --coverage"
  mutation_command: "npx stryker run"

gates: { ... }                  # см. §6
output: { transcripts_dir: ./runs }
```

---

## 10. Защита от провалов

| Риск | Митигация |
|---|---|
| Сговор/сикофантия моделей | объективные gates поверх согласия; reviewer обязан давать `evidence` |
| **Галлюцинация метрик моделью** | числа только из `sandbox.js`; модель их не возвращает (§5.2/5.4) |
| **approve при наличии major** | инвариант §5.3 валидируется оркестратором |
| Красноречие > правота | объективный спор решается выжившими мутантами (§7.2) |
| Бесконечный пинг-понг | `max_rounds` + `max_plan_rounds` + severity-дисциплина |
| Гейминг тестов | mutation score + правило reviewer §8.2.2 |
| Флаки-тесты | fast-прогон ×2, расхождение → reject |
| Дорогой Stryker | только на candidate-final; scope на target; позже incremental |
| Низкий global coverage в legacy | coverage по delta на target, не глобально |
| Writer портит прод | allowed-paths + `no_production_changes` |
| Взрыв по деньгам | plan-first фильтр; короткий контекст; кап раундов |

---

## 11. Vertical slice на одном файле (M0–M5)

Не «всё приложение», а сквозной проход на `src/math.ts`: GPT plan → Claude review → GPT test → Vitest → Claude review → GPT fix → Stryker → accept/escalate.

**Шаг 1 — sample-project** (math.ts с `sum`+`clamp`, vitest.config, stryker.config). `sum` — простая; `clamp` — с ветвлениями.

**Шаг 2 — skeleton TestDuel** (структура §9, пакеты §9).

**Шаг 3 — sandbox БЕЗ LLM сначала.** Копировать проект в temp → применить тест-файл → vitest → распарсить → targeted Stryker → сохранить `run_result.json`. Writer мокается хардкод-тестом.

**Шаг 4 — gates.js.** `checkTestsPass / checkAllowedPaths / checkNoFocusedOrSkipped / checkNoEmptyAssertions / checkFlaky / checkCoverageDelta / checkMutationScore`. Mutation сначала warning-mode.

**Шаг 5 — GPT-writer** (режимы `plan` / `code`), structured output по §5.1.

**Шаг 6 — Claude-reviewer** (режимы `plan_review` / `code_review`), structured output по §5.2, без чисел.

**Шаг 7 — первый acceptance-run** на `src/math.ts` → ACCEPTED.

> Фактический статус прохождения этих шагов — в `PROJECT_STATE.md`.

---

## 12. Roadmap (после MVP)

Синтез кастомного мутанта под спорный кейс (tie-breaker v1.1) · свап ролей (обе пишут и ревьюят) · мульти-файл и весь репозиторий · GitHub PR-интеграция · Docker-sandbox · Stryker incremental mode · веб-дашборд прогонов.

---

## 13. Открытые вопросы

(а) Стартовый `mutation.min_score` — 0.70 ок для warning-mode, но какой порог делаем blocking после калибровки? (б) Гранулярность target — файл или отдельная функция? (в) Нужен ли отдельный лимит стоимости на target (cut-off по токенам), помимо `max_rounds`?
