# TestDuel — состояние проекта (handoff / память)

> **Это файл-память.** Продолжаешь после перерыва? Читай по порядку: сначала этот файл,
> потом `docs/testduel-spec.md` (полная спека v0.2). Здесь — суть + где мы остановились.
>
> Фраза для рестарта новой сессии:
> *«Открой `~/aiwork/testduel`, прочитай `PROJECT_STATE.md` и `docs/testduel-spec.md`. MVP (M0–M5) готов; продолжаем с кросс-вендор reviewer (Sonnet) или более сложного target.»*
>
> Статус: **MVP завершён** — M0–M5, полный цикл сошёлся (ACCEPTED, 2 раунда, mutation 100% на дешёвой связке). Пауза. Обновлено: июнь 2026.

---

## 1. TL;DR — что это и зачем

**TestDuel** — локальный Node-оркестратор, в котором две разные LLM кросс-валидируют друг друга, покрывая JS/TS код автотестами:

- **GPT-writer** пишет тесты по правилам;
- **Claude-reviewer** проверяет их по правилам;
- они спорят до консенсуса, потом — следующий target.

**Главная идея:** настоящий арбитр — не мнение модели, а **реальный прогон** (Vitest + coverage + Stryker mutation). LLM спорят о субъективном (читаемость, полнота кейсов, осмысленность ассертов), а факты (проходят ли тесты, выросло ли покрытие, ловят ли тесты баги) считает оркестратор.

Полные детали, схемы и правила — в `docs/testduel-spec.md`.

---

## 2. Ключевые принципы (конспект; детали — спека)

- **Объективный судья.** Числа (coverage, mutation) считает ТОЛЬКО оркестратор/sandbox. Модель их не возвращает — Claude даёт лишь `evidence`-ссылки (напр. `survived_mutant:M3`). Это убирает галлюцинацию метрик.
- **Раздел труда.** Runner = факты; LLM = субъективное суждение.
- **Mutation testing — ядро.** Coverage врёт (доказано на нашем проекте: 100% покрытие, но 83% mutation score).
- **Инвариант вердикта.** `blocker/major > 0 ⇒ request_changes`; проверяет оркестратор, не доверяя тексту модели.
- **Staged gates.** Дёшево каждый раунд (vitest ×2 на flaky + eslint static); дорого (Stryker) — только на candidate-final.
- **Plan-first.** Сначала GPT пишет намерение → Claude ревьюит план → потом код. Дешёвый фильтр плохого направления.
- **Coverage по delta на target**, не глобальные проценты. Реальный гейт качества — mutation, а не coverage.
- **Mutation gate НЕ требует 100%** (эквивалентные мутанты недостижимы); `enforcement: warning` → позже `blocking`.
- **Лимиты:** `max_rounds=4`, `max_plan_rounds=2`. Тай-брейкер: спор о факте решают уже выжившие мутанты Stryker; иначе эскалация человеку.
- **Модели — из конфига**, не хардкод (версии меняются).
- **Контракт — источник истины** (спека §7.1). «Реальная дыра» = то, что требует контракт target (JSDoc/типы/ТЗ). Споры: «о факте» (покрыт ли X?) решает раннер; «о намерении» (должен ли X тестироваться?) решает контракт, молчит → человек. В MVP контракт читается из `targetSource`. Контракт `clamp` = `min ≤ max`, NaN passthrough (в JSDoc).

---

## 3. Окружение (важно для воспроизведения)

- **Где живёт проект:** WSL Ubuntu, `~/aiwork/testduel`
  (из Windows: `\\wsl.localhost\Ubuntu\home\mrmay\aiwork\testduel`).
- **Node:** нужен **≥ 20** (используем **22 LTS** через `nvm`). Был Node 18 → Stryker 9 падал (`styleText` из `node:util`). Если снова всплывёт — проверь `node -v`, переключись на 22 (`nvm use 22`).
- **vitest и @vitest/coverage-v8 ОБЯЗАНЫ быть одной версии.** Был мисматч (`3.2.6` vs `4.1.8`) → выровняли на `^3.2.6`. При апгрейде менять обе вместе.
- **Особенности ассистента (как мы работаем):** моя bash-песочница НЕ видит WSL-папку (UNC не монтируется) и в ней закрыт npm-реестр. Поэтому: **код я пишу файловыми инструментами прямо в папку**, а команды `npm`/`node` запускаешь ты в WSL и присылаешь вывод. Так и продолжаем.

---

## 4. Статус по милстоунам

| M | Что | Статус |
|---|---|---|
| **M0** | sample-project зелёный без AI | ✅ done |
| **M1** | `sandbox.mjs` — прогон pipeline без LLM | ✅ done |
| **M2** | `gates.mjs` — объективные ворота | ✅ код готов (прогон `run-m2.mjs` за тобой, для галочки) |
| **M3** | GPT-writer (`writer-openai.mjs`) | ✅ done — зелёный прогон на gpt-5.4-nano |
| **M4** | reviewer (`reviewer-claude.mjs` + `reviewer-openai.mjs`) | ✅ механика done (прогон в test-режиме на OpenAI) |
| **M5** | orchestrator (`orchestrator.ts`) + run-m5 | ✅ ACCEPTED (2 раунда, mutation 100%); mutation только на candidate-final |

**Подтверждённые цифры с прогонов:**

- M0: 6 тестов зелёные, coverage `math.ts` 100/100/100, mutation **83%** (2 эквивалентных мутанта `clamp` выжили — `<`→`<=`, `>`→`>=`; убить нельзя при `min ≤ max`).
- M1 (мок-тест только на `sum`): `tests_pass: true`, line coverage 50%, mutation **25%**, 9 мутантов `NoCoverage`. Доказано: pipeline собирает `run_result` программно.
- M3 (writer `gpt-5.4-nano`): PLAN+CODE → тест прошёл все ворота: coverage 100%, mutation **83%** (те же 2 эквивалентных мутанта), `GATES passed=true`. LLM впервые вписана в пайплайн.
- M4 (reviewer, test-режим `gpt-5.4-nano` via OpenAI, `REVIEWER_PROVIDER=openai`): валидный structured-вердикт, инвариант отработал (`request_changes` при 2 `major`). Наблюдение: слабый same-vendor reviewer пометил эквивалентные мутанты как `major` (не применил правило §6.3) — но попутно вскрыл реальный контрактный вопрос (`NaN` / `min>max`). Мотивирует M5 (спор) + сильный кросс-вендор reviewer.

- M5 (полный цикл, reviewer=nano via OpenAI): цикл прошёл целиком (plan→review→rebut→ворота→эскалация). Escalated: слабый same-vendor reviewer перенитпикал (требовал out-of-contract тесты + убийство эквивалентных мутантов); writer добавил спекулятивные тесты с НЕВЕРНЫМИ ожиданиями (`1e308+1e308→Infinity`, `-0` через reduce→`+0`) → `tests_pass=false` → раннер объективно поймал. Уроки: (1) нужен сильный кросс-вендор reviewer (это корень разлада); (2) оркестратор теперь хранит best-green и не регрессирует; (3) ранняя эскалация при «ворота зелёные, ревьюер ноет»; (4) mutation теперь ТОЛЬКО на candidate-final (fast-раунды = vitest+coverage), как в §6.
- M5 (прогон №2, после фиксов): **ACCEPTED за 2 раунда, mutation 100%**. Сюрприз: два «эквивалентных» мутанта `clamp` оказались УБИВАЕМЫ законно — тест `clamp(-0,0,0)` различает `-0`/`+0` через `Object.is` (оригинал → `-0`, мутант → `+0`). Урок: «эквивалентность» на глаз не утверждать, авторитет = раннер (моё утверждение в §6.3 было неверным, исправил). Нюанс: тест пинит `-0` вне явного контракта → новый открытый вопрос.

⚙️ Тестовый костыль: `src/reviewer-openai.mjs` + `REVIEWER_PROVIDER=openai` — reviewer на OpenAI без Anthropic. Ломает кросс-модельность, только для обкатки; в реале вернуть Anthropic.

**Тест-модели (дёшево, для обкатки):** writer `gpt-5.4-nano` (OpenAI — ключ есть); reviewer `claude-haiku-4-5` (Anthropic — ключ ещё нужен). Боевые: GPT-5.4/5.5 + Claude Sonnet 4.6 / Opus 4.8.

---

## 5. Файлы в проекте

```text
~/aiwork/testduel/
├─ PROJECT_STATE.md        ← этот файл (читать первым)
├─ docs/
│  └─ testduel-spec.md     ← полная спека v0.2 (читать вторым)
├─ package.json · tsconfig.json   ← оркестратор на TypeScript (запуск через tsx)
├─ src/
│  ├─ types.ts            ← общие типы (RunResult, WriterOutput, ReviewerVerdict, ...)
│  ├─ sandbox.ts          ← M1: temp-копия → vitest+coverage(×2 flaky)+stryker → run_result
│  ├─ gates.ts            ← M2: evaluateGates(...) + validateVerdict (инвариант §5.3)
│  ├─ writer-openai.ts    ← M3: GPT-writer (fetch→OpenAI, structured output, plan/code)
│  ├─ reviewer-claude.ts  ← M4: Claude-reviewer (fetch→Anthropic tool-use)
│  ├─ reviewer-openai.ts  ← тест-вариант reviewer на OpenAI (REVIEWER_PROVIDER=openai)
│  └─ orchestrator.ts     ← M5: полный цикл (plan→code-loop→consensus/escalate)
├─ rules/
│  ├─ writer.md           ← правила writer (§8.1)
│  └─ reviewer.md         ← правила reviewer (§8.2 + эквивалентные мутанты)
├─ run-m1.ts … run-m5.ts  ← демо по милстоунам (npm run m1..m5)
├─ runs/                   ← сюда пишутся run_result (m1-run_result.json)
└─ sample-project/         ← подопытный проект
   ├─ package.json, tsconfig.json, vitest.config.ts, stryker.config.json
   └─ src/ math.ts, math.test.ts
```

✅ **Язык оркестратора: TypeScript** (порт от `.mjs` выполнен). Корневой `package.json` (`type: module`) + `tsconfig.json` (strict). Запуск через `tsx` (без сборки), проверка типов — `npm run typecheck`. Dev-зависимости оркестратора: `typescript`, `tsx`, `@types/node` (vitest/stryker берутся из `sample-project` через симлинк в sandbox, на корне не нужны).

---

## 6. С чего продолжить — M3 (GPT-writer)

**Предусловие:** ключи `OPENAI_API_KEY` и (для M4) `ANTHROPIC_API_KEY` — здесь начинаются расходы. В начале сессии спросить у Yevhenii, готовы ли оба ключа; если только один — начать с него, второго замокать.

**M3 — `src/writer-openai.mjs`:**
- Два режима: `plan` (намерение, без кода) и `code` (тест-файл или фикс по findings).
- Structured output строго по JSON Schema из спеки §5.1 (OpenAI Structured Outputs / Responses API).
- Правила — вынести в `rules/writer.md` (текст в спеке §8.1).
- Модель — из конфига/env (`OPENAI_WRITER_MODEL`), не хардкод. Проверить актуальный frontier-ID на момент сборки.
- Пока нет reviewer — гонять writer на мок-вердиктах.

**M4 — `src/reviewer-claude.mjs`:**
- Режимы `plan_review` / `code_review`; structured output §5.2 (БЕЗ чисел, только `evidence`).
- Правила — `rules/reviewer.md` (спека §8.2). Anthropic strict tool use для schema-conformance.

**M5 — `src/orchestrator.mjs`:**
- Связать всё по протоколу §4: BASELINE → PLAN(+review) → CODE-LOOP(fast gates → review → candidate-final → accept/argue).
- Инвариант §5.3, тай-брейкер §7, конфиг `testduel.config.yaml` (§9).

---

## 7. Открытые вопросы (решить по ходу)

1. `mutation.min_score` для **blocking**-режима (0.70 норм для warning).
2. Гранулярность target — файл целиком или отдельная функция.
3. Нужен ли лимит стоимости на target (cut-off по токенам) помимо `max_rounds`.
4. ✅ РЕШЕНО: контракт `clamp` = precondition `min ≤ max`, NaN passthrough (зафиксирован в JSDoc). При этом контракте 2 мутанта эквивалентны.
5. ✅ РЕШЕНО: оркестратор полностью на TypeScript (`.ts`).
6. Фиксировать ли в контракте `clamp` поведение со знаковым нулём (`-0`)? Тесты M5 его пинят, хотя JSDoc молчит (over-spec vs mutation 100%).

---

## 8. Полезные команды (в WSL)

```bash
cd ~/aiwork/testduel/sample-project
npm run test:cov        # тесты + покрытие
npm run mutation        # Stryker mutation testing

cd ~/aiwork/testduel
npm install             # один раз: typescript, tsx, @types/node
npm run typecheck       # проверка типов (tsc --noEmit)
npm run m1              # демо sandbox (без LLM)
npm run m2              # демо gates (warning vs blocking)
# M3/M4 — с ключами:
OPENAI_API_KEY=sk-... OPENAI_WRITER_MODEL=gpt-5.4-nano npm run m3
REVIEWER_PROVIDER=openai OPENAI_API_KEY=sk-... OPENAI_WRITER_MODEL=gpt-5.4-nano npm run m4
REVIEWER_PROVIDER=openai OPENAI_API_KEY=sk-... OPENAI_WRITER_MODEL=gpt-5.4-nano npm run m5   # полный цикл
```
