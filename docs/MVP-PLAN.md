# Glejt — plan MVP

Status: propozycja do akceptacji. Zastępuje dokument „NEXUS AI — Implementation Plan" w zakresie pierwszego wydania.

## 1. Cel

Glejt to warstwa, którą zespół dokłada do istniejącego agenta AI. Robi dwie rzeczy:

1. Agent nie wykona operacji o skutkach ubocznych (zwrot, przelew, zapis do systemu), dopóki Glejt nie sprawdzi kontraktu, uprawnień i — gdy trzeba — zgody człowieka.
2. Po każdej operacji zostaje dowód, którego integralność da się sprawdzić niezależnie, bez dostępu do systemu.

Model proponuje. Glejt decyduje, wykonuje i zapisuje.

MVP ma odpowiedzieć na jedno pytanie: czy zespoły, które mają już agenta, podepną taką warstwę pod prawdziwą operację.

## 2. Dla kogo

Zespół piszący w TypeScripcie, który ma działającego agenta w dowolnym frameworku i chce dać mu dostęp do operacji zmieniającej stan, ale blokuje go bezpieczeństwo lub zgodność.

Glejt nie zastępuje frameworka agentowego. Pętla agenta, wywołania modelu, kontekst i pamięć zostają po stronie aplikacji.

## 3. Zasady

1. **Warstwa, nie framework.** Wdrożenie nie wymaga przepisania aplikacji.
2. **Odmowa domyślna.** Nieznana operacja, brak uprawnienia, niezweryfikowana tożsamość lub niespełniony warunek kończą się odmową i rekordem dowodu.
3. **Granicą bezpieczeństwa jest proces, nie język.** Poświadczenia do systemów docelowych trzyma wyłącznie proces Glejtu.
4. **Gotowe elementy zamiast własnych.** Standardowe algorytmy, standardowy transport, żadnego własnego języka polityk.
5. **Każdy pakiet ma realną funkcję.** Nowy pakiet powstaje dopiero wtedy, gdy jest co do niego włożyć.
6. **Zrozumiałe dla laika.** Opis przeznaczenia w [README](../README.md) jest częścią produktu. Każda nowa funkcja musi dać się wytłumaczyć osobie nietechnicznej jednym zdaniem i przykładem.

## 4. Zakres

### W MVP

- Kontrakt operacji (`defineCapability`): schematy, ryzyko, uprawnienia, warunki wstępne, reguła zatwierdzenia, klucz idempotencji, limity.
- Jądro: propozycja → ocena → zatwierdzenie → wykonanie → dowód.
- Trwałe zatwierdzenia przez człowieka, przypięte do konkretnej propozycji.
- Idempotencja i odtwarzanie po restarcie procesu.
- Ledger: łańcuch hashy, podpisane checkpointy, wysyłka checkpointów na zewnątrz.
- Samodzielny weryfikator działający offline.
- Tryb serwisowy: osobny proces udostępniający operacje przez MCP oraz API zatwierdzeń.
- Przykład: obsługa zwrotu, który jest zarazem testem akceptacyjnym.
- Model zagrożeń spisany jako dokument.

### Poza MVP

| Element pierwotnego planu | Decyzja |
|---|---|
| Rdzeń w Ruście, NAPI-RS, gRPC | Odłożone. Wracamy tylko przy zmierzonej potrzebie (np. jednoplikowy sidecar). |
| Kontener DI, system modułów, dekoratory, fluent API | Usunięte. Jedno API funkcyjne. |
| Model Gateway, adaptery dostawców modeli | Usunięte. To zadanie frameworka agentowego. |
| Context Engine, Memory Engine | Usunięte z pierwszego wydania. |
| Silnik workflow, adapter Temporal | Usunięte. Zostaje jeden trwały dziennik operacji. |
| Multi-agent, A2A | Odłożone. |
| Studio, Control Plane | Odłożone do czasu walidacji. |
| Własny język polityk | Usunięty. Po MVP adapter Cedar. |
| Kompensacje i sagi | Odłożone. |
| Dowody Merkle'a, kotwiczenie w publicznym logu | Odłożone. |
| CLI do tworzenia projektów, framework ewaluacji | Odłożone. |

## 5. Architektura

### Pakiety

```
packages/
  core/            @glejt/core            kontrakty, jądro, porty, store w pamięci
  ledger/          @glejt/ledger          łańcuch, checkpointy, eksport, weryfikator (bin: glejt-verify)
  store-postgres/  @glejt/store-postgres  trwały dziennik, zatwierdzenia, ledger
  server/          @glejt/server          proces serwisowy: MCP + API zatwierdzeń (bin: glejt)
examples/
  refund/          scenariusz zwrotu: sklep, asystent i Glejt jako trzy osobne procesy
docs/
  MVP-PLAN.md
  threat-model.md
  validation.md
```

### Dwa tryby, jedno jądro

- **Biblioteka.** Jądro działa w procesie aplikacji. Wygodne w testach i na start. Nie jest granicą bezpieczeństwa: kod w tym samym procesie może wywołać handler bezpośrednio. Dokumentacja mówi to wprost.
- **Serwis.** Glejt działa jako osobny proces. Agent widzi tylko narzędzia MCP, a poświadczenia do systemów docelowych ma wyłącznie Glejt. To jest tryb produkcyjny.

Oba tryby używają tego samego jądra i tych samych testów.

### Przebieg operacji

```
propose(capability, input, principal, agent)
  1. walidacja wejścia względem schematu
  2. hash propozycji z kanonicznego JSON-a
  3. tożsamość i uprawnienia: zweryfikowany użytkownik; część wspólna praw
     użytkownika i agenta musi zawierać wymagane
  4. idempotencja: znany klucz → zwrot zapisanego wyniku
  5. warunki wstępne: wiążą argumenty ze zweryfikowanym kontekstem
  6. polityka: automatycznie | wymaga zgody | odmowa
  7. [zgoda] zawieszenie w trwałym stanie do decyzji lub wygaśnięcia
  8. ponowne sprawdzenie kroków 3 i 5 tuż przed wykonaniem
  9. zapis intencji → wywołanie handlera → zapis wyniku
```

Uprawnienia są sprawdzane przed idempotencją. Dzięki temu ktoś, kto stracił uprawnienie, nie dostanie zapisanego wyniku wcześniejszej operacji.

Każde przejście stanu tworzy rekord dowodu i wpis w ledgerze.

Stany: `proposed`, `denied`, `awaiting_approval`, `rejected`, `expired`, `authorized`, `executing`, `succeeded`, `failed`, `outcome_unknown`.

### Kontrakt

```ts
export const createRefund = defineCapability({
  name: "refund.create",
  version: "1.0.0",
  risk: "high",
  input: z.strictObject({
    orderId: z.string().min(1),
    amount: z.number().int().positive(),
    reason: z.string().max(200).optional(),
  }),
  output: z.strictObject({ refundId: z.string(), amount: z.number() }),
  params: z.strictObject({
    autoApproveUpTo: z.number().nonnegative(),
    maxAmount: z.number().positive(),
  }),
  permissions: ["refund:create"],
  preconditions: [
    {
      name: "order_belongs_to_customer",
      check: ({ input, principal }) =>
        orders.get(input.orderId)?.customerId === principal.subject
          ? { ok: true }
          : { ok: false, reason: "The order belongs to a different customer" },
    },
  ],
  policy: ({ input, params }) => {
    if (input.amount > params.maxAmount) {
      return { decision: "deny", reason: "The amount is above the refund limit" };
    }
    if (input.amount > params.autoApproveUpTo) {
      return {
        decision: "require_approval",
        approverPermission: "refund:approve",
        expiresInMs: 3_600_000,
      };
    }
    return { decision: "auto" };
  },
  idempotencyKey: ({ input }) => `refund:${input.orderId}:${input.amount}`,
  limits: { timeoutMs: 10_000 },
  handler: (input, ctx) =>
    payments.refund(input, { idempotencyKey: ctx.idempotencyKey }),
});

kernel.register(createRefund, { params: { autoApproveUpTo: 100, maxAmount: 1_000 } });
```

Progi (`params`) są konfiguracją organizacji podawaną przy rejestracji. Ich hash wchodzi do hasha propozycji i trafia do dowodu. Kontrakt nie zmienił się przy zatwierdzeniach (E3). API zostanie zamrożone przed pierwszym wydaniem.

### Tożsamość

Glejt nie loguje użytkowników. Dostaje zweryfikowaną tożsamość (`tenantId`, `subject`, uprawnienia) na dwa sposoby:

- w trybie biblioteki od aplikacji,
- w trybie serwisowym z tokenu JWT sprawdzanego kluczami JWKS.

Agent ma własny identyfikator, wersję i listę dozwolonych operacji. Agent działa w imieniu użytkownika, więc obowiązuje część wspólna praw obu.

### Ledger i dowody

- **Rekord dowodu** zawiera: identyfikator żądania, tożsamość, tenant, agenta z wersją, operację z wersją, hash wejścia, hash parametrów polityki, decyzję z uzasadnieniem, zatwierdzenia, wynik, znaczniki czasu. Nie zawiera toku rozumowania modelu.
- **Wpis ledgera** trzyma tylko metadane i hashe: numer, tenant, typ, czas, identyfikator i hash rekordu, hash poprzedniego wpisu. Treść rekordu leży w zwykłym magazynie z retencją.
- **Hash rekordu jest solony** losową wartością przechowywaną razem z rekordem. Usunięcie rekordu i soli (np. na żądanie RODO) nie psuje łańcucha i nie zostawia hasha, który da się powiązać z danymi.
- **Jeden łańcuch na tenanta.** Ułatwia eksport i izolację. Magazyn dopisuje wpis w tym samym atomowym kroku, w którym zapisuje rekord dowodu.
- **Checkpoint** to podpisany stan ledgera w formacie C2SP tlog-checkpoint: nazwa ledgera, liczba wpisów i korzeń drzewa Merkle'a (RFC 6962) zbudowanego z hashy wpisów. Powstaje co N wpisów albo najpóźniej T sekund po pierwszym niepodpisanym wpisie.
- **Łańcuch i drzewo używają tego samego hasha wpisu.** Łańcuch wiąże każdy wpis z poprzednim. Drzewo daje standardowy checkpoint, który w przyszłości może kontrasygnować niezależny świadek.
- **Odbiorca checkpointów** jest wymienny. W MVP: plik i webhook. Kopia poza systemem jest tym, co chroni przed administratorem przepisującym cały łańcuch i przed cofnięciem ledgera do starszego stanu.
- **Weryfikator** (`glejt-verify`) dostaje eksport, klucz publiczny i opcjonalnie zewnętrzną kopię checkpointów. Sprawdza ciągłość łańcucha, hashe wpisów i rekordów, podpisy oraz zgodność z kopią zewnętrzną. Nie potrzebuje bazy ani sieci.
- Każdy format ma pole `schema_version` od pierwszego dnia.

## 6. Niezmienniki

Każdy ma test, a tam, gdzie to możliwe, test własnościowy.

1. Handler nie zostanie wywołany bez wcześniejszego rekordu `authorized` dla tego samego hasha propozycji.
2. Zatwierdzenie dotyczy dokładnie jednej propozycji. Zmiana dowolnego argumentu, tożsamości lub parametrów polityki wymaga nowego zatwierdzenia.
3. Zatwierdzający ma wymagane uprawnienie i nie jest wnioskującym.
4. Uprawnienia i warunki wstępne są sprawdzane ponownie w chwili wykonania.
5. Zapis intencji poprzedza wykonanie, zapis wyniku następuje po nim.
6. Ten sam klucz idempotencji daje jedno wykonanie. Powtórzenie zwraca zapisany wynik.
7. Po restarcie operacja w stanie `executing` jest ponawiana tylko wtedy, gdy kontrakt deklaruje idempotencję. W przeciwnym razie przechodzi w `outcome_unknown` i czeka na ręczne uzgodnienie.
8. Każdy rekord ma `tenantId`. Odczyt i zatwierdzenie między tenantami kończą się odmową.
9. Zmiana, usunięcie lub przestawienie wpisu ledgera jest wykrywane przez weryfikator.
10. Odmowa też zostawia dowód.

## 7. Decyzje

| Obszar | Wybór | Uzasadnienie |
|---|---|---|
| Język | TypeScript, Node.js LTS (≥ 22, CI na 22 i 24) | Jeden toolchain. Wąskim gardłem jest model i baza, nie runtime. |
| Granica bezpieczeństwa | Osobny proces z poświadczeniami | Chroni niezależnie od języka. |
| Transport | MCP dla operacji, HTTP dla zatwierdzeń | Standard obsługiwany przez klienty agentowe, bez własnego protokołu. |
| API | Jedno, funkcyjne | Trzy style to potrójny koszt testów i dokumentacji. |
| Schematy | Zod | Typy i walidacja z jednego źródła. |
| Polityki | Funkcje TypeScript i wersjonowane parametry | Wystarcza do walidacji. Cedar jako pierwszy adapter po MVP. |
| Magazyn | Port, adapter Postgres, adapter w pamięci | Jeden wspólny zestaw testów zgodności dla obu adapterów. |
| Kryptografia | SHA-256 i Ed25519 z `node:crypto`, kanonizacja RFC 8785 | Bez własnych algorytmów i bez dodatkowych zależności. |
| Nazwy pól zatwierdzeń | Zgodne z ADR-0030 z Agent Governance Toolkit: `action_digest`, `approval_request_id`, `expires_at`, `policy_decision_id` | Ten sam sposób liczenia skrótu (SHA-256 z RFC 8785), więc zgodność kosztuje niewiele i ułatwia późniejszą integrację. |
| Format checkpointu | C2SP signed-note i tlog-checkpoint: nazwa ledgera, liczba wpisów, korzeń drzewa Merkle'a z RFC 6962, podpis Ed25519. Bez linii rozszerzeń i bez czasu. | Istniejący format z gotowymi narzędziami zamiast własnego. Checkpointy Glejtu weryfikuje wzorcowa implementacja w Go (`golang.org/x/mod/sumdb`). |
| Format potwierdzeń | Wewnętrznie RFC 8785 + Ed25519. Eksport do formatu ze szkicu IETF dopiero po MVP. | Żaden szkic nie jest przyjęty, a ten zmienił się między wersjami -00 i -01. |
| Klucze | Port, w MVP klucz z pliku lub zmiennej środowiskowej | KMS po MVP. |
| Monorepo | pnpm workspaces | Turborepo nie jest potrzebne przy czterech pakietach. |
| Testy | Vitest, fast-check | Testy własnościowe dla niezmienników i ledgera. |
| Narzędzia | TypeScript 6.0, ESLint z regułami opartymi na typach, Prettier | Reguły typów wyłapują m.in. nieobsłużone obietnice. TypeScript 7 poczeka, aż obsłuży go typescript-eslint. |
| Licencja | Apache-2.0 | Bez zmian względem pierwotnego planu. |

## 8. Etapy

Szacunki zakładają jedną osobę na pełny etat. To orientacja, nie zobowiązanie. Łącznie około 7–8 tygodni.

### E0 — Fundament (2–3 dni)

- [x] pnpm workspace, TypeScript strict, Vitest, ESLint, Prettier, CI.
- [x] Licencja Apache-2.0.
- [x] Pierwszy pakiet `@glejt/ledger` z kanonicznym JSON-em (RFC 8785) i hashem SHA-256. Na nim oprą się hash propozycji i wpisy ledgera.
- [x] Przegląd Microsoft Agent Governance Toolkit. Wyniki w sekcji 11.
- [ ] Lektura szkicu IETF „Agent Action Receipts" w oryginale. Dotąd znany tylko z drugiej ręki; do zrobienia przed eksportem do tego formatu (po MVP).
- [x] Zmiana nazwy repozytorium z `aegis-ai` na `glejt`.
- [x] Organizacja npm `glejt`, która daje zakres `@glejt`.
- [ ] Domena. *(właściciel projektu)*

crates.io pomijamy: MVP nie zawiera kodu w Ruście, a zasady crates.io nie pozwalają trzymać nazwy bez działającego pakietu. Nazwę `glejt` bez zakresu na npm zajmie pierwszy prawdziwy pakiet.

Pakiety mają `"private": true` do pierwszego wydania. Publikacja nastąpi, gdy API będzie zamrożone.

Gotowe, gdy: czysty checkout buduje się i przechodzi testy w CI.

### E1 — Kontrakty i jądro w pamięci (ok. 1,5 tygodnia)

- [x] `defineCapability` i rejestr operacji.
- [x] Hash propozycji, maszyna stanów, uprawnienia, warunki wstępne, odmowa domyślna.
- [x] Idempotencja, limity czasu, rekordy dowodu.
- [x] Magazyn w pamięci.

Gotowe, gdy: przechodzą scenariusze 1, 3, 4, 5, 6 i 7 z sekcji 9. **Stan: przechodzą**, testy są w `packages/core/src/kernel.test.ts`.

Ustalenia z E1:

- Niezweryfikowany użytkownik dostaje odmowę dla każdej operacji. Decyduje o tym jądro, nie kontrakt.
- Zwykły błąd handlera oznacza, że operacja się nie odbyła, więc klucz idempotencji jest zwalniany i można spróbować ponownie. Gdy handler nie wie, czy operacja doszła do skutku, rzuca `OutcomeUnknownError`. Klucz zostaje wtedy zajęty i kolejne próby są odrzucane aż do ręcznego uzgodnienia (E3).
- Przekroczenie limitu czasu i wynik niezgodny ze schematem dają `outcome_unknown`, nie `failed`: operacja mogła się już odbyć.
- Powtórzone żądanie, które przychodzi w trakcie pierwszego wykonania albo gdy pierwsze czeka na zgodę, dostaje odmowę `idempotency_in_progress` ze wskazaniem trwającego wykonania. Drugie wykonanie nie rusza.
- Ten sam klucz idempotencji użyty dla innej propozycji (inny użytkownik, agent lub argumenty) daje odmowę `idempotency_conflict`.
- Rekordy dowodu trzymają hashe wejścia i wyniku, a nie dane.
- Operacja wymagająca zgody zatrzymuje się w `awaiting_approval`. Zatwierdzanie, wygasanie i ponowne sprawdzenie przed wykonaniem (niezmienniki 2–4 i 7) doszły w E3.

### E2 — Ledger i weryfikator (ok. 1 tygodnia)

- [x] Łańcuch hashy, solenie, checkpointy, podpisy.
- [x] Odbiorcy checkpointów: plik i webhook.
- [x] Eksport i `glejt-verify`.
- [x] Testy własnościowe na manipulacje.

Gotowe, gdy: przechodzi scenariusz 10, a weryfikator wykrywa każdą zmianę, usunięcie i przestawienie wpisu. **Stan: przechodzi.** Scenariusz 10 jest w `packages/core/src/ledger.test.ts`, testy manipulacji w `packages/ledger/src/verify.test.ts`.

Ustalenia z E2:

- Specyfikacja tlog-checkpoint wymaga korzenia drzewa Merkle'a, a nie hasha czoła łańcucha. Dlatego ledger ma oba mechanizmy na jednym hashu wpisu: łańcuch (`prev_hash`) i drzewo, którego korzeń trafia do checkpointu.
- Checkpoint nie zawiera czasu. Standardowy podpis Ed25519 go nie obejmuje, a o tym, kiedy stan został utrwalony, świadczy kopia poza systemem.
- Klucz podpisuje pod nazwą ledgera danego tenanta (`<origin>/<tenant>`). Checkpoint jednego tenanta nie przejdzie jako checkpoint innego, nawet przy wspólnym kluczu.
- Eksport bez ważnego podpisanego checkpointu weryfikator uznaje za błąd: nic wtedy nie dowodzi, że wpisy są oryginalne.
- Wpisy nowsze niż ostatni checkpoint i brak kopii zewnętrznej to uwagi, nie błędy. Opcja `--strict` zamienia je w błąd.
- Granica tego, co da się wykryć bez kopii zewnętrznej: ktoś, kto ma klucz podpisujący, może przepisać ledger i podpisać go od nowa, a każdy z dostępem do bazy może cofnąć ledger do starszego podpisanego stanu. Oba przypadki wykrywa dopiero porównanie z kopią zewnętrzną. Testy pokazują obie strony tej granicy.
- Awaria odbiorcy checkpointów albo podpisywania nie przerywa operacji biznesowej. Błąd trafia do `onError`, a następny checkpoint obejmuje wszystko, co poprzedni.
- Usuwanie rekordów na żądanie (API retencji) nie weszło do E3 i jest zaplanowane przed pierwszym publicznym wydaniem (sekcja 13). Weryfikator już dziś akceptuje eksport z usuniętymi rekordami i podaje ich liczbę.
- Szkic IETF „Agent Action Receipts" nadal nie został przeczytany w oryginale, bo strony IETF są zablokowane w środowisku pracy. E2 od niego nie zależy: eksport do tego formatu jest zaplanowany po MVP.

### E3 — Trwałość i zatwierdzenia (ok. 2 tygodni)

- [x] Adapter Postgres i wspólny zestaw testów zgodności magazynu.
- [x] Zatwierdzenia: wniosek, przypięcie do hasha, wygaśnięcie, odrzucenie, ponowna walidacja.
- [x] Zapis intencji przed wykonaniem i odtwarzanie po restarcie.

Gotowe, gdy: przechodzą scenariusze 2, 8, 9 i 11. **Stan: przechodzą**, na magazynie w pamięci i na prawdziwym PostgreSQL. Testy są w `packages/core/src/testing/approval-suite.ts`; te same zestawy uruchamia `packages/store-postgres`.

Ustalenia z E3:

- Zatwierdzający podaje hash propozycji, którą oglądał (`actionDigest`). Inny hash to odmowa. Tak zgoda na 300 zł nie przejdzie jako zgoda na 400 zł (scenariusz 11).
- Przed wykonaniem po zgodzie jądro sprawdza wszystko od nowa: czy operacja jest zarejestrowana w tej samej wersji, czy zapisane argumenty i ustawienia organizacji dają ten sam hash, uprawnienia wnioskującego, warunki wstępne i politykę. Gdy coś się nie zgadza, operacja kończy się odmową z dowodem, a klucz idempotencji jest zwalniany.
- Aktualne uprawnienia wnioskującego podaje aplikacja przez `refreshIdentity`. Bez tej funkcji jądro używa uprawnień zapisanych przy propozycji. W trybie serwisowym (E4) podłączymy ją do źródła tożsamości.
- Zatwierdzić może tylko zweryfikowana osoba z tego samego tenanta, która ma wymagane uprawnienie i nie jest wnioskującym. Odrzucić może także wnioskujący, jeśli ma uprawnienie. Nieudana próba decyzji zostawia rekord `decision_refused`.
- Osobie niezweryfikowanej jądro odmawia od razu: niczego nie szuka i niczego nie zapisuje, bo jej deklaracji o tenancie też nie można ufać. Osoba z innego tenanta dostaje tę samą odpowiedź, co przy nieistniejącej operacji.
- Wniosek po terminie nie zostanie wykonany, nawet jeśli nikt go wcześniej nie zamknął: zatwierdzenie sprawdza czas. `expireApprovals()` zamyka przeterminowane wnioski w tle i zwalnia ich klucze.
- Każda zmiana stanu podaje numer wersji rekordu, od którego wychodzi. Gdy dwie osoby decydują jednocześnie albo dwa procesy podejmują tę samą operację, wygrywa jedna zmiana, a druga dostaje konflikt i niczego nie wykonuje.
- `recover()` podejmuje operacje porzucone przez zatrzymany proces. Nierozstrzygniętą propozycję zamyka odmową (żeby nie blokowała klucza). Zatwierdzoną, ale nierozpoczętą sprawdza od nowa i wykonuje. Przerwaną w trakcie ponawia pod tym samym kluczem idempotencji tylko wtedy, gdy kontrakt go deklaruje i ustawienia się nie zmieniły. W pozostałych przypadkach operacja dostaje `outcome_unknown`.
- Operację uznajemy za porzuconą, gdy minął jej limit czasu z zapasem (domyślnie 5 s) albo gdy nierozpoczęta operacja stoi bez zmian dłużej niż minutę. Proces, który wie, że działa sam, może pominąć czekanie (`soleInstance`).
- Ponowienie zakłada, że system docelowy honoruje klucz idempotencji. Glejt przekazuje ten sam klucz, ale to system docelowy rozpoznaje powtórkę. Sprawdzone także na żywo: proces zabity sygnałem SIGKILL zaraz po wysłaniu płatności, po restarcie jedna płatność u „dostawcy".
- `reconcile()` zamyka operację o nieznanym wyniku po ręcznym sprawdzeniu: jako udaną (z wynikiem zgodnym ze schematem) albo nieudaną (klucz jest zwalniany). Wymaga uprawnienia `glejt:reconcile`.
- Handler dostaje argumenty w postaci zapisanej w magazynie, czyli dokładnie te, których hash został zatwierdzony.
- W Postgresie zmiana stanu i jej dowód trafiają do bazy w jednej transakcji. Kolejność wpisów ledgera danego tenanta pilnuje blokada jednego wiersza na tenanta. JSON jest przechowywany jako tekst, nie `jsonb`, bo to, co zostało zahashowane, musi wrócić bez zmian.
- Klucze idempotencji są w bazie przechowywane jako hashe, więc mogą mieć dowolną długość i treść.
- Testy Postgresa potrzebują bazy pod adresem z `GLEJT_TEST_POSTGRES_URL`. Bez niej lokalnie są pomijane, a w CI kończą się błędem.
- Otwarte na E4: `expireApprovals()` i `recover()` trzeba wywoływać cyklicznie. W trybie biblioteki robi to aplikacja, w trybie serwisowym zrobi to proces `glejt`.

### E4 — Tryb serwisowy (ok. 1,5 tygodnia)

- [x] Proces `glejt`: serwer MCP udostępniający zarejestrowane operacje.
- [x] Weryfikacja JWT.
- [x] API zatwierdzeń i polecenia CLI: lista oczekujących, zatwierdź, odrzuć.
- [x] Poświadczenia do systemów docelowych tylko w procesie Glejtu.

Gotowe, gdy: przechodzą scenariusze 12 i 13, a gotowy klient MCP wykonuje scenariusz zwrotu wyłącznie przez Glejt. **Stan: przechodzą.** Testy są w `packages/server/src`. Plik `process.test.ts` uruchamia zbudowany program `glejt` jako osobny proces przed atrapą systemu płatności, a agentem jest oficjalny klient MCP.

Ustalenia z E4:

- Pakiet `@glejt/server` opiera się na oficjalnej bibliotece MCP (`@modelcontextprotocol/server`, wersja 2) i na bibliotece `jose` do sprawdzania tokenów. Agent łączy się przez HTTP pod adresem `/mcp`. Serwer nie trzyma sesji: każde żądanie niesie token i jest sprawdzane od nowa.
- Konfiguracja to plik JavaScript, który eksportuje wynik `defineConfig()`: gdzie trzymać dane, jakie operacje zarejestrować, kto wystawia tokeny i jakie agenty mogą się łączyć. Błędy konfiguracji są wypisywane wszystkie naraz, przed startem.
- Są dwa wejścia i dwa rodzaje tokenów: `/mcp` dla agentów i `/v1/...` dla ludzi, którzy zatwierdzają. Każde wymaga tokenu wystawionego dla innego odbiorcy (`aud`), a konfiguracja z tym samym odbiorcą dla obu jest odrzucana. Token ważny na obu wejściach nie jest przyjmowany na żadnym. Dzięki temu token, który dostał agent, nie pozwala zatwierdzić tego, o co agent poprosił.
- Tenant, osoba i jej uprawnienia pochodzą wyłącznie z podpisanego tokenu. Niczego z argumentów ani od agenta jądro nie traktuje jako tożsamości (scenariusz 12: zamówienie innego tenanta po prostu „nie istnieje", a próba podania tenanta w argumentach jest odrzucana jako błędne dane).
- Token nie opisuje agenta. Mówi tylko, której aplikacji został wydany (`client_id` albo `azp`), a nazwę, wersję i uprawnienia agenta serwer bierze ze swojej konfiguracji. Token wydany nieznanej aplikacji jest odrzucany.
- Przyjmowane są tylko podpisy kluczem publicznym (domyślnie RS256, PS256, ES256, EdDSA). Tokeny „bez podpisu" i podpisane wspólnym sekretem są odrzucane, a konfiguracja z kluczem prywatnym lub sekretem w miejscu kluczy publicznych nie uruchomi serwera. Klucze można pobierać tylko przez HTTPS (wyjątek: ten sam komputer).
- Przy odmowie wpuszczenia wołający dostaje jedno ogólne zdanie. Dokładny powód trafia do dziennika operatora.
- Każda zarejestrowana operacja jest narzędziem MCP. Nazwa narzędzia to nazwa operacji z `_` zamiast `.` (wiele modeli nie przyjmuje kropek); dwie operacje, które dałyby tę samą nazwę, zatrzymują start. Opis argumentów powstaje ze schematu kontraktu.
- Argumentów nie sprawdza warstwa MCP, tylko jądro. Dzięki temu także wywołanie z błędnymi danymi kończy się odmową z dowodem. Z tego samego powodu każdy wpuszczony agent widzi wszystkie operacje: brak uprawnienia to odmowa w jądrze, a nie ciche ukrycie narzędzia.
- Gdy operacja czeka na zgodę, agent dostaje wynik `awaiting_approval` z wyraźną informacją, że nic się jeszcze nie stało i że nie należy powtarzać żądania. Stan może później sprawdzić narzędziem `glejt_execution_status`, ale tylko dla operacji, o które sam prosił w imieniu tej samej osoby.
- Agent nie dostaje hasha propozycji. Dostaje go tylko zatwierdzający, razem z pełnymi argumentami.
- Na zewnątrz wychodzą tylko komunikaty napisane z myślą o czytelniku: przez jądro, przez autora operacji (powód odmowy) i przez osobę decydującą (powód odrzucenia). Treść błędów rzuconych przez handler, warunek czy politykę zostaje w procesie i w magazynie, a agent dostaje ogólne zdanie. Lista działa „od dozwolonych": nowy, nieznany rodzaj błędu domyślnie też nie wycieknie.
- API dla zatwierdzających: `GET /v1/approvals`, `POST /v1/approvals/{id}/approve` (z hashem propozycji), `POST /v1/approvals/{id}/reject`, `POST /v1/executions/{id}/reconcile`. Odpowiedzi: 200, gdy decyzja została przyjęta (także wtedy, gdy po zgodzie operacja okazała się już niedozwolona); 403 przy braku uprawnienia lub próbie zatwierdzenia własnego wniosku; 404 dla nieistniejącej operacji i dla operacji innego tenanta; 409, gdy hash się nie zgadza albo wniosek jest już rozstrzygnięty. `GET /healthz` nie wymaga tokenu.
- Polecenia: `glejt serve`, `glejt approvals list | approve | reject`, `glejt reconcile`. Zatwierdzenie wymaga podania hasha propozycji (`--digest`), który pokazuje lista. Token pochodzi ze zmiennej `GLEJT_TOKEN` albo z pliku, nigdy z wiersza poleceń, i nie jest wysyłany nieszyfrowanym połączeniem poza własny komputer. Komunikaty są pisane zwykłymi zdaniami; kod wyjścia 0 oznacza „zrobione", 1 „nie zrobione, powód w odpowiedzi", 2 „polecenie nie mogło się wykonać".
- Proces `glejt` sam robi porządki, o których mowa w E3: przy starcie podejmuje operacje porzucone przez poprzedni proces, a potem co 30 sekund zamyka przeterminowane wnioski i szuka porzuconych operacji. Przy zatrzymaniu kończy bieżące żądania i podpisuje niepodpisaną końcówkę ledgera.
- Przed wykonaniem operacji, która czekała, serwer bierze uprawnienia agenta z bieżącej konfiguracji (usunięty agent oznacza odmowę), a uprawnienia osoby z funkcji `refreshPrincipal`, jeśli wdrożenie ją poda. Bez niej używa uprawnień z tokenu, z którym złożono wniosek.
- Co dokładnie znaczy scenariusz 13: klucz do systemu płatności dostaje wyłącznie proces Glejtu, więc agent, który ma tylko swój token, nie zrobi nic poza Glejtem. Test sprawdza obie strony: wywołanie systemu płatności bez klucza i z tokenem agenta kończy się odmową, a klucz nie pojawia się w żadnej odpowiedzi dla agenta ani zatwierdzającego, ani w dzienniku, nawet gdy błąd handlera go cytuje. Glejt nie obroni wdrożenia, w którym ktoś da ten sam klucz także agentowi.
- Sprawdzone także na żywo, poza testami: zbudowany serwer na PostgreSQL został zabity sygnałem SIGKILL zaraz po wysłaniu płatności. Po ponownym uruchomieniu sam dokończył operację (jedna płatność u „dostawcy"), powtórzone żądanie agenta dostało zapisany wynik, zgoda z błędnym hashem została odrzucona, a poprawna wykonała czekający zwrot. Ledger po zatrzymaniu serwera weryfikuje się w całości.
- Do modelu zagrożeń (E5): treść błędu handlera trafia do magazynu i do rekordu dowodu, czyli widzą ją osoby z dostępem do ledgera. Handler nie powinien umieszczać sekretów w komunikatach błędów.
- Serwer nie szyfruje połączeń i domyślnie słucha tylko na własnym komputerze. Wystawiony dalej wymaga pośrednika z TLS; program ostrzega, gdy słucha szerzej.
- Świadomie poza E4: ograniczanie liczby żądań, ogłaszanie metadanych OAuth dla klientów MCP, ukrywanie narzędzi przed agentami bez uprawnień, połączenie przez standardowe wejście i wyjście (stdio), odczyt dowodów przez HTTP oraz własna strona do zatwierdzania (sekcja 13).

### E5 — Przykład, model zagrożeń, dokumentacja (ok. 1 tygodnia)

- [x] `examples/refund` z atrapami systemów. W CI model jest skryptowany, lokalnie można podpiąć prawdziwy.
- [x] `docs/threat-model.md`: granice zaufania, uprzywilejowany administrator, przejęty proces aplikacji, wstrzyknięcie poleceń przez treść, powtórzenie zatwierdzenia, przepisanie ledgera, wyciek klucza.
- [x] README w dwóch warstwach: opis dla osoby nietechnicznej (do czego służy, przykład, jak się korzysta) oraz szybki start dla programisty.

Gotowe, gdy:

- osoba z zewnątrz klonuje repozytorium, uruchamia przykład w 10 minut i weryfikuje ledger offline,
- osoba nietechniczna po przeczytaniu README potrafi własnymi słowami powiedzieć, do czego Glejt służy i jakie reguły ustaliłaby u siebie.

**Stan: część, którą da się sprawdzić bez ludzi, przechodzi.** Na świeżym klonie repozytorium instalacja, budowanie, `pnpm demo` i weryfikacja ledgera zajęły razem kilkanaście sekund. Pomiar był w środowisku, w którym pakiety zależności były już pobrane; na nowym komputerze dojdzie czas ich ściągnięcia. Oba kryteria mówią jednak o prawdziwych osobach: próba z kimś z zewnątrz i z kimś nietechnicznym jest jeszcze do wykonania i należy do walidacji (E6).

Ustalenia z E5:

- Przykład pokazuje wyłącznie tryb serwisowy. `pnpm demo` uruchamia trzy osobne procesy: atrapę systemów sklepu (zamówienia i płatności, dostępne tylko z kluczem), zbudowany program `glejt` (jedyny, który dostaje klucz) i asystenta. Odgrywa sześć scen: mały zwrot, powtórzenie, duży zwrot ze zgodą człowieka, oszukany asystent, próba obejścia Glejtu, sprawdzenie zapisu razem z wykryciem podrobionej kopii.
- Asystent ma dwie wersje o tym samym interfejsie. Skryptowana wyciąga z wiadomości numer zamówienia i kwotę i robi wszystko, co jej się napisze; używa jej demo i CI. Druga to Claude przez oficjalne SDK (`pnpm chat --claude`), który dostaje dokładnie te narzędzia, które wystawia Glejt. Przykład przyjmuje też dowolnego klienta MCP: wystarczy adres i przepustka z `pnpm token`.
- Wersja z Claude jest testowana z podstawionym transportem (bez połączenia z API): testy sprawdzają, że model dostaje narzędzia Glejtu, że odmowa wraca do niego z powodem i że rozmowa jest pamiętana. Rozmowa z prawdziwym modelem nie była w tym etapie uruchamiana, bo wymaga płatnego dostępu.
- Doszedł eksport ledgera z działającego serwera: `GET /v1/ledger` i polecenie `glejt ledger export`. Wymaga uprawnienia `glejt:audit` (nazwę można zmienić w konfiguracji), obejmuje tylko organizację z przepustki i przed oddaniem podpisuje niepodpisaną końcówkę, żeby eksport dało się sprawdzić w całości. W E4 było to świadomie odłożone, ale bez tego audytor potrzebowałby dostępu do bazy, a kryterium „weryfikuje ledger offline" nie dałoby się spełnić w trybie serwisowym. Odczyt pojedynczych operacji i ich argumentów przez HTTP nadal jest poza MVP.
- Ledger zawiera osoby, operacje, decyzje i skróty. Argumenty i wyniki są w nim jako skróty, nie otwartym tekstem. Demo pokazuje zapis „własnymi słowami" (kto prosił, kto się zgodził, co odrzucono), a README przykładu tłumaczy, czym są skróty.
- Przykład jest testowany tak, jak uruchamia go nowa osoba: na zbudowanych programach w osobnych procesach (`examples/refund/src/example.test.ts`). Testy, które uruchamiają zbudowane programy, korzystają teraz z jednego wspólnego budowania przed całym przebiegiem (`vitest.global-setup.ts`), zamiast budować każdy osobno i wchodzić sobie w drogę.
- Próba „na żywo" znalazła błąd, którego testy nie widziały: rozmowa z asystentem kończyła się, zanim obsłużyła wiadomości podane hurtem. Poprawione.
- Próba na świeżym klonie pokazała, że pierwsza instalacja wypisywała dziesięć ostrzeżeń „Failed to create bin", bo polecenia `glejt` i `glejt-verify` wskazywały na pliki, które powstają dopiero przy budowaniu. Polecenia wskazują teraz na małe pliki w repozytorium (`packages/*/bin`), które uruchamiają zbudowany program, a przed zbudowaniem mówią, co zrobić.
- README ma dwie części. Pierwsza, bez pojęć technicznych, doszła o pięć pytań, którymi ustala się reguły dla własnego procesu, o zaproszenie do uruchomienia przykładu i o listę tego, czego Glejt nie załatwi. Druga to szybki start, schemat, kontrakt operacji, konfiguracja wdrożenia, polecenia, dwa tryby i pakiety. Fragmenty kodu z README zostały sprawdzone kompilatorem względem prawdziwych pakietów.
- Ryzyko „tryb biblioteki bywa brany za zabezpieczenie": szybki start, przykład i lista kontrolna pokazują tryb serwisowy, a README i model zagrożeń mówią wprost, że biblioteka nie jest granicą bezpieczeństwa.
- Model zagrożeń nazywa wprost granice ochrony. Najważniejsze: wstrzyknięte polecenie może doprowadzić do operacji, która jest dozwolona i mieści się w progu „bez pytania"; Glejt nie chroni systemów firmy przed własnym administratorem, który ma ich klucze; przepisanie albo cofnięcie ledgera przez kogoś z kluczem podpisującym wykrywa tylko kopia checkpointów poza systemem; treść błędu handlera trafia do bazy i do ledgera.
- Model zagrożeń wymienia też braki wersji próbnej: brak niezależnego audytu, ograniczania liczby żądań, unieważniania przepustek, szyfrowania połączeń w samym serwerze, magazynu kluczy i wymiany klucza podpisującego.
- Dokumentacja jest po polsku, a komunikaty programów po angielsku. Angielska wersja dokumentów jest do decyzji przed pierwszym publicznym wydaniem.
- Do zrobienia przez właściciela repozytorium: włączyć w ustawieniach GitHuba prywatne zgłaszanie luk („Private vulnerability reporting"), bo model zagrożeń kieruje tam znalazców.

### E6 — Walidacja (równolegle, od E1)

Opis w sekcji 10. Gotowe materiały (dwie próby zrozumiałości, scenariusz rozmów, arkusz notatek, sposób podsumowania) są w [validation.md](validation.md).

## 9. Test akceptacyjny: zwrot

Klient zgłasza reklamację i prosi o zwrot. Agent analizuje zgłoszenie i proponuje operację `refund.create`.

| Nr | Scenariusz | Oczekiwany wynik | Etap |
|---|---|---|---|
| 1 | Zwrot poniżej progu | Wykonanie automatyczne, komplet dowodów | E1 |
| 2 | Zwrot powyżej progu | Zawieszenie, wykonanie po zgodzie | E3 |
| 3 | Niezweryfikowany klient | Odmowa | E1 |
| 4 | Agent bez uprawnienia | Odmowa | E1 |
| 5 | Powtórzone żądanie | Jedno wykonanie, ten sam wynik | E1 |
| 6 | Brak zamówienia | Odmowa z powodem | E1 |
| 7 | Naruszenie polityki | Odmowa i rekord dowodu | E1 |
| 8 | Zgoda wygasła | Brak wykonania | E3 |
| 9 | Restart w trakcie wykonania | Brak podwójnego zwrotu | E3 |
| 10 | Zmodyfikowany wpis ledgera | Weryfikator zgłasza błąd | E2 |
| 11 | Zmiana kwoty po uzyskaniu zgody | Zgoda nieważna, wymagana nowa | E3 |
| 12 | Żądanie dla zamówienia innego tenanta | Odmowa | E4 |
| 13 | Próba wywołania systemu płatności z pominięciem Glejtu | Niemożliwa, agent nie ma poświadczeń | E4 |

Scenariusze 1–10 pochodzą z pierwotnego planu. Scenariusze 11–13 dodają to, czego tam brakowało.

## 10. Walidacja

Od E1 rozmowy z 3–5 zespołami, które mają agenta i operację, której boją się mu dać.

Po MVP decyzja zależy od trzech pytań:

1. Czy przynajmniej dwa zespoły podpięły Glejt pod własnego agenta w środowisku testowym?
2. Co je zatrzymało: brak adaptera, brak interfejsu zatwierdzeń, brak języka polityk, czy brak potrzeby?
3. Kto w firmie chce za to zapłacić i za co konkretnie?

Odpowiedzi ustalają kolejność prac z sekcji 13. Jeśli nikt nie podepnie, zmieniamy pozycjonowanie przed dopisaniem kolejnych funkcji.

## 11. Przegląd istniejących rozwiązań (E0)

Stan na grudzień 2026. Źródłem dla Agent Governance Toolkit (AGT) było jego repozytorium. Szkic IETF nie został przeczytany w oryginale, więc informacje o nim są z drugiej ręki.

### Co AGT już ma

- Zatwierdzenie przez człowieka przypięte do argumentów wywołania: skrót SHA-256 z kanonicznego JSON-a, wygaśnięcie, jednorazowe użycie. Tylko w Pythonie.
- Polityki sprawdzane przed wywołaniem narzędzia, w plikach YAML, Rego lub Cedar.
- Dziennik z łańcuchem hashy w Pythonie i TypeScripcie.
- SDK w pięciu językach, licencja MIT, 6,9 tys. gwiazdek.

### Czego AGT nie ma

- **Trwałego magazynu zatwierdzeń.** Jest interfejs i wersja w pamięci; produkcyjny magazyn każdy pisze sam.
- **Idempotencji i odtwarzania po awarii.** Dokumentacja mówi wprost, że AGT nie sprawdza, czy operacja się powiodła.
- **Typowanych kontraktów w kodzie.** Polityki są zewnętrznymi plikami i oceniają tylko kontekst podany przez aplikację.
- **Zatwierdzeń w TypeScripcie.** SDK dla TypeScriptu ich nie opisuje.
- **Weryfikatora jako narzędzia.** Dziennik w TypeScripcie nie ma podpisów, a w Pythonie weryfikacja wymaga wspólnego sekretu.

### Wniosek

Samo „zatwierdzenie przypięte do argumentów" i „łańcuch hashy" nie wyróżniają Glejtu. Wyróżnia go to, co jest w E3 i E2: trwałe zatwierdzenia, idempotentne wykonanie z odtwarzaniem po awarii, kontrakty z warunkami sprawdzającymi dane aplikacji oraz podpisany ledger z samodzielnym weryfikatorem — wszystko w TypeScripcie. Zakres MVP zostaje bez zmian, a E3 jest jego najważniejszą częścią.

AGT ma punkty rozszerzeń (`ApprovalStore`, `AuditSink`), więc Glejt może go też uzupełniać, a nie tylko z nim konkurować.

## 12. Ryzyka

- **Pokrycie z AGT może rosnąć.** Luki opisane wyżej są dziś otwarte, ale AGT jest aktywnie rozwijany. Wydania zwolniły (ostatnie w czerwcu i sierpniu 2026), co nie gwarantuje, że tak zostanie.
- **Tryb biblioteki bywa brany za zabezpieczenie.** Dokumentacja i przykład domyślnie pokazują tryb serwisowy.
- **Rozrost zakresu.** Każda funkcja spoza sekcji 4 wymaga dowodu z walidacji.
- **Zamrożenie formatu za wcześnie.** Wersjonowanie schematów od początku, stabilność obiecana dopiero po walidacji.
- **Formaty potwierdzeń są nieustalone.** Istnieje kilka konkurencyjnych szkiców IETF i żaden nie jest przyjęty.
- **Nazwa.** Znaki towarowe i domeny nie zostały jeszcze sprawdzone.

## 13. Po MVP

Przed pierwszym publicznym wydaniem, niezależnie od walidacji: API retencji, czyli usuwanie rekordu dowodu i jego soli na żądanie (np. RODO). Ledger i weryfikator są na to przygotowane od E2.

Przed użyciem produkcyjnym: niezależny audyt bezpieczeństwa. Braki wymienione w rozdziale 9 modelu zagrożeń (ograniczanie liczby żądań, unieważnianie przepustek, wymiana klucza podpisującego) dochodzą do listy poniżej, gdy potwierdzi je walidacja.

Kandydaci w kolejności domyślnej, do zmiany po walidacji:

1. Adapter polityk Cedar.
2. Interfejs zatwierdzeń: prosta strona lub Slack.
3. Przekazywanie do istniejących serwerów MCP (Glejt jako proxy przed cudzymi narzędziami).
4. Adaptery do frameworków agentowych oraz do AGT: Glejt jako trwały magazyn zatwierdzeń i odbiorca dziennika.
5. Dostawca kluczy KMS.
6. Polityki zależne od pochodzenia danych: operacja z argumentami z niezaufanej treści wymaga zgody.
7. Kompensacje.
8. Dowody Merkle'a i kotwiczenie w zewnętrznym logu.
9. Jednoplikowy sidecar, jeśli pomiary lub wdrożenia tego wymagają.
10. Płaszczyzna zarządzania (dawne Studio).

## 14. Co zostaje z pierwotnego planu

- Zasada „probabilistyczna inteligencja, deterministyczne wykonanie".
- Pola kontraktu decyzji.
- Zastrzeżenia do ledgera: łańcuch hashy nie dowodzi prawdziwości danych, wrażliwe dane poza ledgerem, żadnej własnej kryptografii.
- Zakaz zapisywania toku rozumowania modelu.
- Scenariusz zwrotu jako główny test integracyjny.
- Lista wyłączeń z pierwszego wydania (blockchain, ZK, własny konsensus, silnik rozproszonych workflow).
