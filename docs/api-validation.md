# Roteiro de validação manual (bash)

Passo a passo para exercitar no ambiente completo os cenários principais: idempotência, ledger, fila, inbox, mensagens fora de ordem, concorrência entre instâncias e métricas. Roda em **bash** no Linux, no macOS e no Windows (Git Bash ou WSL). Cada etapa depende das variáveis e funções criadas nas anteriores, então use **um único terminal** do início ao fim.

Setup e referência da API no [README](../README.md); decisões e trade-offs no [ARCHITECTURE.md](../ARCHITECTURE.md).

**Pré-requisitos:** `curl`, [`jq`](https://jqlang.org/download/) e Docker Compose v2.

> **Notas**
> - **Git Bash com o jq do Windows:** esse jq termina as linhas com CRLF, e o `\r` invisível quebra URLs montadas a partir dele. Rode antes de tudo: `jq() { command jq -b "$@"; }`
> - Fechar o terminal apaga variáveis e funções, mas não os dados: basta rodar de novo a etapa 0 e redefinir `WALLET` com o id já criado.
> - Os valores esperados supõem que o roteiro é seguido na ordem. Para repeti-lo sobre a mesma base, troque `PROVIDER` e `PLAYER` na etapa 0: os ids externos e as chaves de idempotência derivam deles, então uma nova rodada não colide com a anterior.

## Subindo o ambiente

Na raiz do projeto, suba o ambiente local com Docker Compose. O `--wait` só devolve o terminal depois que Postgres e LocalStack estiverem saudáveis, as migrações tiverem rodado e as três instâncias estiverem de pé (a etapa 1 confirma que elas respondem):

```bash
docker compose up -d --build --wait
```

## 0. Variáveis e funções auxiliares

```bash
PROVIDER=provider-a
PLAYER=0192f28f-5dc0-7d58-bdb2-814ad6a0f4a1

# POST com JSON; imprime o corpo formatado e o status HTTP.
# uso: post <porta> <caminho> <json> [idempotency-key]
post() {
  local out
  out=$(curl -s -w '\n%{http_code}' -X POST "http://localhost:$1$2" \
    -H 'content-type: application/json' ${4:+-H "Idempotency-Key: $4"} -d "$3")
  printf '%s\n' "${out%$'\n'*}" | jq .
  echo "HTTP ${out##*$'\n'}"
}

# Monta o JSON de uma transação para $PLAYER / $WALLET.
# uso: wager <externalTransactionId> <kind> <valor> <roundId> [referenceExternalTransactionId]
wager() {
  jq -nc --arg provider "$PROVIDER" --arg ext "$1" --arg kind "$2" --arg amount "$3" \
    --arg round "$4" --arg ref "${5:-}" --arg player "$PLAYER" --arg wallet "$WALLET" '
    { providerId: $provider, externalTransactionId: $ext, playerId: $player, walletId: $wallet,
      roundId: $round, gameId: "fortune-chimp", kind: $kind,
      money: { amount: $amount, currency: "BRL" } }
    + (if $ref == "" then {} else { referenceExternalTransactionId: $ref } end)'
}

# Ledger em tabela: direção, valor, antes, depois.
ledger() {
  curl -s "localhost:3001/wallets/$1/ledger" |
    jq -r '.items[] | [.direction, .money.amount, .balanceBefore.amount, .balanceAfter.amount, .createdAt] | @tsv' |
    column -t
}

reconcile() { curl -s -X POST "localhost:3001/wallets/$1/reconciliation" | jq .; }

# Consulta uma transação pelo id do provedor.
tx() { curl -s "localhost:${2:-3002}/providers/$PROVIDER/wagering/transactions/$1"; }
```

`${4:+...}` só inclui o header `Idempotency-Key` quando o 4º argumento existe. O `wager` usa `jq -n` para montar o JSON, o que evita escapar aspas à mão.

## 1. Saúde das instâncias

```bash
for p in 3001 3002 3003; do curl -s "localhost:$p/health/ready"; echo; done
for p in 3001 3002 3003; do curl -s "localhost:$p/health/live"; echo; done
```

**Esperado:** `"status":"ok"` com `database` e `sqs` em `up`. O `/health/live` devolve `app-1`, `app-2` e `app-3`, o que comprova que são três processos distintos.

## 2. Wallet

```bash
WALLET=$(curl -s -X POST localhost:3001/wallets -H 'content-type: application/json' \
  -d "$(jq -nc --arg p "$PLAYER" '{playerId: $p, initialBalance: {amount: "1000.00", currency: "BRL"}}')" |
  jq -r .id)
echo "$WALLET"
curl -s "localhost:3001/wallets/$WALLET" | jq .
```

**Esperado:** saldo `1000.00`, `version: 1`. Valores trafegam como string (nunca ponto flutuante); o saldo inicial vira uma transação `OPENING` com lançamento no ledger.

## 3. Idempotência: replay

```bash
BET=$(wager transaction-123 BET 25.00 round-987)
post 3002 /wagering/transactions "$BET" "$PROVIDER:transaction-123"
post 3002 /wagering/transactions "$BET" "$PROVIDER:transaction-123"
post 3003 /wagering/transactions "$BET" "$PROVIDER:transaction-123"
```

**Esperado:** 1ª chamada `201` com saldo `975.00`; as demais `200` com `idempotentReplay: true`, mesmo `transactionId` e saldo inalterado. A chave e o hash SHA-256 do JSON canônico ficam no banco, então qualquer instância reconhece o replay.

## 4. Idempotência: conflito de payload

```bash
post 3001 /wagering/transactions "$(jq -c '.money.amount = "500.00"' <<<"$BET")" "$PROVIDER:transaction-123"
curl -s "localhost:3001/wallets/$WALLET" | jq .balance
```

**Esperado:** `409` com `code: IDEMPOTENCY_CONFLICT` e `existingTransactionId`; saldo continua `975.00`.

## 5. WIN, ledger e reconciliação

```bash
post 3003 /wagering/transactions "$(wager win-123 WIN 60.00 round-987 transaction-123)" "$PROVIDER:win-123"
ledger "$WALLET"
reconcile "$WALLET"
```

**Esperado:** `201`, saldo `1035.00`; ledger com 3 lançamentos encadeados (`CREDIT 1000` → `DEBIT 25` → `CREDIT 60`, o `antes` de cada linha igual ao `depois` da anterior); reconciliação com `consistent: true`, `difference: 0.00`.

## 6. Fila SQS e outbox

```bash
MSG_ID="$PROVIDER-msg-1"
MSG=$(jq -nc --arg id "$MSG_ID" --arg at "$(date -u +%Y-%m-%dT%H:%M:%S.000Z)" \
  --argjson data "$(wager bet-sqs-1 BET 40.00 round-988)" --arg key "$PROVIDER:bet-sqs-1" '
  { messageId: $id, type: "WagerTransactionRequested", occurredAt: $at,
    data: ($data + { idempotencyKey: $key }) }')

docker compose exec -T localstack awslocal sqs send-message \
  --queue-url http://localhost:4566/000000000000/wager-transactions.fifo \
  --message-group-id "$WALLET" --message-deduplication-id "$MSG_ID" --message-body "$MSG"

sleep 2
docker compose logs app-1 app-2 app-3 | grep "wager message processed" | grep "$MSG_ID"
tx bet-sqs-1 | jq '{status, resultingBalance}'

docker compose exec -T localstack awslocal sqs receive-message \
  --queue-url http://localhost:4566/000000000000/wagering-events.fifo --max-number-of-messages 10 |
  jq -r '.Messages[].Body | fromjson | [.eventType, .data.kind // .data.direction, .data.money.amount, .causationId // "-"] | @tsv'
```

Pela fila, a `idempotencyKey` vai dentro de `data`, porque não existe header. O `-T` no `docker compose exec` desliga a alocação de terminal, o que evita erros quando a saída é redirecionada.

**Esperado:** uma instância qualquer loga `status: PROCESSED`, `duplicate: false`; a transação aparece com `resultingBalance` `995.00`. A fila de eventos traz `WagerTransactionProcessed` e `WalletBalanceChanged` para cada transação processada; os originados pela fila carregam `causationId` igual ao `messageId`. A abertura da wallet não gera evento. O `receive-message` traz no máximo 10 mensagens e não as apaga: elas voltam à fila após o visibility timeout.

## 7. Entrega duplicada (inbox)

```bash
docker compose exec -T localstack awslocal sqs send-message \
  --queue-url http://localhost:4566/000000000000/wager-transactions.fifo \
  --message-group-id "$WALLET" --message-deduplication-id "$MSG_ID-redelivery" --message-body "$MSG"

sleep 2
docker compose logs app-1 app-2 app-3 | grep "wager message processed" | grep "$MSG_ID"
curl -s "localhost:3001/wallets/$WALLET" | jq .balance
```

Trocar o deduplication-id fura de propósito a deduplicação do SQS; resta só a inbox do serviço.

**Esperado:** nova linha de log com `"duplicate":true` e o mesmo `transactionId` (possivelmente em outra instância); saldo continua `995.00`.

## 8. Fora de ordem: ROLLBACK antes da aposta

```bash
post 3001 /wagering/transactions "$(wager rollback-ooo-1 ROLLBACK 30.00 round-989 bet-ooo-1)" "$PROVIDER:rollback-ooo-1"

for i in 1 2 3; do tx rollback-ooo-1 | jq -c '{status, referenceAttempts, nextReferenceAttemptAt}'; sleep 3; done
```

**Esperado:** `202` com `status: PENDING_REFERENCE`; a cada consulta `referenceAttempts` sobe e `nextReferenceAttemptAt` se afasta (backoff 1s, 2s, 4s… teto 60s).

Envie a aposta **em até ~2 minutos**: após 10 tentativas (~5 min, `REFERENCE_RETRY_*`) o ROLLBACK é rejeitado.

```bash
post 3003 /wagering/transactions "$(wager bet-ooo-1 BET 30.00 round-989)" "$PROVIDER:bet-ooo-1"
sleep 1
tx rollback-ooo-1 | jq -c '{status, referenceAttempts, resultingBalance}'
ledger "$WALLET"
```

**Esperado:** aposta `201` com saldo `965.00`; o ROLLBACK passa a `PROCESSED` com `resultingBalance` `995.00` **no mesmo instante**, sem esperar a próxima janela do backoff: ao processar a aposta, o serviço acorda os dependentes (`wakeDependents`) e o worker, que varre a cada 500 ms, aplica o ROLLBACK. O ledger termina com `DEBIT 30` → `CREDIT 30`.

## 9. Corrida entre instâncias: 2 × 80.00 sobre 100.00

```bash
PLAYER2=$(od -An -N16 -tx1 /dev/urandom | tr -d ' \n' | sed -E 's/(.{8})(.{4})(.{4})(.{4})(.{12})/\1-\2-\3-\4-\5/')
WALLET2=$(curl -s -X POST localhost:3001/wallets -H 'content-type: application/json' \
  -d "$(jq -nc --arg p "$PLAYER2" '{playerId: $p, initialBalance: {amount: "100.00", currency: "BRL"}}')" |
  jq -r .id)
echo "$WALLET2"

for i in 1 2; do
  (
    body=$(PLAYER=$PLAYER2 WALLET=$WALLET2 wager "race-$i" BET 80.00 round-race)
    out=$(curl -s -w '\n%{http_code}' -X POST "http://localhost:300$i/wagering/transactions" \
      -H 'content-type: application/json' -H "Idempotency-Key: $PROVIDER:race-$i" -d "$body")
    printf '%s\n' "${out%$'\n'*}" |
      jq -r --arg i "$i" --arg code "${out##*$'\n'}" \
        '"race-\($i)  app-\($i)  HTTP \($code)  \(.status)  \(.failureCode // "-")  saldo \(.balance.amount)"'
  ) &
done
wait

reconcile "$WALLET2"
```

Cada jogador só pode ter uma wallet por moeda, por isso o `PLAYER2` é um UUID novo gerado a partir de `/dev/urandom` (se tiver `uuidgen`, `PLAYER2=$(uuidgen)` serve). O `&` dispara cada aposta num subprocesso e o `wait` espera as duas; `race-1` vai para a app-1 e `race-2` para a app-2.

**Esperado:** uma aposta `201` (saldo `20.00`) e a outra `422` com `INSUFFICIENT_FUNDS` e saldo `20.00`. A perdedora esperou o `SELECT … FOR UPDATE` da wallet e leu o saldo já atualizado. Reconciliação com `checkedEntries: 2` e `consistent: true`.

## 10. Estresse: a mesma aposta 50× nas 3 instâncias

```bash
STRESS=$(wager stress-1 BET 10.00 round-stress)
RESULTS=$(mktemp)
for i in $(seq 1 50); do
  port=$((3001 + i % 3))
  (
    out=$(curl -s -w '\n%{http_code}' -X POST "http://localhost:$port/wagering/transactions" \
      -H 'content-type: application/json' -H "Idempotency-Key: $PROVIDER:stress-1" -d "$STRESS")
    echo "$port ${out##*$'\n'} $(printf '%s\n' "${out%$'\n'*}" | jq -r .transactionId)" >> "$RESULTS"
  ) &
done
wait

echo "--- por status HTTP";  awk '{print $2}' "$RESULTS" | sort | uniq -c
echo "--- por porta";        awk '{print $1}' "$RESULTS" | sort | uniq -c
echo "--- transactionIds distintos: $(awk '{print $3}' "$RESULTS" | sort -u | wc -l)"
reconcile "$WALLET" | jq '{consistent, checkedEntries, saldo: .storedBalance.amount}'
```

Cada subprocesso grava uma linha (`porta status transactionId`) no arquivo temporário; os resumos vêm depois do `wait`.

**Esperado:** exatamente **1 × `201`** e 49 × `200`, cerca de 17 requisições por porta, **1** `transactionId` distinto, saldo `985.00` (um único débito) e `checkedEntries: 7`. Um `503` eventual não é defeito (é a constraint de unicidade barrando uma criação simultânea, e o reenvio vira replay). Dois `201` ou dois `transactionId` seriam.

## 11. Métricas

```bash
for p in 3001 3002 3003; do
  echo "===== porta $p"
  curl -s "localhost:$p/metrics" | grep -E '^wagering_(transactions|duplicates|retries|lock|dlq|reconciliations)'
done
```

Cada instância conta só o que ela mesma atendeu (rótulo `instance_id`); o Prometheus soma. Nesta sequência:
- `wagering_transactions_total` reflete cada transação nova por `status`, `channel` (`http`, `sqs`, `worker`) e `failure_code`
- `wagering_duplicates_detected_total` soma 49 replays do estresse + os da etapa 3 (`kind="idempotency"`) e 1 re-entrega (`kind="inbox"`)
- `wagering_retries_total{kind="reference"}` mostra as tentativas do ROLLBACK pendente

Tentativas e resolução podem cair em instâncias diferentes, porque os workers disputam as pendências com `FOR UPDATE SKIP LOCKED`. Contadores nunca incrementados (como `lock_conflicts` e `dlq`) não aparecem. Os contadores são acumulados desde o início de cada processo, então incluem rodadas anteriores do roteiro.

## Encerrando

```bash
rm -f "$RESULTS"
docker compose down -v   # derruba o ambiente e apaga os dados
```
