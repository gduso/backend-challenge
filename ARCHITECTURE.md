# Arquitetura — Distributed Wagering Processor

Este documento registra **as decisões técnicas, os trade-offs e as limitações** da solução. O `README.md` cobre setup e comandos.

> Princípio que guiou todas as decisões: **o banco de dados é a última linha de defesa.** Locks, inbox e outbox fazem o sistema funcionar bem; as constraints do PostgreSQL garantem que, mesmo se algo falhar, o resultado é um erro — nunca dinheiro errado.

---

## Sumário

1. [Visão geral](#1-visão-geral)
2. [Camadas e dependências](#2-camadas-e-dependências)
3. [Fluxo de uma transação](#3-fluxo-de-uma-transação)
4. [Money](#4-money)
5. [ORM, mapeamento e estratégia transacional](#5-orm-mapeamento-e-estratégia-transacional)
6. [Concorrência](#6-concorrência)
7. [Idempotência](#7-idempotência)
8. [Schema: invariantes garantidas pelo banco](#8-schema-invariantes-garantidas-pelo-banco)
9. [Máquina de estados da WagerTransaction](#9-máquina-de-estados-da-wagertransaction)
10. [Regras de negócio e interpretações adotadas](#10-regras-de-negócio-e-interpretações-adotadas)
11. [Taxonomia de failureCode](#11-taxonomia-de-failurecode)
12. [API HTTP: mapeamento de status](#12-api-http-mapeamento-de-status)
13. [Consumidor SQS](#13-consumidor-sqs)
14. [Transactional Outbox](#14-transactional-outbox)
15. [Referências fora de ordem](#15-referências-fora-de-ordem)
16. [Observabilidade](#16-observabilidade)
17. [Autenticação](#17-autenticação)
18. [Estratégia de testes](#18-estratégia-de-testes)
19. [Trade-offs e limitações](#19-trade-offs-e-limitações)

---

## 1. Visão geral

```mermaid
flowchart LR
  P[Provedores de jogos] -- HTTP --> API
  P -- SQS FIFO --> Q[(wager-transactions.fifo)]
  Q -- falha permanente / maxReceiveCount --> DLQ[(wager-transactions-dlq.fifo)]

  subgraph Instância["Instância (×3 no Compose)"]
    API[HTTP API<br/>NestJS]
    C[Consumidor SQS]
    UC[SubmitWagerTransaction<br/>use case único]
    W[Worker<br/>PENDING_REFERENCE]
    O[Publicador<br/>da Outbox]
    API --> UC
    C --> UC
    W --> UC2[WagerApplier]
    UC --> UC2
  end

  Q --> C
  UC2 -- "1 transação SQL:<br/>tx + saldo + ledger + inbox + outbox" --> DB[(PostgreSQL)]
  O -- "FOR UPDATE SKIP LOCKED" --> DB
  O --> E[(wagering-events.fifo)]
```

Toda instância roda os mesmos componentes. Não há líder, nem lock global, nem estado em memória que precise ser compartilhado: **toda coordenação acontece no PostgreSQL**.

## 2. Camadas e dependências

```
src/
  domain/          regras de negócio puras — sem NestJS, sem ORM, sem I/O
  application/     casos de uso + portas (interfaces) que eles precisam
  infrastructure/  adaptadores: MikroORM, SQS, HTTP (NestJS), pino, Prometheus
  app.module.ts    composition root — o único lugar que liga portas a adaptadores
```

As dependências apontam sempre para dentro (`infrastructure → application → domain`). Consequências práticas:

- As regras financeiras são testadas em milissegundos, sem banco (`test/unit`).
- O domínio não importa nada do ORM nem do NestJS — exigência do desafio para `Money`.
- Os casos de uso não têm decorators do NestJS: são instanciados por factories no `app.module.ts`.

Modelagem conforme a seção 6.0 do desafio: construtores `private`, factories estáticas (`create`/`open`/`receive`/`enqueue`) que **validam**, e `rehydrate` que **só reconstrói** estado persistido (uma transação gravada como `PROCESSED` ontem não pode falhar ao ser carregada hoje porque uma regra mudou).

## 3. Fluxo de uma transação

```mermaid
sequenceDiagram
  autonumber
  participant P as Provedor
  participant H as HTTP / Consumidor SQS
  participant U as SubmitWagerTransaction
  participant DB as PostgreSQL
  participant O as Publicador Outbox
  participant E as wagering-events

  P->>H: BET (Idempotency-Key)
  H->>U: comando validado (mesma validação p/ HTTP e SQS)
  U->>DB: BEGIN
  opt veio da fila
    U->>DB: INSERT inbox ON CONFLICT DO NOTHING
    Note over U,DB: conflito → redelivery: devolve o resultado original
  end
  U->>DB: SELECT wallet FOR UPDATE
  Note over U,DB: escritores da MESMA wallet entram em fila aqui
  U->>DB: busca Idempotency-Key
  alt já existe
    U-->>H: replay (mesmo payload) ou 409 (payload diferente)
  else nova
    U->>U: processWager() — decisão pura do domínio
    U->>DB: INSERT tx, INSERT ledger, UPDATE wallet, INSERT outbox
    U->>DB: COMMIT (constraint triggers adiados validam saldo × ledger)
    U-->>H: resultado
  end
  H-->>P: 201 / 200 / 202 / 422 (HTTP) ou ack (SQS)
  O->>DB: SELECT … FOR UPDATE SKIP LOCKED
  O->>E: publica (MessageDeduplicationId = eventId)
  O->>DB: marca published_at e COMMIT
```

## 4. Money

- **Representação interna: `bigint` em unidades mínimas (centavos).** `"25.00"` vira `2500n`. Toda a aritmética é inteira e exata; nenhum `number` toca em valores monetários.
- **Por que não `decimal.js`:** com escala fixa de 2 casas, inteiros resolvem o problema com menos superfície e sem dependência. Se escalas variáveis por moeda fossem necessárias (ex.: JPY com 0 casas, criptomoedas com 8), a escala viraria um atributo da moeda — o restante do modelo não muda.
- **Entrada estrita** (`Money.from`): regex `^(0|[1-9]\d*)(\.\d{1,2})?$` rejeita `NaN`, `Infinity`, notação científica, string vazia, negativos, zeros à esquerda e mais de 2 casas. Um `amount` numérico no JSON (`25` em vez de `"25.00"`) é rejeitado.
- **Saída:** sempre string de escala fixa (`"25.00"`), via `toJSON()`.
- **Persistência:** `numeric(20,2)` + coluna `currency char(3)`. O driver devolve `numeric` como **string** (MikroORM `DecimalType` em modo `"string"`), reidratada com `Money.fromSigned`.
- **Multi-moeda:** o modelo inteiro carrega a moeda; operações entre moedas lançam `CurrencyMismatchError` (testado). O desafio pode assumir só BRL, mas uma wallet USD funciona igual.

## 5. ORM, mapeamento e estratégia transacional

**MikroORM 7** (preferencial no desafio), pelos três recursos que o problema exige: `em.transactional()`, `LockMode` e Unit of Work com Identity Map.

- **Records separados do domínio.** As tabelas são mapeadas com `EntitySchema` em classes de persistência simples (`WalletRecord`, `WagerTransactionRecord`…). `mappers.ts` converte record ⇄ agregado usando as factories `rehydrate`. Assim o domínio não tem decorators nem tipos do ORM, e o mapeamento do `Money` (duas colunas → um value object) fica explícito.
- **Uma transação SQL por caso de uso.** `MikroOrmUnitOfWork.run()` cria um `EntityManager` novo (`em.fork()`, Identity Map isolado) dentro de `em.transactional()`. As escritas são acumuladas (`persist`) e enviadas juntas no `flush` do COMMIT; a Unit of Work ordena os INSERTs pelas relações (wallet → transação → lançamento).
- **Portas:** os casos de uso conhecem só `UnitOfWork`/`WageringStore` (interfaces). O adaptador MikroORM é o único que conhece SQL.
- **Erros do driver traduzidos** (`translateDriverError`): violação de unicidade → `ConcurrentWriteError`; conexão, deadlock, lock timeout e SQLSTATEs transitórios → `TransientInfrastructureError` (503 no HTTP, retry na fila).

**Migrations** (`src/infrastructure/persistence/migrations`): SQL escrito à mão dentro de classes `Migration` do MikroORM, registradas explicitamente em lista ordenada (sem descoberta por glob), executadas em transação (`allOrNothing`) e reversíveis (`down()`), com teste automatizado de ida-volta-ida. O SQL é manual porque triggers, constraint triggers adiados, índices únicos parciais e `CHECK` com `CASE` não são gerados a partir das entidades — e são justamente as garantias avaliadas.

## 6. Concorrência

**Unidade de concorrência: a wallet.** Estratégia: **lock pessimista por linha** + **rede de segurança no schema**.

1. Todo caso de uso que altera saldo começa com `SELECT … FROM wallets WHERE id = ? FOR UPDATE` (`LockMode.PESSIMISTIC_WRITE`). Escritores da mesma wallet são serializados pelo PostgreSQL; wallets diferentes seguem em paralelo. **Não há lock global** (restrição 6).
2. O lock é tomado **antes** de checar a idempotência — é o que faz a mesma aposta enviada 50× em paralelo gerar um único débito: a primeira processa e comita; as outras 49 entram em seguida, encontram a chave e devolvem replay.
3. **Ordem de locks fixa — sempre wallet, depois transação** — no caminho de submissão e no worker de referências, eliminando deadlocks entre eles.
4. Se a wallet **não existe** não há linha para travar; então a unicidade de `idempotency_key` resolve a corrida: o perdedor recebe `ConcurrentWriteError`, o caso de uso tenta uma vez mais e cai no replay.

**Rede de segurança.** Mesmo sem o lock, o saldo não pode ficar errado: `UNIQUE (wallet_id, wallet_version)` no ledger impede que dois escritores produzam a mesma próxima versão, e os constraint triggers verificam saldo × ledger no COMMIT. Isso foi **verificado removendo o lock** temporariamente: no cenário 100/80+80 o banco recusou o segundo lançamento e o retry rejeitou a aposta corretamente; na wallet disputada por 30 apostas, as requisições excedentes **falharam com erro** — nunca com débito indevido.

**Por que pessimista e não otimista.** O lock otimista (coluna `version` + retry) escala melhor com baixa disputa, mas numa *hot wallet* vira tempestade de retries com latência imprevisível e precisa de política de retry por caso. O pessimista é determinístico, simples de raciocinar e de explicar; o custo — escritas de uma mesma wallet serializadas — é intrínseco ao problema (o saldo de uma wallet *é* sequencial). Ver limitações na seção 19.

**SQS FIFO é otimização, não garantia.** `MessageGroupId` ordena mensagens por grupo e a deduplicação do broker reduz duplicatas, mas a correção vem do banco (inbox + unicidade + lock).

## 7. Idempotência

- **Fonte da verdade:** o header `Idempotency-Key` (HTTP) / `data.idempotencyKey` (SQS), persistido com `UNIQUE`. Default recomendado: `"{providerId}:{externalTransactionId}"`.
- **`payloadHash` = `hex(SHA-256(JSON canônico))`** do subconjunto de negócio: `providerId, externalTransactionId, playerId, walletId, roundId, gameId, kind, money{amount normalizado, currency}, referenceExternalTransactionId`. JSON canônico = chaves ordenadas recursivamente, sem espaços, campos `undefined` omitidos. O header, `messageId`, `occurredAt` e ids de correlação **não** entram. O valor é normalizado (`"25"` e `"25.00"` são a mesma operação). Implementação: `src/application/payload-hash.ts`.
- **Mesma chave + mesmo hash → replay**: devolve o resultado **original** gravado, inclusive o saldo observado naquele momento (`resulting_balance`), com `idempotentReplay: true`.
- **Mesma chave + hash diferente → conflito** (409 / DLQ), nunca replay.
- **Mesmo `externalTransactionId` com outra chave → conflito**, garantido por `UNIQUE (provider_id, external_transaction_id)`.
- **Inbox** (fila): `INSERT … ON CONFLICT DO NOTHING` em `(consumer_name, message_id)` **na mesma transação** dos efeitos. O hash da inbox cobre o envelope inteiro: mesmo `messageId` com corpo diferente é bug do produtor → DLQ.
- **Nada em memória** participa da idempotência (restrição 2).

## 8. Schema: invariantes garantidas pelo banco

| Garantia | Mecanismo |
|---|---|
| Saldo nunca negativo | `CHECK (balance >= 0)` em `wallets`; `CHECK` em `balance_before/after` no ledger |
| Uma wallet por player + moeda | `UNIQUE (player_id, currency)` |
| Operação do provedor única | `UNIQUE (provider_id, external_transaction_id)`, `UNIQUE (idempotency_key)` |
| ≤ 1 lançamento por transação e wallet | `UNIQUE (wallet_id, transaction_id)` |
| Aritmética de cada lançamento | `CHECK (balance_after = balance_before ± amount)` |
| Moeda do lançamento = moeda da wallet | FK composta `(wallet_id, currency) → wallets(id, currency)` |
| Ledger imutável | triggers rejeitam `UPDATE`, `DELETE` e `TRUNCATE` |
| Sem lost update | `UNIQUE (wallet_id, wallet_version)` |
| `version` só muda com o saldo, sempre +1 | trigger `wallets_guard_update` |
| **Saldo ⇄ ledger sempre batem** | constraint triggers `DEFERRABLE INITIALLY DEFERRED` em `wallets` e no ledger: no COMMIT, `wallet.balance/version` = último lançamento |
| Cadeia do ledger sem lacunas | constraint trigger: `balance_before` = `balance_after` do lançamento anterior |
| Reversão única por referência | índice único parcial em `reference_transaction_id WHERE kind IN ('REFUND','ROLLBACK') AND status='PROCESSED'` |
| Terminal é imutável | trigger rejeita qualquer `UPDATE` em linha `PROCESSED/REJECTED/FAILED` e mudança de colunas de negócio |
| REFUND/ROLLBACK exigem referência | `CHECK` |
| `failure_code` ⇔ `REJECTED/FAILED` | `CHECK` |
| Auditoria preservada | triggers rejeitam `DELETE` em `wallets` e `wager_transactions` |

Os testes em `test/integration/schema.test.ts` exercitam cada linha com **SQL puro**, sem passar pela aplicação.

Índices de trabalho: `outbox_messages (next_attempt_at, occurred_at) WHERE published_at IS NULL`; `wager_transactions (next_reference_attempt_at) WHERE status = 'PENDING_REFERENCE'`; `(provider_id, reference_external_transaction_id)` para acordar dependentes; `(wallet_id, id)` para paginação do ledger.

## 9. Máquina de estados da WagerTransaction

```mermaid
stateDiagram-v2
  [*] --> PENDING: create()
  PENDING --> PROCESSED: aplicada
  PENDING --> REJECTED: regra de negócio
  PENDING --> FAILED: erro permanente de infra
  PENDING --> PENDING_REFERENCE: referência ausente / não final
  PENDING_REFERENCE --> PENDING_REFERENCE: nova tentativa (backoff)
  PENDING_REFERENCE --> PROCESSED
  PENDING_REFERENCE --> REJECTED: inclusive REFERENCE_NOT_FOUND ao esgotar
  PENDING_REFERENCE --> FAILED
  PROCESSED --> [*]
  REJECTED --> [*]
  FAILED --> [*]
```

`PROCESSED`, `REJECTED` e `FAILED` são terminais: qualquer transição a partir deles lança `InvalidTransactionStateError` (erro de programação) **e** é rejeitada pelo trigger no banco. `OPENING` nasce `PROCESSED`, só via `WagerTransaction.createOpening` (interno); a API e a fila rejeitam o kind `OPENING`.

`PENDING` existe no modelo, mas na prática uma transação nunca é *persistida* nesse estado: ela é criada e decidida na mesma transação SQL.

## 10. Regras de negócio e interpretações adotadas

| Kind | Saldo | Ledger | Referência |
|---|---|---|---|
| `BET` | débito | 1 `DEBIT` | proibida |
| `WIN` | crédito | 1 `CREDIT` | opcional; só `BET` |
| `LOSS` | — | nenhum | opcional; só `BET` |
| `REFUND` | crédito | 1 `CREDIT` | obrigatória; só `BET` |
| `ROLLBACK` | inverso da referência | 1 lançamento invertido | obrigatória; `BET`, `WIN` ou `REFUND` |

Ordem das verificações (`processWager`): wallet existe → wallet pertence ao player → moeda → referência → saldo.

**Interpretações (decisões minhas, onde o enunciado deixa margem):**

1. **Uma transação só pode ser revertida uma vez, por qualquer tipo.** O enunciado diz "não pode ser revertida duas vezes pelo *mesmo tipo*", mas permitir `REFUND` **e** `ROLLBACK` da mesma `BET` creditaria o jogador duas vezes. Optei pela regra mais segura, garantida pelo índice único parcial. (Um `ROLLBACK` de um `REFUND` continua permitido: ele reverte o *refund*, não a `BET`.)
2. **`LOSS` aceita `0.00`** (não move saldo); demais kinds exigem valor positivo.
3. **`WIN`/`LOSS` com referência informada** seguem as mesmas regras de escopo; se ela não chegou, também aguardam em `PENDING_REFERENCE`.
4. **Referência existente mas ainda não final** (ex.: `ROLLBACK` de um `WIN` que espera a própria `BET`) → o dependente também aguarda; ao esgotar, `REFERENCE_NOT_PROCESSED`.
5. **Referência `REJECTED`/`FAILED`** → `REFERENCE_NOT_PROCESSED` (não há o que reverter).
6. **Wallet inexistente** → a transação é persistida como `REJECTED / WALLET_NOT_FOUND` (auditável e replayable), por isso `wager_transactions.wallet_id` não tem FK.
7. **Reversão que deixaria saldo negativo** → `REVERSAL_INSUFFICIENT_FUNDS`, distinto de `INSUFFICIENT_FUNDS` (regra 9).
8. **Replay de `PENDING_REFERENCE`** devolve o estado **atual** (que pode já ter virado `PROCESSED`), pois o pedido original ainda não tinha resultado final.

## 11. Taxonomia de failureCode

Todo `failureCode` é **terminal para aquela transação**: reenviar o mesmo payload devolve o mesmo resultado (replay). Para um resultado diferente o provedor precisa de um novo `externalTransactionId`.

| Código | Quando | O provedor deve |
|---|---|---|
| `INSUFFICIENT_FUNDS` | BET maior que o saldo | desistir / informar o jogador |
| `REVERSAL_INSUFFICIENT_FUNDS` | ROLLBACK/REFUND deixaria saldo negativo (ex.: WIN já gasto) | escalar para operação manual |
| `WALLET_NOT_FOUND` | `walletId` inexistente | corrigir o payload |
| `WALLET_PLAYER_MISMATCH` | `playerId` não é dono da wallet | corrigir o payload |
| `CURRENCY_MISMATCH` | moeda da operação ≠ moeda da wallet | corrigir o payload |
| `REFERENCE_NOT_FOUND` | referência não chegou dentro do limite de tentativas | enviar a operação referenciada e uma nova reversão |
| `REFERENCE_MISMATCH` | referência de outro player/wallet/moeda/rodada | corrigir o payload |
| `INVALID_REFERENCE_KIND` | tipo não permitido (ex.: REFUND de WIN) | corrigir o payload |
| `REFERENCE_NOT_PROCESSED` | referência terminou REJECTED/FAILED (ou nunca ficou final) | desistir |
| `REFERENCE_ALREADY_REVERSED` | a referência já foi revertida | nada a fazer (já revertido) |
| `REVERSAL_AMOUNT_MISMATCH` | valor ≠ valor da referência (reversão parcial fora de escopo) | corrigir o payload |
| `PROCESSING_FAILED` | falha permanente de infraestrutura (status `FAILED`) | contatar o operador |

## 12. API HTTP: mapeamento de status

Um único `ErrorFilter` + `statusFor()` garantem consistência entre todos os endpoints.

| Situação | Status | Reenviar? |
|---|---|---|
| Transação processada (nova) | **201** | — |
| Replay de processada | **200** (`idempotentReplay: true`) | — |
| Aceita, aguardando referência | **202** | não; consultar via GET |
| Rejeição de negócio | **422** + `failureCode` | **não** (resultado terminal) |
| Payload inválido | **400** + `details` | após corrigir |
| Conflito de idempotência | **409** | não (bug do produtor) |
| Wallet duplicada | **409** | não |
| Recurso inexistente | **404** | — |
| Falha transitória (banco fora, deadlock, corrida perdida) | **503** + `Retry-After` | **sim, o mesmo pedido** (seguro: idempotente) |
| Erro inesperado | **500** | investigar |

Erros têm corpo `{ "error": { "code", "message", "correlationId", ... } }`. `X-Correlation-Id` é aceito, propagado aos logs/eventos e devolvido na resposta.

## 13. Consumidor SQS

`ConsumeWagerMessage` (aplicação) **decide**; `SqsWagerConsumer` (infra) **executa**:

| Resultado | Ação | Exemplos |
|---|---|---|
| Sucesso, replay ou rejeição de negócio | **ack** (`DeleteMessage`) após o COMMIT | `PROCESSED`, `REJECTED`, `PENDING_REFERENCE`, redelivery pega pela inbox |
| Transitório | **retry**: `ChangeMessageVisibility` com backoff `5s·2^(n-1)` (teto 300s); o broker reentrega e, ao passar de `maxReceiveCount` (5), a RedrivePolicy move para a DLQ | banco fora, deadlock, erro inesperado |
| Permanente | **DLQ imediata** com atributo `deadLetterReason` e corpo original, depois delete | JSON malformado, envelope inválido, payload inválido, conflito de idempotência, mesmo `messageId` com outro corpo |

- **Payload inválido vai para a DLQ, não é descartado:** na fila o provedor não recebe um 400; a mensagem fica preservada para inspeção e replay.
- **Ordenação:** mensagens do mesmo `MessageGroupId` são processadas em ordem; grupos diferentes em paralelo.
- **SIGTERM:** o polling para (long poll abortado), mensagens em andamento têm até 10s para terminar; as que não terminarem têm a visibilidade devolvida para `0`, e outra instância as pega imediatamente. Se o processo morrer de verdade (SIGKILL), a transação SQL aberta sofre rollback e a mensagem reaparece após o visibility timeout — testado.
- O `WorkersService` para os workers em `beforeApplicationShutdown`, **antes** do servidor HTTP e do pool do banco.

## 14. Transactional Outbox

- Eventos são gravados em `outbox_messages` **na mesma transação** da mudança financeira (restrição 4: nada é publicado antes do COMMIT).
- O publicador reivindica lotes com **`FOR UPDATE SKIP LOCKED`**: N publicadores em N instâncias pegam linhas disjuntas sem esperar uns pelos outros (testado; removendo o `SKIP LOCKED`, o teste detecta 80 publicações para 40 eventos).
- Só marca `published_at` **depois** do aceite do broker, e essa marca comita com o lote. Morreu entre o aceite e o COMMIT? A linha continua pendente e é republicada — **at-least-once**, com o **mesmo `eventId`**.
- Falha do broker → `scheduleRetry` com backoff exponencial (1s … 5 min), `attempts` e `last_error` registrados.
- Publicação em `wagering-events.fifo` com `MessageGroupId = aggregateId` (ordem por agregado) e `MessageDeduplicationId = eventId` (o broker descarta republicações em 5 min). **Consumidores devem deduplicar por `eventId`** — a janela do broker é otimização.
- Eventos: `WagerTransactionProcessed` (inclusive LOSS), `WagerTransactionRejected`, `WalletBalanceChanged` (só quando o saldo muda), `WagerTransactionPendingReference` (emitido **uma vez**, na primeira espera — não a cada retry). Envelope = classe abstrata `IntegrationEvent` com `eventType` e `version` fixados em cada subclasse; `data` só contém JSON estável (`MoneyProps`, nunca a instância `Money`).

## 15. Referências fora de ordem

- Referência ausente → `PENDING_REFERENCE` com `next_reference_attempt_at` calculado por backoff exponencial.
- **Política: 1s, 2s, 4s, 8s … teto 60s, 10 tentativas (≈ 5 minutos).** Justificativa: provedores entregam a operação referenciada em segundos; passados alguns minutos, ela está muito mais provavelmente *perdida* do que *atrasada*, e manter o dependente aberto só adia uma resposta definitiva. Configurável por ambiente.
- Esgotado → `REJECTED / REFERENCE_NOT_FOUND` + evento `WagerTransactionRejected`.
- **Acordar dependentes:** quando uma transação é processada, os `PENDING_REFERENCE` que a referenciam têm `next_reference_attempt_at` antecipado para *agora* (mesma transação SQL), então o worker os resolve no ciclo seguinte em vez de esperar o backoff.
- Worker: lista vencidos sem lock; para cada um, em sua própria transação, trava a wallet, depois a transação com `SKIP LOCKED`, reconfirma que ainda está vencida e reaplica com o mesmo `WagerApplier` da submissão.

## 16. Observabilidade

- **Logs** (pino): JSON, uma linha por evento, com `service`, `instanceId`, `correlationId`, `messageId`, `transactionId`, `walletId`, `providerId`. **Nenhum valor monetário ou payload é logado**; por defesa em profundidade, campos como `money`, `amount`, `balance`, `payload`, `data` são censurados via `redact` mesmo se passados por engano (testado).
- **Métricas** (Prometheus, `GET /metrics`):

| Métrica | Exigência |
|---|---|
| `wagering_transactions_total{status,channel,failure_code}` | transações por status |
| `wagering_duplicates_detected_total{kind=idempotency\|inbox}` | duplicatas detectadas |
| `wagering_retries_total{kind=sqs\|outbox\|reference}` | retries |
| `wagering_dlq_messages_total{reason}` | mensagens em DLQ |
| `wagering_lock_conflicts_total{kind}` | conflitos de lock / corridas |
| `wagering_outbox_lag_seconds` | outbox lag (idade do evento pendente mais antigo) |
| `wagering_processing_duration_seconds{channel}` | latência de processamento (histograma) |
| `wagering_reconciliations_total{result}` | divergências de reconciliação |

- **Health:** `/health/live` (processo vivo, sem dependências) e `/health/ready` (PostgreSQL e SQS alcançáveis; 503 caso contrário). Sem autenticação.
- **Reconciliação:** `POST /wallets/:id/reconciliation` lê saldo armazenado e saldo reconstruído **na mesma instrução SQL** (mesmo snapshot). Divergência é logada como erro, contada em métrica e sinalizada — **nunca corrigida silenciosamente**.

## 17. Autenticação

**Não implementada, por decisão de timebox** (vale 0 pontos e não deve competir com correção financeira). O ponto de extensão existe e está aplicado: `ProviderAuthGuard` (no-op) em todos os endpoints de negócio, e a interface `ProviderIdentity`.

Desenho que eu adotaria:

1. **Keycloak** no Compose, um *realm* para provedores; cada provedor é um *client* confidencial usando **OAuth2 client credentials**.
2. O guard valida o **Bearer JWT**: assinatura pelo JWKS do realm (com cache), `iss`, `aud`, `exp`.
3. Mapeia `azp`/`client_id` para `ProviderIdentity.providerId` e **rejeita (403) quando o `providerId` do corpo difere do autenticado** — impede um provedor de operar em nome de outro.
4. `/health/*` e `/metrics` ficam abertos (restringidos na rede). Mensagens SQS são canal interno confiável, mas o `providerId` de cada mensagem passa pelas mesmas validações de domínio.

## 18. Estratégia de testes

| Suíte | O que prova | Infra |
|---|---|---|
| `test/unit` | `Money`, invariantes da `Wallet`, ledger, máquina de estados, BET/WIN/LOSS/REFUND/ROLLBACK, conflito de moeda, eventos, outbox/inbox | nenhuma |
| `test/integration/schema` | cada constraint/trigger com SQL puro; migrations reversíveis | PostgreSQL |
| `test/integration/submit-wager` | idempotência, replay, conflito, inbox, atomicidade (crash antes do COMMIT), corridas: §8, 50× a mesma aposta, hot wallet, wallets distintas | PostgreSQL |
| `test/integration/http-api` | contratos e todos os códigos de status, paginação estável | PostgreSQL |
| `test/integration/messaging` | worker morto depois do commit e antes do ack, duplicata no broker, retry → DLQ, recuperação, SIGTERM, dois publishers, crash entre aceite do broker e COMMIT, referência fora de ordem | PostgreSQL + LocalStack |
| `test/integration/observability` | logs, redact, métricas, health 200/503 | PostgreSQL + LocalStack |
| `test/concurrency` | **3 processos reais**, SIGKILL no meio do fluxo + reinício, reinício completo + reconciliação | PostgreSQL + LocalStack |

Nenhum teste substitui PostgreSQL ou SQS por mock. **Todo teste que move dinheiro verifica a invariante `wallet.balance == saldo reconstruído pelo ledger`.**

**Os testes testam alguma coisa?** Além de garantir `await` em todas as asserções assíncronas, as proteções críticas foram sabotadas de propósito para confirmar que o teste correspondente falha: trigger de imutabilidade do ledger, lock da wallet e `SKIP LOCKED` da outbox.

## 19. Trade-offs e limitações

- **Throughput de uma *hot wallet* é serial.** Todas as escritas de uma mesma wallet passam pelo lock da linha. É inerente (o saldo é sequencial), mas limita a vazão por wallet à latência de uma transação. Mitigações possíveis: transações curtas (já são), particionar o consumo por `walletId`, ou ledger de partidas dobradas com sub-contas.
- **Outbox é at-least-once.** Duplicatas são possíveis por design; consumidores precisam deduplicar por `eventId`. Não há consumidor de eventos neste repositório.
- **Polling** na outbox e no worker de referências (500 ms por padrão), não `LISTEN/NOTIFY`. Simples e robusto; acrescenta até um intervalo de latência à publicação. Idle, o custo é uma query indexada por intervalo.
- **Inbox cresce indefinidamente.** Em produção, uma rotina de retenção apagaria registros mais antigos que a retenção máxima da fila (o SQS não reentrega após 14 dias).
- **Status `FAILED`** existe no modelo e no schema, mas o fluxo atual não o produz: falhas de infraestrutura são tratadas como transitórias (retry/DLQ) e não chegam a gravar uma transação. Ele fica disponível para um processo de *poison message* que queira registrar a falha como auditável.
- **Reconciliação é sob demanda.** Um job periódico chamando o mesmo caso de uso para todas as wallets é extensão direta.
- **`idempotency_key` é única globalmente**, não por provedor — com o formato recomendado `provider:transaction` isso é equivalente.
- **Uma só moeda testada ponta a ponta (BRL)**, com o modelo multi-moeda e conflitos de moeda testados.
- **Ledger de partida simples.** Partidas dobradas (diferencial opcional) não foram implementadas.
- **Autenticação** apenas como ponto de extensão (seção 17).
- **LocalStack ≠ AWS**: semântica de FIFO/redrive é fiel o suficiente para os testes, mas tempos de visibilidade e limites de throughput reais diferem.
