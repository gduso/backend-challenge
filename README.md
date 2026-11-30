# Distributed Wagering Processor

Serviço financeiro distribuído que processa transações de apostas (`BET`, `WIN`, `LOSS`, `REFUND`, `ROLLBACK`) recebidas de múltiplos provedores via **HTTP** e **SQS**, permanecendo correto com mensagens **duplicadas**, **fora de ordem** e processadas **simultaneamente por várias instâncias**.

**Stack:** Bun 1.x · TypeScript estrito · NestJS · PostgreSQL 17 · MikroORM 7 · AWS SQS (LocalStack) · Docker Compose · pino · Prometheus

> Decisões técnicas, trade-offs e limitações: **[ARCHITECTURE.md](./ARCHITECTURE.md)**.

---

## Destaques

- **Dinheiro exato:** `Money` imutável sobre `bigint` em centavos; `numeric(20,2)` no banco; nenhum `number` toca em valores.
- **Invariantes no schema:** saldo ≥ 0, unicidade, ledger append-only, aritmética de cada lançamento, reversão única e **saldo ⇄ ledger verificados no COMMIT** por constraint triggers adiados.
- **Concorrência:** `SELECT … FOR UPDATE` por wallet (sem lock global) + `UNIQUE (wallet_id, wallet_version)` como rede de segurança contra lost update.
- **Idempotência persistente:** `Idempotency-Key` + `payloadHash` (SHA-256 de JSON canônico); replay devolve o resultado original; payload divergente é conflito.
- **Mensageria resiliente:** inbox persistente, ack só após o commit, retry com backoff, DLQ, desligamento gracioso; **transactional outbox** com `FOR UPDATE SKIP LOCKED` para múltiplos publicadores.
- **Testes reais:** 183 testes, nenhum mock de PostgreSQL/SQS — inclusive **3 processos simultâneos**, **SIGKILL no meio do fluxo** e reinício com reconciliação.

## Requisitos

- [Docker](https://docs.docker.com/get-docker/) com Docker Compose v2
- [Bun](https://bun.sh) 1.x (apenas para rodar testes ou a aplicação fora do Docker)

## Início rápido (tudo no Docker)

```bash
docker compose up -d --build --wait
```

Sobe PostgreSQL, LocalStack (filas criadas automaticamente), aplica as migrations e inicia **três instâncias** da aplicação:

| Serviço | Endereço |
|---|---|
| app-1 / app-2 / app-3 | http://localhost:3001 · :3002 · :3003 |
| PostgreSQL | `postgres://wagering:wagering@localhost:5432/wagering` |
| LocalStack (SQS) | http://localhost:4566 |

```bash
curl localhost:3001/health/ready
docker compose logs -f app-1 app-2 app-3     # logs JSON
docker compose down -v                       # derruba e apaga os dados
```

## Desenvolvimento local

```bash
bun install
docker compose up -d --wait postgres localstack
bun run db:migrate
bun run dev            # http://localhost:3000, recarrega ao salvar
```

O Bun carrega `.env` automaticamente; todas as variáveis e seus defaults estão em [`.env.example`](./.env.example).

## Testes

Os testes de integração e concorrência precisam de PostgreSQL e LocalStack de pé (`docker compose up -d --wait postgres localstack`). Eles usam um banco próprio (`wagering_test`, recriado a cada execução) e filas isoladas por teste, sem interferir no ambiente de desenvolvimento.

```bash
bun test                    # tudo (183 testes, ~1 min)
bun run test:unit           # domínio puro, sem infraestrutura (~2s)
bun run test:integration    # PostgreSQL + LocalStack reais
bun run test:concurrency    # 3 processos reais, SIGKILL e reinício
bun run typecheck
```

Cobertura dos cenários obrigatórios:

| Cenário (seção 13 do desafio) | Teste |
|---|---|
| Mesma aposta 50× em paralelo → um débito | `test/integration/submit-wager.test.ts` |
| Duas apostas de 80.00 sobre 100.00 | `test/integration/submit-wager.test.ts` |
| Wallets distintas em paralelo | `test/integration/submit-wager.test.ts` |
| ≥ 3 processos simultâneos | `test/concurrency/multi-instance.test.ts` |
| Worker morto depois do commit e antes do ack | `test/integration/messaging.test.ts` |
| Dois publishers sobre a mesma outbox | `test/integration/messaging.test.ts` |
| ROLLBACK/REFUND antes da referência | `test/integration/messaging.test.ts` |
| Reinício com consistência final | `test/concurrency/multi-instance.test.ts` |
| Migrations, constraints, atomicidade, inbox, retry/DLQ | `test/integration/*` |

## Comandos

| Script | O que faz |
|---|---|
| `bun run start` | inicia a aplicação |
| `bun run dev` | inicia com reload |
| `bun run db:migrate` | aplica migrations pendentes |
| `bun run db:rollback` | reverte a última migration (`-- --all` reverte todas) |
| `bun run db:status` | lista migrations executadas e pendentes |
| `bun run typecheck` | verificação de tipos (`tsc --noEmit`) |

## API

Valores monetários sempre como string decimal de escala 2: `{ "amount": "25.00", "currency": "BRL" }`.

| Método | Rota | Descrição |
|---|---|---|
| `POST` | `/wallets` | cria wallet (saldo inicial vira transação `OPENING` + lançamento) |
| `GET` | `/wallets/:walletId` | consulta wallet |
| `GET` | `/wallets/:walletId/ledger?cursor=&limit=50` | ledger paginado (cursor opaco e estável) |
| `POST` | `/wallets/:walletId/reconciliation` | compara saldo armazenado × ledger |
| `POST` | `/wagering/transactions` | submete transação (header `Idempotency-Key` obrigatório) |
| `GET` | `/wagering/transactions/:transactionId` | consulta por id interno |
| `GET` | `/providers/:providerId/wagering/transactions/:externalTransactionId` | consulta por id do provedor |
| `GET` | `/health/live` · `/health/ready` | liveness · readiness (PostgreSQL + SQS) |
| `GET` | `/metrics` | métricas Prometheus |

**Status de `POST /wagering/transactions`:** `201` processada · `200` replay · `202` aguardando referência · `422` rejeição de negócio (com `failureCode`) · `400` payload inválido · `409` conflito de idempotência · `503` falha transitória (reenvie o mesmo pedido). Detalhes em [ARCHITECTURE.md §12](./ARCHITECTURE.md#12-api-http-mapeamento-de-status).

### Exemplo

```bash
PLAYER=0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1

# 1. cria a wallet
WALLET=$(curl -s -X POST localhost:3001/wallets -H 'content-type: application/json' \
  -d "{\"playerId\":\"$PLAYER\",\"initialBalance\":{\"amount\":\"1000.00\",\"currency\":\"BRL\"}}" \
  | sed 's/.*"id":"\([^"]*\)".*/\1/')

# 2. aposta (repita o comando: a 2ª resposta é 200 com "idempotentReplay": true)
curl -i -X POST localhost:3002/wagering/transactions \
  -H 'content-type: application/json' -H 'Idempotency-Key: provider-a:transaction-123' \
  -d "{\"providerId\":\"provider-a\",\"externalTransactionId\":\"transaction-123\",\"playerId\":\"$PLAYER\",
       \"walletId\":\"$WALLET\",\"roundId\":\"round-987\",\"gameId\":\"fortune-chimp\",
       \"kind\":\"BET\",\"money\":{\"amount\":\"25.00\",\"currency\":\"BRL\"}}"

# 3. ledger e reconciliação
curl -s localhost:3003/wallets/$WALLET/ledger
curl -s -X POST localhost:3001/wallets/$WALLET/reconciliation
```

### Enviando pela fila

```bash
docker compose exec localstack awslocal sqs send-message \
  --queue-url http://localhost:4566/000000000000/wager-transactions.fifo \
  --message-group-id "$WALLET" --message-deduplication-id msg-1 \
  --message-body "{\"messageId\":\"msg-1\",\"type\":\"WagerTransactionRequested\",\"occurredAt\":\"2026-07-29T15:00:00.000Z\",
    \"data\":{\"providerId\":\"provider-a\",\"externalTransactionId\":\"win-1\",\"idempotencyKey\":\"provider-a:win-1\",
    \"playerId\":\"$PLAYER\",\"walletId\":\"$WALLET\",\"roundId\":\"round-987\",\"gameId\":\"fortune-chimp\",
    \"kind\":\"WIN\",\"money\":{\"amount\":\"50.00\",\"currency\":\"BRL\"}}}"

# eventos publicados pela outbox
docker compose exec localstack awslocal sqs receive-message \
  --queue-url http://localhost:4566/000000000000/wagering-events.fifo --max-number-of-messages 10
```

| Fila | Papel |
|---|---|
| `wager-transactions.fifo` | entrada de transações |
| `wager-transactions-dlq.fifo` | mensagens com falha permanente ou acima de `maxReceiveCount` (5) |
| `wagering-events.fifo` | eventos de integração publicados pela outbox |

## Estrutura

```
src/
  domain/            Money, Wallet, WalletLedgerEntry, WagerTransaction, eventos, inbox/outbox — sem I/O
  application/       casos de uso (submissão, abertura, reconciliação, consumo, outbox, referências) e portas
  infrastructure/
    persistence/     MikroORM: records, mappers, unit of work, read model, migrations
    messaging/       SQS: consumidor, publicador de eventos
    http/            controllers, filtro de erros, guard de autenticação, health, métricas
    observability/   pino, Prometheus
    workers/         ciclo de vida dos workers
  app.module.ts      composition root
test/
  unit/  integration/  concurrency/  support/
docker/localstack/   script de criação das filas
```

## Autenticação

Não implementada (decisão documentada em [ARCHITECTURE.md §17](./ARCHITECTURE.md#17-autenticação)): o ponto de extensão `ProviderAuthGuard` está aplicado a todos os endpoints de negócio, com o desenho de integração com Keycloak (OAuth2 client credentials + validação de JWT) descrito. Health e métricas são abertos.
