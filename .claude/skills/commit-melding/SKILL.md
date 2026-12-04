---
name: commit-melding
description: |
  Skriv commit-meldinger og PR-beskrivelser i melosys-e2e-tests som forklarer hvorfor, med repoets
  prefikser (Jira-nummer, TEK, TOGGLE). Bruk når du skal committe, endre en commit-melding eller
  opprette en PR. Triggers: "commit", "commit-melding", "PR-beskrivelse", "amend".
---

# Commit-meldinger og PR-beskrivelser

Forklar hvorfor endringen gjøres. Hva som er endret, ser leseren i koden.

Beskriv tilstanden etter endringen, ikke planen. Står noe i en rapport eller et forslag, men ikke
i koden, har det ikke skjedd. Ikke vis til en PR som ikke er merget, for den blir fort utdatert.

Skriv norsk bokmål etter `klarsprak`. Reglene for amend og push står i AGENTS.md.

## Tittel

Prefiks, så hva commiten gjør, i imperativ og under 72 tegn: `TEK Kjør typesjekk i CI`.
Prefikset er Jira-nummeret (`8417`) når endringen hører til en sak, ellers `TEK`. Legg til
`TOGGLE` etter nummeret når endringen gjelder en feature toggle.

## Body

Noen få setninger:

- hvilket problem endringen løser
- hvorfor det feilet, med vanlige ord, hvis noe var feil
- det leseren ellers ville lurt på

Eksempel:

```
TEK Fjern Claude-hooken som skulle typesjekke før commit

Hooken har aldri stoppet en commit: den leste input fra feil sted, og exit-koden fra tsc
blokkerer ikke i Claude Code. Typefeilene kom derfor tilbake. Typesjekken i CI dekker nå alle
commits.
```

Ta bare med en detalj hvis leseren ville savnet den. Ikke list filer eller beskriv hvordan du
testet.

## PR-beskrivelse

Kortere enn commitene: hensikten i én eller to setninger, og det reviewer må gjøre etter merge.
Ren tekst, ikke markdown.
