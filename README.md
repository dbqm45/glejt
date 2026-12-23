# Glejt

**Glejt pilnuje, żeby asystent AI nie zrobił w Twojej firmie niczego ważnego bez pozwolenia — i zostawia po każdym działaniu dowód, co się stało.**

> **Stan projektu:** wersja próbna. Wszystko, co opisano poniżej, działa i da się uruchomić z tego repozytorium na gotowym przykładzie. Glejt nie jest jeszcze opublikowany jako pakiet do instalacji i nie przeszedł niezależnego audytu bezpieczeństwa, więc nie powierzaj mu jeszcze prawdziwych pieniędzy.

Ta strona ma dwie części. [Pierwsza](#jaki-problem-rozwiązuje) jest dla każdego i nie wymaga wiedzy technicznej. [Druga](#dla-programistów) jest dla programistów.

## Jaki problem rozwiązuje

Asystenci AI potrafią już nie tylko odpowiadać na pytania, ale też działać: zwrócić klientowi pieniądze, zlecić przelew, zmienić dane w systemie.

Kłopot w tym, że AI czasem się myli i daje się oszukać sprytnie napisaną wiadomością. Dlatego firmy boją się dać mu dostęp do prawdziwych operacji.

Glejt stoi między asystentem a systemami firmy. Asystent może tylko *poprosić* o wykonanie działania. O tym, czy działanie się odbędzie, decydują reguły ustalone przez ludzi.

## Co robi

1. **Sprawdza, czy wolno.** Każdą prośbę asystenta porównuje z regułami firmy. Jeśli coś się nie zgadza, odmawia.
2. **Pyta człowieka, gdy stawka jest wysoka.** Działanie czeka, aż uprawniona osoba je zatwierdzi lub odrzuci.
3. **Zapisuje, co się stało.** Kto poprosił, na jakiej podstawie się zgodzono, kto zatwierdził i co wykonano. Zapisu nie da się po cichu zmienić — każda przeróbka wychodzi na jaw przy sprawdzeniu.

## Przykład

Sklep internetowy ma asystenta AI, który obsługuje reklamacje. Firma ustala reguły:

- zwrot do 200 zł asystent robi sam,
- zwrot powyżej 200 zł wymaga zgody konsultanta,
- zwrot jest możliwy tylko za zamówienie klienta, który pisze,
- za to samo zamówienie nie da się zwrócić pieniędzy dwa razy.

Co się dzieje w praktyce:

| Sytuacja | Co robi Glejt |
|---|---|
| Klient prosi o zwrot 80 zł za swoje zamówienie | Pozwala. Zwrot idzie od razu. |
| Klient prosi o zwrot 1500 zł | Wstrzymuje i prosi konsultanta o decyzję. |
| Ktoś próbuje wyłudzić zwrot za cudze zamówienie | Odmawia. |
| Ta sama prośba przychodzi drugi raz | Nie wypłaca ponownie. |

Po miesiącu kierownik lub audytor może sprawdzić każdy zwrot: kto o niego prosił, która reguła na niego pozwoliła i kto go zatwierdził.

## Jak się z tego korzysta

1. **Wybierz działania**, które asystent ma móc wykonywać. Na przykład: zwrot pieniędzy, wysłanie przelewu, nadanie dostępu.
2. **Ustal reguły dla każdego z nich.** Kto może o nie poprosić, do jakiej kwoty, kiedy potrzebna jest zgoda człowieka i czyja.
3. **Podłącz asystenta do Glejtu** zamiast bezpośrednio do systemów firmy. Od tej chwili asystent nie ma innej drogi do wykonania działania.
4. **Zatwierdzaj i sprawdzaj.** Uprawnione osoby dostają prośby o zgodę, a historia wszystkich działań jest dostępna do wglądu.

Kroki 1, 2 i 4 należą do osób, które znają proces w firmie. Krok 3 wykonuje programista.

## Jakie reguły ustalić u siebie

Reguły to zwykłe decyzje biznesowe. Żeby je ustalić, nie trzeba umieć programować. Wystarczy dla każdego działania odpowiedzieć na pięć pytań:

| Pytanie | Odpowiedź w przykładzie ze sklepem |
|---|---|
| 1. **Kto** może o to poprosić? | Zalogowany klient, przez asystenta obsługi. |
| 2. **Co musi być prawdą**, żeby w ogóle było to możliwe? | Zamówienie należy do tego klienta. Kwota nie przekracza tego, co zapłacił. |
| 3. **Do jakiej granicy** asystent może działać sam? | Do 200 zł. |
| 4. **Kto decyduje** powyżej tej granicy i ile ma na to czasu? | Kierownik zespołu obsługi, 15 minut. |
| 5. **Czego nie wolno nigdy**, nawet za zgodą? | Zwrotu powyżej 5000 zł. Drugiej wypłaty za tę samą prośbę. |

Przy pytaniu 3 pomaga prosta zasada: granica „bez pytania" to kwota, którą firma jest gotowa stracić, jeśli asystent da się oszukać.

Ten sam zestaw pytań działa dla innych spraw. Dla płatności za faktury odpowiedzi mogłyby brzmieć: prosić może pracownik księgowości; faktura musi być zatwierdzona, a odbiorca znany; do 1000 zł bez pytania; powyżej decyduje główna księgowa; nigdy na rachunek spoza listy kontrahentów.

Odpowiedzi programista zapisuje w kodzie. Liczby (kwoty, czas na decyzję) są wydzielone tak, żeby dało się je zmieniać osobno.

## Zobacz to na własne oczy

W repozytorium jest gotowy przykład: sklep, asystent i Glejt między nimi. Uruchamia się go trzema poleceniami i nie wymaga konta u żadnego dostawcy AI. Pokazuje cztery sytuacje z tabeli powyżej, próbę oszukania asystenta, próbę ominięcia Glejtu i sprawdzenie zapisu. Jeśli nie pracujesz z terminalem, poproś o uruchomienie kogoś technicznego: to kilka minut.

Opis krok po kroku: [przykład ze sklepem](examples/refund/README.md).

## Kto co robi

| Osoba | Rola |
|---|---|
| Właściciel procesu (np. kierownik obsługi klienta) | Ustala reguły. |
| Programista | Podłącza asystenta i zapisuje reguły w kodzie. |
| Pracownik z uprawnieniami | Zatwierdza lub odrzuca prośby o wysokiej stawce. |
| Audytor lub dział bezpieczeństwa | Sprawdza historię i jej wiarygodność. |

## Do czego się przyda

- Obsługa klienta: zwroty, reklamacje, zmiany w zamówieniach.
- Finanse: płatności za faktury, przelewy.
- IT: restart usług, zmiany w konfiguracji, nadawanie dostępów.
- Zakupy: zamówienia u dostawców w ramach limitów.
- Ubezpieczenia: wypłaty odszkodowań.

## Do czego się nie przyda

- Chatbot, który tylko odpowiada na pytania.
- Wyszukiwanie w dokumentach.
- Pisanie tekstów.

W tych zastosowaniach asystent niczego nie wykonuje, więc nie ma czego pilnować.

Glejt nie jest też samym asystentem AI. Asystenta buduje się innymi narzędziami, a Glejt dokłada do niego kontrolę.

## Czego Glejt nie załatwi

- **Nie sprawi, że asystent przestanie się mylić.** Ogranicza skutki pomyłki do tego, na co pozwalają reguły.
- **Nie naprawi zbyt luźnych reguł.** Jeśli reguła pozwala na zwrot 10 000 zł bez pytania, oszukany asystent może taki zwrot zlecić.
- **Pilnuje tylko tej drogi, która przez niego prowadzi.** Jeśli asystent ma własne hasło do systemu płatności, może działać obok Glejtu. Dlatego hasła do systemów firmy dostaje wyłącznie Glejt.
- **Nie zastąpi uwagi człowieka.** Osoba, która zatwierdza bez czytania, zatwierdzi także złą prośbę. Glejt zapisze, kto to zrobił.

Pełną, techniczną listę opisuje [model zagrożeń](docs/threat-model.md).

## Skąd nazwa

Glejt to dawny dokument wystawiany przez władzę, który pozwalał bezpiecznie przejść przez strzeżoną granicę. Bez glejtu nie było przejścia, a sam dokument był dowodem pozwolenia.

## Dla programistów

### Szybki start

Wymagania: [Node.js](https://nodejs.org) 22.13 lub nowszy oraz pnpm 10 (`corepack enable` go włączy).

```bash
git clone https://github.com/dbqm45/glejt.git
cd glejt
pnpm install
pnpm build
pnpm demo
```

`pnpm demo` uruchamia trzy osobne procesy (atrapę systemów sklepu, Glejt i asystenta), odgrywa sześć scen i na końcu sprawdza zapis programem `glejt-verify`. Asystent jest skryptowany, więc nie potrzebujesz klucza do żadnego modelu. Jak rozmawiać z nim samodzielnie, podłączyć Claude albo własnego klienta MCP, opisuje [README przykładu](examples/refund/README.md).

### Jak to jest zbudowane

```
asystent (dowolny klient MCP)                    człowiek, który zatwierdza
        |  przepustka (JWT) + prośba                   |  przepustka (JWT) + decyzja
        v  POST /mcp                                   v  /v1/approvals, polecenie `glejt`
  +-----------------------------------------------------------------+
  |  glejt serve: osobny proces, jedyny posiadacz kluczy            |
  |  walidacja -> tożsamość i uprawnienia -> warunki -> polityka    |
  |  -> [zgoda człowieka] -> ponowne sprawdzenie -> wykonanie       |
  +-----------------------------------------------------------------+
        |  klucz                          |  każdy krok
        v                                 v
  system docelowy                  zapis (ledger) -> podpisane checkpointy -> kopia poza systemem
```

Model proponuje, Glejt decyduje i wykonuje. Tożsamość pochodzi z podpisanego tokenu, nigdy z argumentów. Asystent i zatwierdzający wchodzą osobnymi wejściami, z tokenami dla różnych odbiorców.

### Operacja i jej reguły

Operację opisuje kontrakt. To skrócona wersja pliku [`examples/refund/src/refund.ts`](examples/refund/src/refund.ts):

```ts
import { defineCapability } from "@glejt/core";
import * as z from "zod";

export const refund = defineCapability({
  name: "refund.create",
  version: "1.0.0",
  risk: "high",
  input: z.strictObject({ orderId: z.string(), amount: z.number().positive() }),
  output: z.strictObject({ refundId: z.string() }),
  // Ustawienia, które organizacja zmienia bez ruszania kodu.
  params: z.strictObject({ autoApproveUpTo: z.number() }),
  // Uprawnienie musi mieć i użytkownik, i asystent.
  permissions: ["refund:create"],
  // Fakty, które muszą być prawdą. `principal` pochodzi z tokenu.
  preconditions: [
    {
      name: "order_is_the_customers_own",
      check: async ({ input, principal }) =>
        (await orders.ownerOf(input.orderId)) === principal.subject
          ? { ok: true }
          : { ok: false, reason: "This customer has no such order" },
    },
  ],
  // Kto decyduje: reguła sama, człowiek albo nikt.
  policy: ({ input, params }) =>
    input.amount <= params.autoApproveUpTo
      ? { decision: "auto" }
      : { decision: "require_approval", approverPermission: "refund:approve", expiresInMs: 900_000 },
  // „Ta sama operacja": powtórzenie zwraca zapisany wynik.
  idempotencyKey: ({ input }) => `refund:${input.orderId}:${String(input.amount)}`,
  // Jedyne miejsce, które dotyka systemu docelowego i jego klucza.
  handler: (input, context) => payments.refund(input, context.idempotencyKey),
});
```

### Wdrożenie

Wdrożenie to jeden plik konfiguracyjny, który uruchamia `glejt serve --config <plik>`. Skrócona wersja [`examples/refund/src/glejt.config.ts`](examples/refund/src/glejt.config.ts), z bazą danych zamiast pamięci:

```ts
import { readFileSync } from "node:fs";
import { createEd25519Signer, WebhookCheckpointSink } from "@glejt/ledger";
import { defineConfig } from "@glejt/server";
import { PostgresStore } from "@glejt/store-postgres";

const store = new PostgresStore({ connectionString: process.env["DATABASE_URL"]! });
await store.migrate();

export default defineConfig({
  store,
  register: (kernel) => kernel.register(refund, { params: { autoApproveUpTo: 200 } }),
  auth: {
    issuer: "https://login.example.com/",
    jwksUri: "https://login.example.com/.well-known/jwks.json",
    agentAudience: "glejt-agents", // tokeny asystentów
    approverAudience: "glejt-approvals", // tokeny zatwierdzających; musi być inny
  },
  // Asystenci, którzy mogą się łączyć, i górna granica ich uprawnień.
  agents: [
    { clientId: "support-app", id: "support-assistant", version: "1.0", permissions: ["refund:create"] },
  ],
  ledger: {
    signer: createEd25519Signer(readFileSync("/run/secrets/ledger-key.pem", "utf8")),
    origin: "example.com/glejt",
    sinks: [new WebhookCheckpointSink("https://audit.example.com/checkpoints")],
  },
});
```

Polecenia:

| Polecenie | Do czego |
|---|---|
| `glejt serve --config <plik>` | Uruchamia serwer. |
| `glejt approvals list` | Pokazuje prośby czekające na Twoją decyzję. |
| `glejt approvals approve <id> --digest <skrót>` | Zatwierdza dokładnie tę prośbę, którą pokazała lista. |
| `glejt approvals reject <id> [--reason <powód>]` | Odrzuca prośbę. |
| `glejt reconcile <id> --succeeded --output <json>` albo `--failed` | Zamyka operację o nieznanym wyniku po ręcznym sprawdzeniu. |
| `glejt ledger export --out <plik>` | Zapisuje ledger do pliku (wymaga uprawnienia `glejt:audit`). |
| `glejt-verify <plik> --key <klucz publiczny> [--checkpoints <kopia>] [--strict]` | Sprawdza ledger bez dostępu do serwera, bazy i sieci. |

### Dwa tryby

| Tryb | Jak działa | Kiedy |
|---|---|---|
| **Serwisowy** (domyślny) | Glejt to osobny proces, który jako jedyny ma klucze do systemów docelowych. | Produkcja. To jest granica bezpieczeństwa. |
| **Biblioteka** | `createKernel()` z `@glejt/core` wywołane wprost w aplikacji. | Testy, prototypy, poznawanie API. |

Tryb biblioteki **nie jest zabezpieczeniem**: kod w tym samym procesie ma dostęp do kluczy i może ominąć reguły. Chroni przed pomyłką modelu, nie przed przejętą aplikacją.

### Pakiety

| Pakiet | Zawartość |
|---|---|
| `@glejt/core` | Kontrakty, jądro decyzyjne, zatwierdzenia, odtwarzanie po awarii, magazyn w pamięci. |
| `@glejt/ledger` | Łańcuch wpisów, podpisane checkpointy, weryfikator `glejt-verify`. |
| `@glejt/store-postgres` | Trwały magazyn na PostgreSQL. |
| `@glejt/server` | Program `glejt`: serwer MCP, sprawdzanie tokenów, API zatwierdzeń. |

Pakiety nie są jeszcze opublikowane w npm. Na razie korzysta się z nich z tego repozytorium.

### Dokumenty

- [Przykład ze sklepem](examples/refund/README.md): uruchomienie, własne próby, podłączenie prawdziwego modelu.
- [Model zagrożeń](docs/threat-model.md): przed czym Glejt chroni, przed czym nie i lista kontrolna wdrożenia.
- [Plan MVP](docs/MVP-PLAN.md): zakres, architektura, decyzje i ustalenia z kolejnych etapów.
- [Walidacja](docs/validation.md): jak sprawdzić z prawdziwymi osobami, czy opis jest zrozumiały i czy Glejt jest komuś potrzebny.

### Praca nad Glejtem

```bash
pnpm check
```

`pnpm check` uruchamia po kolei formatowanie, lint, sprawdzenie typów, budowanie i testy — to samo, co CI.

Część testów potrzebuje bazy PostgreSQL. Bez niej są pomijane (w CI kończą się błędem). Żeby je uruchomić, wystarczy pusta baza i jej adres w zmiennej środowiskowej:

```bash
docker run --rm -d -p 5432:5432 -e POSTGRES_USER=glejt -e POSTGRES_PASSWORD=glejt -e POSTGRES_DB=glejt_test postgres:16
```

```bash
GLEJT_TEST_POSTGRES_URL=postgres://glejt:glejt@127.0.0.1:5432/glejt_test pnpm check
```

Testy tworzą w tej bazie własne, tymczasowe schematy i sprzątają je po sobie.

Licencja: [Apache-2.0](LICENSE).
