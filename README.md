# Glejt

**Glejt pilnuje, żeby asystent AI nie zrobił w Twojej firmie niczego ważnego bez pozwolenia — i zostawia po każdym działaniu dowód, co się stało.**

> Projekt jest w budowie. Opis poniżej mówi, jak Glejt ma działać. W testach działa już sprawdzanie reguł, zgoda drugiej osoby, zapis w bazie danych, dokańczanie operacji po awarii, wykrywanie podmiany dowodów oraz osobny program, do którego podłącza się asystenta i który jako jedyny ma dostęp do systemów firmy. Brakuje jeszcze gotowego przykładu i instrukcji krok po kroku. Nie da się go jeszcze zainstalować.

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

## Skąd nazwa

Glejt to dawny dokument wystawiany przez władzę, który pozwalał bezpiecznie przejść przez strzeżoną granicę. Bez glejtu nie było przejścia, a sam dokument był dowodem pozwolenia.

## Dla programistów

Szczegóły techniczne i zakres pierwszej wersji opisuje [plan MVP](docs/MVP-PLAN.md).

Wymagania: Node.js 22 lub nowszy oraz pnpm 10.

```bash
pnpm install
```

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
