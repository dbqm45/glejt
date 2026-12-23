# Walidacja: jak sprawdzić, czy Glejt jest komuś potrzebny

Ten dokument to zestaw gotowych materiałów do etapu E6 z [planu MVP](MVP-PLAN.md). Są w nim dwie krótkie próby zrozumiałości i scenariusz rozmów z zespołami.

Walidacja ma odpowiedzieć na trzy pytania:

1. Czy co najmniej dwa zespoły podpięły Glejt pod własnego asystenta w środowisku testowym?
2. Co zatrzymało pozostałe: brak gotowej integracji, brak wygodnego zatwierdzania, brak języka reguł, czy brak potrzeby?
3. Kto w firmie chciałby za to zapłacić i za co konkretnie?

Odpowiedzi decydują, co budować dalej. Jeśli nikt nie podepnie, najpierw zmieniamy sposób przedstawiania produktu, a dopiero potem dopisujemy funkcje.

**Notatki z rozmów nie trafiają do tego repozytorium.** Repozytorium jest publiczne, a notatki zawierają nazwiska, nazwy firm i ich wewnętrzne sprawy. Trzymaj je u siebie.

## Kolejność

| Krok | Co | Ile trwa | Po co |
|---|---|---|---|
| 1 | Próba z osobą nietechniczną | 20 minut | Sprawdza, czy opis jest zrozumiały. |
| 2 | Próba z programistą | 30 minut | Sprawdza, czy przykład da się uruchomić bez pomocy. |
| 3 | Poprawki po próbach | zależy od wyników | Żeby rozmówcy z kroku 4 nie potykali się o to samo. |
| 4 | Rozmowy z 3–5 zespołami | 30–45 minut każda | Sprawdzają, czy problem istnieje i czy Glejt go rozwiązuje. |
| 5 | Podsumowanie i decyzja | 1–2 godziny | Ustala kolejność dalszych prac. |

Kroki 1 i 2 najlepiej powtórzyć z dwiema–trzema osobami. Jedna osoba może się potknąć przypadkiem; gdy dwie potykają się w tym samym miejscu, to jest wada opisu.

## Próba 1: osoba nietechniczna

**Kogo poprosić.** Kogoś, kto nie programuje i nie słyszał o projekcie. Najlepiej osobę, która w pracy odpowiada za jakiś proces: obsługę klienta, księgowość, zakupy.

**Co jej dać.** Pierwszą część [README](../README.md), od początku do rozdziału „Skąd nazwa". Bez żadnych wyjaśnień od Ciebie.

**Jak przeprowadzić.**

1. Powiedz: „Przeczytaj to, proszę. Nie sprawdzam Ciebie, tylko tekst. Jeśli coś jest niejasne, to wina tekstu".
2. Daj czas na czytanie. Nie komentuj i nie dopowiadaj.
3. Zabierz tekst i zadaj pytania z listy poniżej.
4. Zapisuj odpowiedzi możliwie dosłownie.

**Pytania.**

1. Jak wytłumaczyłabyś znajomemu, do czego to służy?
2. Jaki problem to rozwiązuje? Kto ma ten problem?
3. Wyobraź sobie, że w Twojej pracy asystent AI ma coś wykonywać. Co by to mogło być?
4. Jakie reguły byś mu ustawiła? (Jeśli nie wie, od czego zacząć: „Co wolno mu zrobić samemu, a o co musi zapytać?")
5. Czego to narzędzie *nie* zrobi?
6. Które zdanie albo słowo musiałaś przeczytać dwa razy?
7. Czego zabrakło? O co chciałabyś zapytać?

**Kiedy próba jest zaliczona.**

| Co sprawdzamy | Zaliczone, gdy |
|---|---|
| Do czego służy (pytania 1–2) | Odpowiedź zawiera własnymi słowami dwie myśli: asystent nie może wykonać ważnego działania bez pozwolenia oraz po działaniu zostaje ślad. |
| Własne reguły (pytania 3–4) | Podaje co najmniej jedno działanie ze swojej pracy i co najmniej dwie reguły, w tym jedną o granicy „samodzielnie / za zgodą". |
| Ograniczenia (pytanie 5) | Wymienia przynajmniej jedno: nie poprawia asystenta, nie pilnuje tego, co idzie obok, nie zastąpi uwagi człowieka. |

Jeśli któryś wiersz nie jest zaliczony, zapisz, co dokładnie osoba powiedziała zamiast tego. To wskazuje, które miejsce w README poprawić.

## Próba 2: programista z zewnątrz

**Kogo poprosić.** Programistę, który nie widział repozytorium. Nie musi znać TypeScriptu, ale powinien umieć korzystać z terminala.

**Co mu dać.** Tylko adres repozytorium: `https://github.com/dbqm45/glejt`.

**Jak przeprowadzić.**

1. Powiedz: „Uruchom przykład i sprawdź zapis. Mów na głos, co robisz i co myślisz. Nie pomogę Ci, chyba że utkniesz na dobre".
2. Włącz stoper w chwili, gdy otwiera stronę repozytorium.
3. Patrz i notuj. Nie podpowiadaj. Każda Twoja podpowiedź to brak w dokumentacji: zapisz ją.
4. Zatrzymaj stoper, gdy zobaczy `RESULT: OK` z własnego uruchomienia `glejt-verify`.

**Co notować.**

| Pytanie | Notatka |
|---|---|
| Ile minut od otwarcia strony do `RESULT: OK`? | |
| Gdzie się zatrzymał albo zawahał? | |
| Jakie błędy zobaczył? (dosłowny komunikat) | |
| O co zapytał? | |
| Ile razy musiałeś podpowiedzieć i co? | |
| System operacyjny, wersja Node.js | |

**Pytania po próbie.**

1. Co pokazał przykład? Opowiedz własnymi słowami.
2. Która scena była najmniej jasna?
3. Gdybyś miał dodać własną operację, od którego pliku byś zaczął?
4. Czy po tym, co zobaczyłeś, wiesz, gdzie leżą klucze do systemu płatności i dlaczego asystent ich nie ma?
5. Co by Cię powstrzymało przed wypróbowaniem tego w swoim projekcie?

**Kiedy próba jest zaliczona.** Dotarł do `RESULT: OK` w 10 minut lub krócej, bez żadnej podpowiedzi, i na pytanie 4 odpowiada poprawnie (klucz ma tylko Glejt, który działa jako osobny program).

## Rozmowy z zespołami

### Kogo szukać

Zespołu, który spełnia oba warunki:

- ma działającego asystenta AI albo właśnie go buduje,
- jest operacja, której boi się mu dać: zwrot pieniędzy, przelew, zmiana danych klienta, nadanie dostępu, zmiana w konfiguracji.

W rozmowie powinna uczestniczyć osoba, która zna asystenta od strony technicznej. Najlepiej, jeśli jest też ktoś, kto odpowiada za sam proces (np. kierownik obsługi klienta).

Gdzie szukać: znajomi z branży, firmy, które publicznie chwalą się asystentem AI w obsłudze klienta lub finansach, społeczności programistów budujących agentów, autorzy wpisów o wdrażaniu asystentów.

Zespół, który nie ma asystenta i go nie planuje, nie odpowie na nasze pytania. Uprzejmie podziękuj.

### Zaproszenie

> Cześć,
>
> buduję otwarte narzędzie dla zespołów, które mają asystenta AI i operacje, których boją się mu powierzyć (zwroty, przelewy, zmiany w danych). Chcę sprawdzić, czy trafnie rozumiem problem, zanim pójdę dalej.
>
> Czy znajdziesz 30 minut na rozmowę? Nie będę niczego sprzedawać. Zapytam, jak to wygląda u Was dzisiaj, i pokażę krótkie demo, jeśli będziesz chcieć.
>
> Projekt: https://github.com/dbqm45/glejt

Dopasuj pierwsze zdanie do rozmówcy. Jeśli wiesz, jakiego asystenta mają, napisz o tym wprost.

### Przebieg rozmowy

Najpierw pytaj, potem pokazuj. Jeśli zaczniesz od demo, rozmówca będzie oceniał demo, zamiast opowiadać o swoim problemie.

**Część 1. Jak jest dzisiaj (15 minut).** Pytaj o to, co się wydarzyło, a nie o opinie i plany. „Co zrobiliście ostatnim razem?" mówi więcej niż „Czy chcielibyście?".

1. Co Wasz asystent robi dzisiaj? Czy tylko odpowiada, czy też coś wykonuje?
2. Czy jest coś, co mógłby wykonywać, ale mu na to nie pozwalacie? Co to jest?
3. Dlaczego nie? Co dokładnie mogłoby pójść źle?
4. Czy już coś poszło źle? Co się wtedy stało?
5. Jak sobie z tym radzicie teraz? (Człowiek robi to ręcznie? Własny kod sprawdzający? Limity po stronie systemu?)
6. Ile to kosztuje: czasu ludzi, opóźnień dla klienta, pracy programistów?
7. Kto u Was decyduje, co asystentowi wolno? Kto musiałby się zgodzić, żeby dostał nową operację?
8. Czy ktoś Was pyta o dowody tego, co asystent zrobił? Audyt, dział prawny, klient?
9. Czy próbowaliście gotowych narzędzi do tego? Jakich? Dlaczego zostały albo dlaczego odpadły?

**Część 2. Demo (10 minut).** Tylko jeśli z części 1 wynika, że problem istnieje. Pokaż `pnpm demo` i opowiedz sześć scen. Potem zapytaj:

10. Która z tych scen dotyczy czegoś, co Was naprawdę martwi?
11. Co musiałoby tu być inaczej, żeby pasowało do Was?
12. Czego brakuje, żebyście mogli to wypróbować na własnym asystencie?

**Część 3. Co dalej (5 minut).**

13. Czy chcecie podpiąć to pod swojego asystenta w środowisku testowym? Pomogę.
14. Jeśli nie teraz: co musiałoby się zmienić?
15. Gdyby to działało, kto u Was by za to zapłacił? Za co dokładnie: za wsparcie, za gotową usługę, za audyt?
16. Kogo jeszcze powinienem zapytać?

### Czego unikać

- **Nie tłumacz Glejtu przed częścią 1.** Rozmówca dopasuje odpowiedzi do tego, co usłyszał.
- **Nie pytaj „czy byście tego używali?".** Ludzie z grzeczności mówią „tak". Liczy się to, co robią: czy podpinają, czy umawiają kolejne spotkanie, czy przyprowadzają kolegę.
- **Nie broń produktu.** Gdy rozmówca mówi, że coś jest niepotrzebne, dopytaj dlaczego i zapisz.
- **Nie obiecuj funkcji.** Zapisz, o co proszą. Decyzja zapada po wszystkich rozmowach.

### Arkusz notatek

Jeden na rozmowę. Wypełnij zaraz po niej, póki pamiętasz.

| Pole | Notatka |
|---|---|
| Data, rozmówca, rola, firma | |
| Co asystent robi dzisiaj | |
| Operacja, której boją się mu dać | |
| Czego dokładnie się boją | |
| Czy już coś poszło źle | |
| Jak radzą sobie teraz i ile to kosztuje | |
| Kto decyduje, co asystentowi wolno | |
| Czy ktoś wymaga dowodów | |
| Jakich narzędzi próbowali | |
| Reakcja na demo: co trafiło, co nie | |
| Czego brakuje, żeby wypróbować | |
| **Czy podepną w środowisku testowym** (tak / nie / później) | |
| Co ich zatrzymuje | |
| Kto by zapłacił i za co | |
| Kogo polecili | |
| Najważniejszy cytat, dosłownie | |

## Podsumowanie i decyzja

Po wszystkich rozmowach zbierz odpowiedzi w jednej tabeli:

| Zespół | Problem istnieje? | Podpięli? | Co zatrzymało | Kto by zapłacił |
|---|---|---|---|---|
| | | | | |

Potem przejdź przez trzy pytania z początku dokumentu.

**Jeśli co najmniej dwa zespoły podpięły Glejt.** Problem i rozwiązanie są potwierdzone. Kolejność dalszych prac wynika z tego, o co prosili najczęściej:

| Najczęściej słyszane | Co budować najpierw (sekcja 13 planu) |
|---|---|
| „Nie chcemy pisać reguł w kodzie" | Adapter polityk Cedar. |
| „Kierownik nie będzie wpisywał poleceń w terminalu" | Interfejs zatwierdzeń: strona albo Slack. |
| „Mamy już swoje narzędzia MCP" | Glejt jako pośrednik przed istniejącymi serwerami MCP. |
| „Używamy konkretnego frameworka" | Adapter do tego frameworka. |
| „Klucze muszą być w naszym magazynie kluczy" | Dostawca kluczy KMS. |
| „Potrzebujemy tego jako jednego pliku / kontenera" | Jednoplikowy sidecar. |

**Jeśli problem istnieje, ale nikt nie podpiął.** Coś blokuje wypróbowanie. Przeczytaj kolumnę „Co zatrzymało": jeśli powtarza się jedna przeszkoda, usuń ją i wróć do tych samych zespołów.

**Jeśli zespoły nie widzą problemu.** Zanim cokolwiek dopiszesz, zmień to, do kogo i z czym idziesz. Możliwe kierunki: inna branża (finanse, IT zamiast obsługi klienta), inny odbiorca (dział bezpieczeństwa lub audytu zamiast programistów), inny nacisk (dowody dla audytu zamiast blokowania operacji).

W każdym z trzech przypadków zapisz wniosek i decyzję w sekcji 10 planu MVP, bez nazw firm i nazwisk.
