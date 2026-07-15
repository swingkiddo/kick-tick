  # Реорганизация тестовой инфраструктуры KickTick

  ## Summary

  Да, направление правильное. Корневой tests/ станет общим test-kit, но unit-тесты останутся рядом со своими сервисами. Один test-run будет поднимать один чистый validator, один раз собирать и деплоить программу, запускать
  настоящий relayer и завершать всю инфраструктуру после suite.

  TxLINE заменяется локальным REST/SSE mock по реальному протоколу. Фронтендовый TEST_MODE не используется; order book, SQLite, recovery, Anchor-клиент и транзакции остаются настоящими.

  ## Целевая структура

  tests/
    fixtures/
      txline/
        market-lifecycle.json
        fill-settlement.json
        relayer-recovery.json

    shared/
      ids.ts
      wallets.ts
      market-fixtures.ts
      test-data.ts
      wait.ts

    solana/
      validator-manager.ts
      anchor-environment.ts
      token-fixtures.ts
      pda.ts

    txline/
      mock-server.ts
      scenario.ts

    relayer/
      relayer-manager.ts
      ws-client.ts

    e2e/
      setup.ts
      market-lifecycle.e2e.ts
      fill-settlement.e2e.ts
      relayer-recovery.e2e.ts

  - fixtures/ содержит только неизменяемые входные данные и ожидаемые результаты. Builders, генераторы ID и ожидания находятся в shared/.
  - JSON-кошельки не переносить в fixtures. Создавать явно тестовые deterministic keypairs из именованных seed: admin, buyer-1, buyer-2 и т. п.
  - Существующие relayer-only regression fixtures пока оставить в relayer/tests/fixtures; переносить наверх только данные, реально используемые несколькими suite.
  - proofs.ts пока не создавать: полноценный proof-resolution E2E потребует локального TxOracle CPI-программы. Сохранённые proofs остаются покрыты unit/integration-тестами relayer.
  - Production-код не должен импортировать tests/; допустимо только обратное направление и импорты из локальных service tests.

  ## Реализация

  - ValidatorManager владеет только своим дочерним процессом, временным ledger и портами. Удалить pkill, глобальный solana config set и import-time side effects; добавить readiness timeout, буфер логов и гарантированный
    cleanup по завершению/signals.

  - AnchorEnvironment.start() запускает validator, создаёт тестовый collateral mint, финансирует admin, деплоит KickTick, инициализирует Config и возвращает типизированный context. stop() идемпотентно освобождает ресурсы.
    Текущий kicktick/tests/setup.ts остаётся тонким compatibility adapter.

  - MockTxLineServer реализует используемые relayer маршруты: fixtures snapshot, scores snapshot/updates, /api/scores/stream, heartbeat/reconnect и подготовленные proof endpoints. Он проверяет auth headers и позволяет
    сценарию публиковать события в заданной последовательности.

  - Relayer запускается обычным production entrypoint с локальными RPC, SQLite и TxLINE URL. Передаются фиктивные JWT/API token, чтобы исключить guest auth и on-chain subscription. TEST_MODE=false.
  - RelayerManager предоставляет start(), stop() и restart({ preserveDatabase: true }), ждёт готовности WebSocket и сохраняет логи при падении. Restart не перезапускает validator или TxLINE mock.
  - Добавить Docker test-runner image на базе contracts toolchain с root/relayer Node-зависимостями. Весь validator, mock, relayer и Mocha запускаются внутри одного контейнера.
  - Добавить ./scripts/test.sh [contracts|relayer|e2e|all]; e2e и all автоматически используют ./scripts/build.sh tests. Прямой host-side запуск не документировать.
  - Fixture IDs и order nonces выделяются детерминированным allocator, без Date.now(). Solana E2E выполняются последовательно; изоляция обеспечивается уникальными fixture/user namespaces и новой временной SQLite на test-run.
  - Обновить документацию program/relayer build и operations structure, описав session lifecycle, команды и границу mocked TxLINE.

  ## E2E и acceptance criteria

  - market-lifecycle: mock отдаёт fixture и SSE status/VAR-события; настоящий relayer создаёт match и markets, проводит VARCheck через Open → Locked → Resolved и сохраняет подтверждённое действие в SQLite. Проверяются
    WebSocket и on-chain accounts.

  - fill-settlement: на открытом бинарном market два финансированных пользователя создают настоящие Order PDA и отправляют подписанные complementary BUY orders через публичный WebSocket. Проверяются MINT matching, один on-
    chain fill, fillSequence, позиции, collateral conservation и cleanup заполненных orders.

  - relayer-recovery: после resting order и подтверждённого fill relayer штатно останавливается и запускается с той же SQLite. Проверяются восстановленный order book/private state, неизменный on-chain fillSequence,
    отсутствие повторного settlement и корректная обработка replayed TxLINE updates.

  - Отдельно проверить lifecycle managers: повторный stop(), ошибка bootstrap, timeout готовности, аварийное завершение relayer и сохранение диагностических логов.
  - Существующие contract и relayer suite продолжают запускаться через scripts; в первом этапе их содержимое массово не переносится.
  - После изменений выполнить Docker builds/tests

  ## Assumptions

  - Один validator означает один validator на один вызов root test-runner, а не постоянно живущий локальный stack.
  - Первый этап ограничен harness и тремя E2E; полная нормализация всех unit-тестов будет отдельным этапом.
  - Recovery v1 покрывает обычный restart с durable SQLite, без аварийного failpoint между on-chain submit и локальным confirm.
  - TxLINE полностью имитируется по REST/SSE контракту; dev API и credentials не нужны.
  - TxOracle CPI и live proof-resolution не входят в этот этап, пока нет локального тестового BPF-программы или поддерживаемого oracle fixture.

  ## Progress — 2026-07-15 (handoff)

  ### Completed / working

  - Added the root harness layout: `tests/shared/`, `tests/solana/`,
    `tests/txline/`, `tests/relayer/`, `tests/e2e/`, and immutable TxLINE
    scenario JSON files.
  - Added deterministic named test keypairs and deterministic numeric allocator
    for new E2E fixtures/order nonces; existing contract-test JSON wallets stay
    in their original location.
  - Extracted the existing, proven `kicktick/tests/setup.ts` bootstrap into
    reusable `AnchorEnvironment` + `ValidatorManager`, preserving its important
    behaviour: preload local collateral mint, wait for validator, deploy the
    existing program artifact, initialize Config, and expose the original PDA
    and token helpers.
  - `kicktick/tests/setup.ts` is now a thin compatibility adapter. It is the
    *only* module that starts the legacy compatibility environment at import
    time. Root E2E imports `AnchorEnvironment` without starting a second
    validator.
  - Removed the newly introduced `anchor build` from E2E bootstrap. The legacy
    setup deploys the ready `kicktick/target/deploy/kicktick.so`; rebuilding
    currently fails because the checked-in deploy keypair and declared program
    ID differ. Do not re-add build until that independent mismatch is resolved.
  - The initial smoke coverage established the Docker baseline: one local
    validator, successful deployment of
    `LLQr8aHZrYMCGyncFVK1hnxXbPCFKxSrANuEBguCgND`, Config initialization,
    authenticated local TxLINE mock, production relayer with `TEST_MODE=false`,
    and WebSocket connection. Latest result: `1 passing` (~14s).
  - Added `scripts/test.sh [contracts|relayer|e2e|all]`, `build.sh tests`, and
    a Docker test-runner based on the existing contracts toolchain. E2E mounts
    the same `kicktick/` workspace/artifacts used by the working contract tests.

  ### Important current design / constraints

  - Reuse existing working contract-test setup and artifacts; do not replace it
    with an unrelated bootstrap. The only required changes are scoped lifecycle
    ownership (no `pkill`, no global `solana config set`) and removal of shared
    import-time side effects from the reusable module.
  - `AnchorEnvironment` uses a deterministic `admin` genesis mint and an
    ephemeral faucet port; it owns only its validator child process, temporary
    ledger, and temporary wallet/mint files.
  - The test runner has a test-only `tsx` install because relayer's package does
    not currently declare it. Prefer moving it into declared dev dependencies
    with a lockfile update before finalizing the runner.
  - Do not claim the plan complete: the market lifecycle, fill settlement, and
    baseline restart/replay E2Es exist, but the full order/fill recovery case
    and lifecycle-manager failure tests are still missing.

  ### Progress update — 2026-07-15

  - `market-lifecycle.e2e.ts` is now a real acceptance case. It publishes
    deterministic `var` and `var_end` events through the authenticated TxLINE
    mock and verifies the production relayer's persisted Open → Locked →
    Resolved lifecycle, WebSocket market updates, confirmed SQLite actions,
    fixture cursor, and on-chain Match/Market state.
  - `fill-settlement.e2e.ts` opens a binary `PenaltyShot` market from a live
    TxLINE event. Two deterministic, funded users create genuine Order PDAs,
    authenticate on public WebSocket connections, submit signed complementary
    BUY orders, and verify one on-chain MINT fill, `fillSequence`, positions,
    durable fill confirmation, and permissionless cleanup of filled orders.
  - `relayer-recovery.e2e.ts` starts a market, restarts the production relayer
    with `restart({ preserveDatabase: true })`, verifies the restored durable
    market/WebSocket view and cursor, then proves a replayed SSE sequence does
    not create another market.
  - The E2E manager explicitly supplies local TxLINE/RPC configuration. The
    relayer config no longer lets `relayer/.env` overwrite these process
    environment values, so E2E cannot accidentally connect to the dev TxLINE
    endpoint.
  - `MockTxLineServer` now exposes SSE readiness and received request paths;
    `TestWsClient` can wait for a predicate-matched message. Both changes make
    asynchronous integration failures diagnosable without the test control
    plane.
  - Docker verification: `./scripts/test.sh e2e` passed with `3 passing`
    (market lifecycle, fill settlement, and durable restart/replay) in about
    two minutes.
  - E2E implementation commit: `bc2364a` (`test(e2e): add live TxLINE
    lifecycle, fill, and recovery coverage`).

  ### Remaining work

  1. Expand `relayer-recovery.e2e.ts` to retain both a resting order and a
     confirmed fill across the same restart. The current scenario proves
     market/cursor restoration and duplicate-event suppression, but not the
     complete order-book/fill recovery acceptance criterion.
  2. Add lifecycle-manager negative tests: idempotent repeated stop, bootstrap
     error cleanup, readiness timeout, relayer crash diagnostics, and retained
     logs.
  3. Update the program/relayer build and operations documentation for the
     Docker test session lifecycle and mocked TxLINE boundary.
  4. Run the full Docker matrix (`contracts`, `relayer`, and `e2e`) after the
     remaining additions, then update the graph with `graphify update .`.

  ### Progress update — 2026-07-15 (acceptance completion pending matrix)

  - `relayer-recovery.e2e.ts` now keeps a genuine resting Order PDA and a
    separately confirmed MINT fill in the same SQLite database before restart.
    It verifies authenticated private-order restoration, unchanged on-chain and
    durable `fillSequence`, and that replayed TxLINE input cannot repeat the
    fill.
  - `lifecycle-managers.e2e.ts` covers repeated idempotent stop, failed Anchor
    bootstrap cleanup, validator readiness timeout with retained logs, and an
    early relayer crash with retained process diagnostics.
  - `./scripts/test.sh e2e` passed with `7 passing`, including all three
    acceptance E2Es and four lifecycle-manager negative cases.
  - Program/relayer build documentation and the operations structure now
    describe the Docker test session and the local TxLINE REST/SSE mock
    boundary.
  - The full matrix exposed two runner defects after test assertions: the
    compatibility teardown left web3.js reconnecting after validator shutdown,
    and relayer unit tests were launched without the `tsx` TypeScript loader.
    Both have been corrected. The final `./scripts/test.sh all` verification
    remains required before claiming this phase complete.
  - `graphify update .` was attempted after the changes but the installed tool
    returned `Operation not permitted`; graph outputs were therefore not
    refreshed.
  - Final Docker matrix completed successfully for the requested harness and
    service suites. The only pending opt-in check validates the same
    exact-sequence contract against live TxLINE when that external integration
    is enabled; it is outside this local-mock phase by design.
