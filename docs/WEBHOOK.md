# Enrollment Sync And Webhook

La webapp supporta due meccanismi complementari per importare iscrizioni:

- sync pull verso un'API esterna
- webhook push verso `POST /api/v1/webhooks/enrollments`

Entrambi i flussi convergono in `src/lib/services/enrollments.ts` e aggiornano:

- `enrollments`
- `subscribers`
- `enrollment_sync_log`
- `enrollment_webhook_log` (solo per richieste webhook autenticate)

## Configurazione

La configurazione non usa variabili ambiente dedicate. Viene salvata nella tabella `settings`:

- `enrollment_api_url`
- `enrollment_api_key`
- `webhook_enrollment_secret`

Dal pannello `/settings` e' possibile:

- salvare URL e API key del sistema esterno (la chiave salvata non viene mai rimostrata: il campo
  vuoto la lascia invariata, `enrollment_api_key: null` nel PATCH la rimuove)
- testare la connessione con `POST /api/v1/settings/enrollment-api/test` (senza `key` nel body usa
  quella salvata)
- leggere su richiesta o rigenerare il secret webhook

Tutte queste operazioni richiedono ruolo `admin`.

## Sync pull

Endpoint admin:

```text
POST /api/v1/courses/sync
```

Comportamento:

- richiede sessione admin
- legge `enrollment_api_url` e `enrollment_api_key` da `settings`
- chiama `GET {apiUrl}/api/v1/enrollments?status=COMPLETED&page=N&limit=100`
- importa le nuove iscrizioni nel DB locale; quelle gia' presenti (stesso `external_id`) non
  vengono sovrascritte, salvo un cambio di calendario che coinvolge un corso non contiguo: se il
  payload indica `scheduleMode` e il calendario ricevuto o quello salvato e' `NON_CONTIGUOUS*`,
  vengono aggiornati `schedule_mode`, le giornate in `enrollment_schedule_days`, `start_date`,
  `end_date` e le date corso (`course_start_date`/`course_end_date`) del subscriber collegato,
  con le stesse regole del webhook (date mancanti dalla prima/ultima giornata, `endDate` nullo
  conserva la fine salvata). Le iscrizioni contigue gia' presenti restano invariate
- registra l'esito in `enrollment_sync_log` con `triggered_by = 'manual'`

L'endpoint di test connessione usa lo stesso backend, ma interroga solo una pagina minima per verificare raggiungibilita' e autenticazione.

## Verifica di un singolo corso

Nel dettaglio iscritto, ogni box di "Iscrizioni ai corsi" ha il pulsante **Verifica remoto**
(Amministratori e Operatori). Usa la stessa configurazione della sync pull e chiama:

```text
GET {apiUrl}/api/v1/enrollments/{id}    Authorization: Bearer <enrollment_api_key>
```

La risposta attesa e' `{ "data": { ... } }` con gli stessi campi di un elemento della lista;
`404` indica un'iscrizione inesistente o nel cestino. L'`{id}` si ricava da `external_id`: per le
righe dei partecipanti (`<id>_<index>`) si prova prima `<id>`, poi l'`external_id` intero.
L'iscrizione remota e' accettata solo se genera esattamente la stessa riga locale.

Sono confrontati: corso, edizione, tipo iscrizione, durata, stato, data inizio, data fine,
calendario (`scheduleMode`) e giornate del corso, con le stesse regole dell'ingestione (un
`endDate` remoto nullo o uno `scheduleMode` assente non sono differenze). La verifica non modifica
nulla. Se ci sono differenze, **Allinea dal remoto** (con conferma) rilegge il remoto e aggiorna
solo quella riga con le regole del webhook, incluse le date corso dell'iscritto collegato; le
righe degli altri partecipanti non vengono toccate. L'operazione e' registrata in `audit_log`
(`UPDATE`, `entity_type = 'enrollment'`, valori prima/dopo dei soli campi diversi).

## Webhook push

Endpoint:

```text
POST /api/v1/webhooks/enrollments
```

Header richiesti:

| Header             | Valore                       |
| ------------------ | ---------------------------- |
| `Content-Type`     | `application/json`           |
| `X-Webhook-Secret` | secret generato dalla webapp |

Il secret viene confrontato con `timingSafeEqual`.

Se il secret non e' stato ancora generato, il server restituisce `401`.

Le richieste con secret valido vengono registrate in `enrollment_webhook_log` prima
dell'elaborazione, con data di ricezione, payload, identificativo esterno ed esito finale
(`processed`, `ignored`, `invalid_json`, `invalid_payload` o `failed`). Se il processo si
interrompe prima dell'esito, la voce resta `received`. Le richieste senza secret valido non
vengono registrate. L'header `X-Webhook-Secret` non viene salvato; i campi del JSON che
contengono credenziali sono oscurati, mentre per JSON non valido si conserva solo un segnaposto.
Se la scrittura del registro fallisce, il webhook continua comunque a essere elaborato.

Gli Amministratori consultano i payload in **Amministrazione → Manutenzione → Webhook**,
con 25 voci per pagina. Possono eliminare una voce o svuotare il registro dopo conferma;
queste operazioni non eliminano iscrizioni e sono annotate in `audit_log`. Il registro contiene
dati personali ed e' incluso nei backup del database.

## Payload accettato

Il payload atteso e' allineato allo schema Zod definito direttamente nell'endpoint webhook.

Campi principali:

```json
{
  "id": "enr_123",
  "orderId": "ord_456",
  "orderName": "#1042",
  "lineItemId": "line_789",
  "shopifyLineItemId": "line_789",
  "internalLineItemId": "line_789",
  "productId": "prod_001",
  "variantId": "var_001",
  "productTitle": "Corso Primo Soccorso",
  "variantTitle": "Edizione Giugno 2026",
  "quantity": 2,
  "customerEmail": "buyer@example.com",
  "customerDisplayName": "Mario Rossi",
  "participants": [
    {
      "index": 1,
      "firstName": "Mario",
      "lastName": "Rossi",
      "email": "mario@example.com",
      "phone": null
    }
  ],
  "phone": "+39 333 1234567",
  "fiscalCode": "RSSMRA80A01H501Z",
  "vatNumber": "12345678901",
  "courseClass": "individual",
  "enrollmentType": {
    "id": 1,
    "name": "Corso Romano 5 giorni",
    "courseClass": "individual",
    "courseType": "Romano",
    "duration": 5
  },
  "preferredDate": "2026-06-15",
  "endDate": "2026-06-20",
  "scheduleMode": "CONTIGUOUS",
  "scheduleDays": [],
  "notes": "Preferenza mattino",
  "submittedAt": "2026-04-01T10:00:00Z",
  "status": "COMPLETED",
  "createdAt": "2026-04-01T09:58:00Z",
  "updatedAt": "2026-04-01T10:00:00Z"
}
```

Vincoli rilevanti:

- `status` ammesso: `PENDING`, `SUBMITTED` oppure `COMPLETED`
- `PENDING` viene accettato dal parser e ignorato dalla logica applicativa
- `participants[]` puo' essere vuoto, ma se presente ogni elemento deve rispettare lo schema dell'endpoint
- `preferredDate` arriva dal remoto e viene salvata localmente come `start_date`
- `endDate` arriva dal remoto e viene salvata localmente come `end_date`
- Per un'iscrizione già esistente, un `endDate` valorizzato aggiorna `end_date`; se è `null`,
  vuoto o assente, la data fine corso già salvata viene conservata. Per una nuova iscrizione senza
  `endDate`, la data resta non impostata.
- `scheduleMode` (opzionale) indica il calendario del corso: `CONTIGUOUS` (giorni lavorativi
  consecutivi da `preferredDate` a `endDate`), `NON_CONTIGUOUS` o `NON_CONTIGUOUS_CUSTOM`
  (giornate scelte singolarmente)
- `scheduleDays[]` (opzionale) elenca le giornate del corso ordinate per data, nel formato
  `[{ "date": "YYYY-MM-DD" }]`. Per i corsi `NON_CONTIGUOUS*` contiene tutte le giornate effettive:
  la prima coincide con `preferredDate`, l'ultima con `endDate`, e i giorni intermedi non sono
  necessariamente consecutivi. Per i corsi `CONTIGUOUS` puo' essere vuoto
- `scheduleMode` viene salvato in `enrollments.schedule_mode`; le giornate dei corsi
  `NON_CONTIGUOUS*` in `enrollment_schedule_days` (sostituite a ogni aggiornamento, rimosse se il
  corso torna `CONTIGUOUS`). Un corso `NON_CONTIGUOUS*` senza `scheduleDays` o con date non nel
  formato `YYYY-MM-DD` restituisce `400`; per i corsi `CONTIGUOUS` o senza `scheduleMode`,
  `scheduleDays` viene ignorato senza validarlo. Un `scheduleMode` diverso dai tre valori
  (maiuscoli) restituisce `400`. Se `scheduleMode` e' `null`, vuoto o assente, il calendario
  gia' salvato resta invariato (nuova iscrizione: `CONTIGUOUS`). Se `preferredDate` o `endDate`
  mancano, per i corsi non contigui si usano la prima e l'ultima giornata
- La validita' del badge (`course_date_out_of_range`) e la pagina `/today` usano l'intervallo
  `start_date`..`end_date` per i corsi `CONTIGUOUS` e le singole giornate per quelli non contigui
- `variantId` identifica stabilmente la variante Shopify e viene usato per raggruppare la visualizzazione corsi quando presente

## Regole applicative

- l'iscrizione viene identificata da `external_id`
- una chiamata webhook crea comunque un record in `enrollment_sync_log` con `triggered_by = 'webhook'`
- se l'iscrizione esiste gia', viene aggiornata
- quando `participants[]` e' valorizzato, ogni partecipante viene associato a un subscriber esistente
  con stesso nome e cognome e stesso codice fiscale o email; altrimenti ne viene creato uno nuovo.
  Una persona iscritta a piu' corsi resta quindi un solo subscriber con piu' iscrizioni
- i campi root `phone`, `fiscalCode` e `vatNumber` sono dati comuni dell'iscrizione
- i campi `participants[].phone` e `participants[].fiscalCode`, se presenti nello storico, sono usati solo come fallback

## Gestione secret

Endpoint riservati al ruolo `admin` (403 per gli Operatori):

```text
GET  /api/v1/webhooks/enrollments/secret
POST /api/v1/webhooks/enrollments/secret
```

Uso tipico:

1. generare il secret dalla UI o via `POST`
2. configurare il secret sul sistema remoto
3. inviare webhook firmati tramite header `X-Webhook-Secret`
4. ruotare il secret quando necessario

La rotazione invalida immediatamente il valore precedente.

## Risposte attese

- `200`: payload accettato ed elaborato
- `400`: JSON o payload non valido
- `401`: secret assente, errato o webhook non configurato
- `500`: errore interno

In caso di `5xx`, il mittente remoto dovrebbe implementare retry con backoff. In caso di `4xx`, e' piu' corretto fermarsi e correggere configurazione o payload.
