# Независимый TxLINE SSE Recorder

## Summary

Поднять два независимых потребителя одного TxLINE Scores SSE:

1. текущий relayer — выполняет настоящий devnet flow: создаёт Match PDA, рынки и пишет SQLite;
2. новый recorder — продолжает сохранять сырой поток, даже если relayer падает, перезапускается или его нужно остановить для отладки.

## Key changes

- Добавить минимальный record:sse entrypoint в relayer/, использующий только TxLINE host/JWT/API token; без keypair, SQLite, RPC, Anchor, market triggers и транзакций.
- Писать каждое полученное SSE-сообщение до любого JSON parsing в session-файл relayer/logs/recorder-<UTC timestamp>.ndjson.
- Для каждой записи хранить: время получения UTC, номер SSE-подключения, upstream id/event, raw data, и после безопасного best-effort parsing — fixtureId, seq, action, isTargetFixture для 18237038. Ошибки JSON также
  записывать как записи, а не завершать процесс.

- Записывать в тот же поток lifecycle записи: start, connect, disconnect, reconnect, upstream error и graceful stop. Это позволит увидеть реальные разрывы в данных, а не спутать их с проблемой relayer.
- Использовать существующую логику reconnect TxLineClient; recorder не фильтрует данные до записи, поэтому сохраняет весь фактически полученный Scores stream, а France—Spain помечает для быстрого поиска.
- Добавить ./scripts/run.sh recorder -d, который запускает отдельный kicktick-recorder из существующего relayer image, монтирует только source/node_modules/logs и использует relayer/.env. Он не монтирует relayer/data,
  ключи или порт.

- Запускать recorder первым, проверить в его logs успешное SSE connection, затем поднять обычный ./scripts/run.sh relayer -d. Остановка/restart relayer не влияет на recorder.

## Test plan

- Unit-тест: raw message, malformed JSON, lifecycle/reconnect и fixture 18237038 попадают в корректный NDJSON.
- Собрать через ./scripts/build.sh relayer.
- Live acceptance: в docker logs -f kicktick-recorder появляются connection/event строки, а файл в relayer/logs/ растёт; после остановки relayer recorder остаётся активным и продолжает писать события.

## Assumptions

- TXLINE_API_TOKEN уже задан в relayer/.env; recorder никогда не активирует токен и не отправляет подписочные транзакции.
- Recorder гарантирует сохранение всех сообщений, которые дошли до его SSE connection; сетевые разрывы будут явно зафиксированы, но upstream SSE не даёт гарантии восстановления пропущенного промежутка без отдельного replay
  API.
