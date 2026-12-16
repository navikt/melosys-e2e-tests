import { APIRequestContext, expect } from '@playwright/test';
import { withDatabase } from '../../helpers/db-helper';
import { withPgDatabase } from '../../helpers/pg-db-helper';

/**
 * Assertions for at en digital «Utsendt arbeidstaker»-søknad sendt fra skjema-web blir mottatt av melosys-api
 * (via Kafka `teammelosys.skjema.innsendt.v1-local`) og ender som sak + behandling i Oracle.
 *
 * Korrelasjon: melosys-api lagrer søknads-id-en (UUID) i SKJEMA_SAK_MAPPING.SKJEMA_ID (Oracle RAW(16))
 * sammen med saksnummeret det opprettet. Vi slår opp via HEXTORAW(<uuid uten bindestrek>).
 */
export class SkjemaMottakAssertions {
  /**
   * Poll Oracle til melosys-api har konsumert Kafka-meldingen og opprettet mappingen for skjema-id-en.
   * @returns saksnummeret melosys-api opprettet, og journalpost-id (om journalføring er ferdig).
   */
  async ventPaaSakForSkjema(
    skjemaId: string,
    timeoutMs = 45000
  ): Promise<{ saksnummer: string; journalpostId: string | null }> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const row = await this.hentMapping(skjemaId);
      if (row?.SAKSNUMMER) {
        console.log(`✅ melosys-api opprettet sak ${row.SAKSNUMMER} for skjema ${skjemaId}`);
        return { saksnummer: row.SAKSNUMMER, journalpostId: row.JOURNALPOST_ID ?? null };
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(
      `Fant ingen SKJEMA_SAK_MAPPING for skjema-id ${skjemaId} innen ${timeoutMs} ms — ` +
        'melosys-api konsumerte ikke Kafka-meldingen (sjekk DigitalSøknadMottattConsumer + M2M-kall mot skjema-api).'
    );
  }

  /** Slå opp én SKJEMA_SAK_MAPPING-rad på skjema-id (Oracle RAW(16) → HEXTORAW). */
  private async hentMapping(
    skjemaId: string
  ): Promise<{ SAKSNUMMER: string; JOURNALPOST_ID: string | null } | null> {
    const hex = skjemaId.replace(/-/g, '').toUpperCase();
    return withDatabase((db) =>
      db.queryOne<{ SAKSNUMMER: string; JOURNALPOST_ID: string | null }>(
        `SELECT SAKSNUMMER, JOURNALPOST_ID FROM SKJEMA_SAK_MAPPING WHERE SKJEMA_ID = HEXTORAW(:hex)`,
        { hex }
      )
    );
  }

  /**
   * Poll til journalføring er ferdig (SKJEMA_SAK_MAPPING.JOURNALPOST_ID satt) og returner journalpost-id-en.
   * Journalføringen er et eget asynkront saga-steg etter at sak/behandling er opprettet.
   */
  async ventPaaJournalpostForSkjema(skjemaId: string, timeoutMs = 45000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
      const row = await this.hentMapping(skjemaId);
      if (row?.JOURNALPOST_ID) return row.JOURNALPOST_ID;
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(
      `JOURNALPOST_ID ble ikke satt for skjema ${skjemaId} innen ${timeoutMs} ms — journalføringen (OpprettOgFerdigstillJournalpostDigitalSøknad) fullførte ikke.`
    );
  }

  /**
   * Verifiser at saksnummeret peker på en fagsak med en utsendt-arbeidstaker-behandling.
   * @param forventet.behType  default FØRSTEGANG.
   */
  async verifiserSakOgBehandling(
    saksnummer: string,
    forventet: { behTema?: string; behType?: string } = {}
  ): Promise<void> {
    const behTema = forventet.behTema ?? 'UTSENDT_ARBEIDSTAKER';
    const behType = forventet.behType ?? 'FØRSTEGANG';
    await withDatabase(async (db) => {
      const fagsak = await db.queryOne<{ SAKSNUMMER: string; STATUS: string }>(
        `SELECT SAKSNUMMER, STATUS FROM FAGSAK WHERE SAKSNUMMER = :s`,
        { s: saksnummer }
      );
      expect(fagsak, `FAGSAK ${saksnummer} skal finnes`).not.toBeNull();

      const beh = await db.queryOne<{ ID: number; BEH_TEMA: string; BEH_TYPE: string; STATUS: string }>(
        `SELECT ID, BEH_TEMA, BEH_TYPE, STATUS FROM BEHANDLING
         WHERE SAKSNUMMER = :s ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY`,
        { s: saksnummer }
      );
      expect(beh, `BEHANDLING for ${saksnummer} skal finnes`).not.toBeNull();
      expect(beh!.BEH_TEMA, 'behandlingstema').toBe(behTema);
      expect(beh!.BEH_TYPE, 'behandlingstype').toBe(behType);

      console.log(
        `✅ Fagsak ${saksnummer} (${fagsak!.STATUS}) / behandling ${beh!.ID} ` +
          `(${beh!.BEH_TEMA}/${beh!.BEH_TYPE}, ${beh!.STATUS})`
      );
    });
  }

  /**
   * Poll til melosys-api har lagret mottatte opplysninger for saken, og verifiser feltene i
   * `juridiskArbeidsgiverNorge` (sidemenyen «Samlet virksomhet i Norge» i melosys-web).
   */
  async verifiserJuridiskArbeidsgiverNorge(
    saksnummer: string,
    forventet: Record<string, number | boolean>,
    timeoutMs = 45000
  ): Promise<void> {
    const juridiskArbeidsgiverNorge =
      (await this.hentMottatteOpplysninger(saksnummer, timeoutMs)).juridiskArbeidsgiverNorge ?? {};
    for (const [felt, verdi] of Object.entries(forventet)) {
      const faktisk = juridiskArbeidsgiverNorge[felt];
      expect(faktisk, `juridiskArbeidsgiverNorge.${felt} skal være oppgitt`).not.toBeNull();
      expect(faktisk, `juridiskArbeidsgiverNorge.${felt} skal finnes`).not.toBeUndefined();
      expect(
        typeof verdi === 'number' ? Number(faktisk) : faktisk,
        `juridiskArbeidsgiverNorge.${felt}`
      ).toBe(verdi);
    }
    console.log(`✅ juridiskArbeidsgiverNorge for ${saksnummer}:`, forventet);
  }

  /**
   * Verifiser at arbeidsstedet på land fra søknaden er mappet til mottatte opplysninger
   * (`arbeidPaaLand.fysiskeArbeidssteder`). Statsansatte som sender før arbeidsgiveren oppgir
   * arbeidsstedet i arbeidstakers del (MELOSYS-7694).
   */
  async verifiserArbeidsstedPaaLand(saksnummer: string, virksomhetNavn: string, timeoutMs = 45000): Promise<void> {
    const data = await this.hentMottatteOpplysninger(saksnummer, timeoutMs);
    const navn = (data.arbeidPaaLand?.fysiskeArbeidssteder ?? []).map((a) => a.virksomhetNavn);
    expect(navn, 'arbeidPaaLand.fysiskeArbeidssteder[].virksomhetNavn').toContain(virksomhetNavn);
    console.log(`✅ Arbeidssted på land for ${saksnummer}: ${virksomhetNavn}`);
  }

  /**
   * Verifiser at alle utsendelseslandene fra søknaden er mappet til mottatte opplysninger:
   * som søknadsland (`soeknadsland.landkoder`) og med ett arbeidssted per land
   * (`arbeidPaaLand.fysiskeArbeidssteder[].adresse.landkode`), i samme rekkefølge.
   * Statlig arbeidsgiver kan velge flere land (MELOSYS-8389).
   */
  async verifiserArbeidsland(saksnummer: string, landkoder: string[], timeoutMs = 45000): Promise<void> {
    const data = await this.hentMottatteOpplysninger(saksnummer, timeoutMs);
    expect(data.soeknadsland?.landkoder, 'soeknadsland.landkoder').toEqual(landkoder);
    const arbeidsstedLand = (data.arbeidPaaLand?.fysiskeArbeidssteder ?? []).map((a) => a.adresse?.landkode);
    expect(arbeidsstedLand, 'arbeidPaaLand.fysiskeArbeidssteder[].adresse.landkode').toEqual(landkoder);
    console.log(`✅ Arbeidsland for ${saksnummer}: ${landkoder.join(', ')}`);
  }

  /** Poll til melosys-api har lagret mottatte opplysninger for saken, og returner JSON-dataene. */
  private async hentMottatteOpplysninger(
    saksnummer: string,
    timeoutMs: number
  ): Promise<{
    juridiskArbeidsgiverNorge?: Record<string, unknown>;
    soeknadsland?: { landkoder?: string[] };
    arbeidPaaLand?: { fysiskeArbeidssteder?: { virksomhetNavn?: string; adresse?: { landkode?: string } }[] };
  }> {
    const deadline = Date.now() + timeoutMs;
    let data: string | null = null;
    while (Date.now() < deadline && data === null) {
      data = await withDatabase((db) =>
        db
          .queryOne<{ DATA: string }>(
            `SELECT m.DATA FROM MOTTATTEOPPLYSNINGER m
             JOIN BEHANDLING b ON b.ID = m.BEHANDLING_ID
             WHERE b.SAKSNUMMER = :s ORDER BY m.ID DESC FETCH FIRST 1 ROWS ONLY`,
            { s: saksnummer }
          )
          .then((r) => r?.DATA ?? null)
      );
      if (data === null) await new Promise((r) => setTimeout(r, 2000));
    }
    expect(data, `MOTTATTEOPPLYSNINGER for ${saksnummer} skal finnes`).not.toBeNull();
    return JSON.parse(data!);
  }

  /** Antall fagsaker totalt (databasen ryddes per test, så dette er saker opprettet i testen). */
  async tellFagsaker(): Promise<number> {
    return withDatabase(async (db) => {
      const row = await db.queryOne<{ ANTALL: number }>(`SELECT COUNT(*) AS ANTALL FROM FAGSAK`);
      return Number(row?.ANTALL ?? 0);
    });
  }

  /** Antall behandlinger på en fagsak. */
  async tellBehandlinger(saksnummer: string): Promise<number> {
    return withDatabase(async (db) => {
      const row = await db.queryOne<{ ANTALL: number }>(
        `SELECT COUNT(*) AS ANTALL FROM BEHANDLING WHERE SAKSNUMMER = :s`,
        { s: saksnummer }
      );
      return Number(row?.ANTALL ?? 0);
    });
  }

  /**
   * Poll til den nyeste behandlingen på saken har forventet status. Statusovergangene skjer i
   * asynkrone saga-steg (AG-del-mottak setter AVVENT_DOK_PART, AT-del-mottak setter VURDER_DOKUMENT).
   */
  async ventPaaBehandlingStatus(
    saksnummer: string,
    forventetStatus: string,
    timeoutMs = 45000
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let sisteStatus: string | null = null;
    while (Date.now() < deadline) {
      sisteStatus = await withDatabase((db) =>
        db
          .queryOne<{ STATUS: string }>(
            `SELECT STATUS FROM BEHANDLING WHERE SAKSNUMMER = :s ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY`,
            { s: saksnummer }
          )
          .then((r) => r?.STATUS ?? null)
      );
      if (sisteStatus === forventetStatus) {
        console.log(`✅ Behandling på ${saksnummer} har status ${forventetStatus}`);
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(
      `Behandlingen på ${saksnummer} fikk ikke status ${forventetStatus} innen ${timeoutMs} ms (siste status: ${sisteStatus}).`
    );
  }

  /**
   * Poll skjema-api (Postgres `melosys-skjema`.innsending) til saksnummeret fra melosys-api er
   * registrert tilbake via M2M-callback (POST /m2m/api/skjema/{id}/saksnummer).
   */
  async ventPaaSaksnummerISkjemaApi(
    skjemaId: string,
    forventetSaksnummer: string,
    timeoutMs = 30000
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let sisteVerdi: string | null = null;
    while (Date.now() < deadline) {
      sisteVerdi = await withPgDatabase('melosys-skjema', (db) =>
        db
          .queryOne<{ saksnummer: string | null }>(
            `SELECT saksnummer FROM innsending WHERE skjema_id = $1::uuid`,
            [skjemaId]
          )
          .then((r) => r?.saksnummer ?? null)
      );
      if (sisteVerdi === forventetSaksnummer) {
        console.log(`✅ skjema-api registrerte saksnummer ${forventetSaksnummer} for skjema ${skjemaId}`);
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(
      `skjema-api (innsending.saksnummer) fikk ikke saksnummer ${forventetSaksnummer} for skjema ${skjemaId} ` +
        `innen ${timeoutMs} ms (siste verdi: ${sisteVerdi}). Sjekk SEND_SAKSNUMMER_TIL_MELOSYS_SKJEMA_API-steget.`
    );
  }

  /**
   * MELOSYS-8084 (saksstatus-synk): les saksstatus-feltene for en innsending i skjema-api
   * (Postgres `melosys-skjema`.innsending). Kolonnene `saksstatus` (MOTTATT/AVSLUTTET) og
   * `saksstatus_oppdatert` kommer med V17-migrasjonen i melosys-skjema-api.
   */
  async hentSaksstatusISkjemaApi(
    skjemaId: string
  ): Promise<{ saksstatus: string | null; saksstatusOppdatert: Date | null }> {
    const row = await withPgDatabase('melosys-skjema', (db) =>
      db.queryOne<{ saksstatus: string | null; saksstatus_oppdatert: Date | null }>(
        `SELECT saksstatus, saksstatus_oppdatert FROM innsending WHERE skjema_id = $1::uuid`,
        [skjemaId]
      )
    );
    return {
      saksstatus: row?.saksstatus ?? null,
      saksstatusOppdatert: row?.saksstatus_oppdatert ?? null,
    };
  }

  /**
   * MELOSYS-8084 (saksstatus-synk): poll skjema-api (Postgres `melosys-skjema`.innsending) til
   * `saksstatus` har forventet verdi (MOTTATT/AVSLUTTET). Statusen settes av melosys-api via
   * `PUT /m2m/api/skjema/saksstatus/bulk` (fagsak-statusendring → SYNK_SKJEMA_SAKSSTATUS-
   * prosessinstans, eller admin-massesynken) — én oppdatering PER skjemaId koblet til saken
   * (ingen kohort-sweep på saksnummer). Verifiserer også at `saksstatus_oppdatert` er satt
   * når statusen matcher.
   */
  async ventPaaSaksstatusISkjemaApi(
    skjemaId: string,
    forventetStatus: 'MOTTATT' | 'AVSLUTTET',
    timeoutMs = 45000
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let siste: { saksstatus: string | null; saksstatusOppdatert: Date | null } = {
      saksstatus: null,
      saksstatusOppdatert: null,
    };
    while (Date.now() < deadline) {
      siste = await this.hentSaksstatusISkjemaApi(skjemaId);
      if (siste.saksstatus === forventetStatus) {
        expect(
          siste.saksstatusOppdatert,
          `saksstatus_oppdatert skal være satt når saksstatus=${forventetStatus} (skjema ${skjemaId})`
        ).not.toBeNull();
        console.log(
          `✅ skjema-api har saksstatus ${forventetStatus} for skjema ${skjemaId} (oppdatert ${siste.saksstatusOppdatert})`
        );
        return;
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(
      `skjema-api (innsending.saksstatus) fikk ikke status ${forventetStatus} for skjema ${skjemaId} ` +
        `innen ${timeoutMs} ms (siste verdi: ${siste.saksstatus}). ` +
        'Sjekk saksstatus-synken i melosys-api (SkjemaSaksstatusEventListener → SYNK_SKJEMA_SAKSSTATUS-prosessinstans → PUT /m2m/api/skjema/saksstatus/bulk).'
    );
  }

  /**
   * Verifiser at en innsendt del er journalført i Joark/SAF-mock og at det opplastede vedlegget
   * ligger på journalposten. Journalposten finnes via eksternReferanseId = referansenummeret, og
   * melosys-api setter vedleggets dokument-tittel = filnavnet (OpprettOgFerdigstillJournalpostDigitalSøknad).
   */
  async verifiserDelJournalfoertMedVedlegg(
    request: APIRequestContext,
    referanse: string,
    vedleggFilnavn: string,
    timeoutMs = 30000
  ): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let sisteFunn = 'ingen journalpost';
    while (Date.now() < deadline) {
      const response = await request.get('http://localhost:8083/testdata/verification/journalpost');
      if (response.ok()) {
        const journalposter = (await response.json()) as Array<{
          journalpostId: string;
          journalposttype: string | null;
          eksternReferanseId: string | null;
          dokumentModellList?: Array<{ tittel: string | null; dokumentTilknyttetJournalpost: string | null }>;
        }>;
        const jp = journalposter.find(
          (j) => j.eksternReferanseId === referanse && j.journalposttype === 'INNGAAENDE'
        );
        if (jp) {
          const dokumenter = jp.dokumentModellList ?? [];
          const harVedlegg = dokumenter.some((d) => d.tittel === vedleggFilnavn);
          if (harVedlegg) {
            console.log(
              `✅ Vedlegg «${vedleggFilnavn}» journalført på journalpost ${jp.journalpostId} (ref ${referanse})`
            );
            return;
          }
          sisteFunn = `journalpost ${jp.journalpostId} uten vedlegg-dokument (dok: ${dokumenter
            .map((d) => d.tittel)
            .join(', ')})`;
        }
      }
      await new Promise((r) => setTimeout(r, 2000));
    }
    throw new Error(
      `Fant ikke vedlegget «${vedleggFilnavn}» på en INNGAAENDE journalpost med eksternReferanseId ${referanse} ` +
        `innen ${timeoutMs} ms (siste funn: ${sisteFunn}).`
    );
  }

  /**
   * Verifiser at melosys-api mottok forventede metadata-verdier. ORIGINAL_DATA i SKJEMA_SAK_MAPPING
   * er hele M2M-DTO-en (CLOB JSON, inkl. skjema.metadata), så vi kan bekrefte at f.eks.
   * rådgiverfirma-orgnr, fullmektig-fnr og representasjonstype fulgte med fra skjema-web til melosys-api.
   */
  async verifiserOriginalDataInneholder(skjemaId: string, forventetInnhold: string[]): Promise<void> {
    const original = await this.hentOriginalData(skjemaId);
    for (const innhold of forventetInnhold) {
      expect(original, `ORIGINAL_DATA skal inneholde «${innhold}»`).toContain(innhold);
    }
    console.log(`✅ ORIGINAL_DATA for ${skjemaId} inneholder: ${forventetInnhold.join(', ')}`);
  }

  /**
   * Verifiser arbeidsgiveren (skjema.orgnr) melosys-api mottok for denne delen. Sjekker bare
   * delen selv, ikke en koblet motpart-del som også ligger i ORIGINAL_DATA.
   */
  async verifiserArbeidsgiverOrgnr(skjemaId: string, forventetOrgnr: string): Promise<void> {
    const original = JSON.parse(await this.hentOriginalData(skjemaId)) as { skjema?: { orgnr?: string } };
    expect(original.skjema?.orgnr, `arbeidsgiver-orgnr melosys-api mottok for skjema ${skjemaId}`).toBe(
      forventetOrgnr
    );
    console.log(`✅ Arbeidsgiver ${forventetOrgnr} mottatt i melosys-api for ${skjemaId}`);
  }

  /**
   * Verifiser at melosys-api mottok den norske lønnsutbetaleren fra arbeidsgivers del
   * (arbeidstakerensLonn.virksomheterSomUtbetalerLonnOgNaturalytelser.norskeVirksomheter).
   * Leser arbeidsgiversData for begge deler og data direkte for kun arbeidsgivers del.
   */
  async verifiserNorskLonnsvirksomhet(skjemaId: string, forventetOrgnr: string): Promise<void> {
    type Lonn = {
      virksomheterSomUtbetalerLonnOgNaturalytelser?: { norskeVirksomheter?: { organisasjonsnummer?: string }[] };
    };
    const original = JSON.parse(await this.hentOriginalData(skjemaId)) as {
      skjema?: { data?: { arbeidstakerensLonn?: Lonn; arbeidsgiversData?: { arbeidstakerensLonn?: Lonn } } };
    };
    const data = original.skjema?.data;
    const lonn = data?.arbeidsgiversData?.arbeidstakerensLonn ?? data?.arbeidstakerensLonn;
    const orgnre = (lonn?.virksomheterSomUtbetalerLonnOgNaturalytelser?.norskeVirksomheter ?? []).map(
      (v) => v.organisasjonsnummer
    );
    expect(orgnre, `norske lønnsutbetalere melosys-api mottok for skjema ${skjemaId}`).toEqual([forventetOrgnr]);
    console.log(`✅ Norsk lønnsutbetaler ${forventetOrgnr} mottatt i melosys-api for ${skjemaId}`);
  }

  private async hentOriginalData(skjemaId: string): Promise<string> {
    const hex = skjemaId.replace(/-/g, '').toUpperCase();
    const original = await withDatabase((db) =>
      db
        .queryOne<{ ORIGINAL_DATA: string }>(
          `SELECT ORIGINAL_DATA FROM SKJEMA_SAK_MAPPING WHERE SKJEMA_ID = HEXTORAW(:hex)`,
          { hex }
        )
        .then((r) => r?.ORIGINAL_DATA ?? null)
    );
    expect(original, `ORIGINAL_DATA skal finnes for skjema ${skjemaId}`).not.toBeNull();
    return original!;
  }
}
