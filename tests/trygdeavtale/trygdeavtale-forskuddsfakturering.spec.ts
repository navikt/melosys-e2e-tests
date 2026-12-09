import { test, expect } from '../../fixtures';
import { AuthHelper } from '../../helpers/auth-helper';
import { UnleashHelper } from '../../helpers/unleash-helper';
import { HovedsidePage } from '../../pages/hovedside.page';
import { OpprettNySakPage } from '../../pages/opprett-ny-sak/opprett-ny-sak.page';
import { TrygdeavtaleBehandlingPage } from '../../pages/behandling/trygdeavtale-behandling.page';
import { TrygdeavtaleArbeidsstedPage } from '../../pages/behandling/trygdeavtale-arbeidssted.page';
import { TrygdeavgiftPage } from '../../pages/trygdeavgift/trygdeavgift.page';
import { AnnulleringPage } from '../../pages/behandling/annullering.page';
import {
  USER_ID_VALID,
  SAKSTYPER,
  SAKSTEMA,
  BEHANDLINGSTEMA,
  AARSAK,
} from '../../pages/shared/constants';
import { TestPeriods } from '../../helpers/date-helper';
import { runAndWaitForProcessInstances } from '../../helpers/api-helper';
import { verifiserBehandlingSluttilstand } from '../../pages/shared/behandling-sluttilstand.assertions';
import { verifiserNorskLovvalgsperiode } from '../../pages/shared/lovvalgsperiode.assertions';
import { getFakturaserieReferanse, withDatabase } from '../../helpers/db-helper';
import { FaktureringHelper } from '../../helpers/fakturering-helper';
import {
  KAFKA_TOPICS,
  FakturaBestiltMelding,
  hentSluttOffsets,
  ventPåMeldinger,
} from '../../helpers/kafka-helper';
import { hentSaksnummerFraUrl } from '../../helpers/url-helper';

/**
 * Trygdeavtale (Avtaleland) – forskuddsfakturering av trygdeavgift
 *
 * Med toggle `melosys.avtaleland.forskuddsfakturering` på (av som standard, slås på i beforeEach)
 * får innvilget trygdeavtale-behandling et trygdeavgiftssteg før vedtak, og vedtaket fører til
 * forskuddsfakturering:
 *   Saksopprettelse (TRYGDEAVTALE / MEDLEMSKAP_LOVVALG / YRKESAKTIV)
 *     → Periode og arbeidsland (Australia, hele neste år)
 *     → Arbeidsgiver (Ståles Stål AS)
 *     → Vurdering (innvilg, AUS_ART9_2)
 *     → Trygdeavgift (ikke skattepliktig, arbeidsinntekt 50 000/md)
 *     → Vedtak (legg til arbeidssted, fatt vedtak)
 *     → Fakturaserie: KVARTAL, 11 400 per kvartal (3 × 3 800, sats 7,6 %)
 *     → OEBS-meldinger på Kafka (4 kvartalsfakturaer)
 *     → Ny vurdering + annullering → kreditering av hele året i faktureringskomponenten og til OEBS
 *
 * Perioden er hele NESTE år: da blir det én faktura per kvartal uansett kjøredato.
 */
const BRUTTOINNTEKT = '50000';
const FORVENTET_BELOP_PER_KVARTAL = 11400;
const ARBEIDSGIVER = 'Ståles Stål AS';
const BESTEMMELSE = 'AUS_ART9_2';

test.describe('Trygdeavtale - forskuddsfakturering av trygdeavgift', () => {
  test.beforeEach(async ({ request }) => {
    await new UnleashHelper(request).enableFeature('melosys.avtaleland.forskuddsfakturering');
  });

  test('skal fakturere trygdeavgift per kvartal og kreditere ved annullering (Australia)', async ({
    page,
    request,
  }) => {
    test.setTimeout(300_000);
    const auth = new AuthHelper(page);
    await auth.login();

    const hovedside = new HovedsidePage(page);
    const opprettSak = new OpprettNySakPage(page);
    const behandling = new TrygdeavtaleBehandlingPage(page);
    const trygdeavgift = new TrygdeavgiftPage(page);
    const arbeidssted = new TrygdeavtaleArbeidsstedPage(page);
    const annullering = new AnnulleringPage(page);
    const faktureringHelper = new FaktureringHelper(request);
    const period = TestPeriods.fullNextYearPeriod;
    const antallKvartaler = 4;
    const totalt = FORVENTET_BELOP_PER_KVARTAL * antallKvartaler;

    // 1. Opprett ny Trygdeavtale-sak
    await hovedside.gotoOgOpprettNySak();
    await opprettSak.fyllInnBrukerID(USER_ID_VALID);
    await opprettSak.velgOpprettNySak();
    await opprettSak.velgSakstype(SAKSTYPER.TRYGDEAVTALE);
    await opprettSak.velgSakstema(SAKSTEMA.MEDLEMSKAP_LOVVALG);
    await opprettSak.velgBehandlingstema(BEHANDLINGSTEMA.YRKESAKTIV);
    await opprettSak.velgAarsak(AARSAK.SØKNAD);
    await opprettSak.leggBehandlingIMine();

    await runAndWaitForProcessInstances(
      page.request,
      async () => {
        await opprettSak.klikkOpprettNyBehandling();
        await opprettSak.assertions.verifiserBehandlingOpprettet();
      },
      { timeoutSeconds: 30 }
    );

    // 2. Åpne behandlingen
    await hovedside.goto();
    await page.getByRole('link', { name: 'TRIVIELL KARAFFEL -' }).click();
    await page.waitForLoadState('networkidle');
    const saksnummer = hentSaksnummerFraUrl(page.url());

    // 3. Periode og arbeidsland (Australia), arbeidsgiver og vurdering (AUS_ART9_2)
    await behandling.fyllUtPeriodeOgLand(period.start, period.end, 'AU');
    await behandling.velgArbeidsgiverOgFortsett(ARBEIDSGIVER);
    await behandling.innvilgeOgVelgBestemmelse(BESTEMMELSE);

    // 4. Trygdeavgift-steget (vises kun når melosys.avtaleland.forskuddsfakturering er på)
    await trygdeavgift.ventPåSideLastet();
    await trygdeavgift.velgSkattepliktig(false);
    await trygdeavgift.velgInntektskilde('ARBEIDSINNTEKT');
    await trygdeavgift.fyllInnBruttoinntektMedApiVent(BRUTTOINNTEKT);
    await trygdeavgift.klikkBekreftOgFortsett();

    // 5. Eventuelt mellomsteg (f.eks. familiemedlemmer/advarsel) før vedtak
    await arbeidssted.klikkBekreftOgFortsettHvisVises();

    // 6. Legg til arbeidssted og fatt vedtak
    const offsetsFørVedtak = hentSluttOffsets(KAFKA_TOPICS.FAKTURA_BESTILT);
    await runAndWaitForProcessInstances(
      page.request,
      () => arbeidssted.fyllUtArbeidsstedOgFattVedtak('Test'),
      { timeoutSeconds: 60 }
    );

    // 7. Verifiser sluttilstand, lovvalgsperiode og fakturaserie
    const behandlingId = await withDatabase(async (db) => {
      const rad = await db.queryOne<{ ID: number }>(
        "SELECT ID FROM BEHANDLING WHERE BEH_TYPE = 'FØRSTEGANG' ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY",
        {}
      );
      expect(rad, 'Forventet en FØRSTEGANG-behandling i DB').not.toBeNull();
      return String(rad!.ID);
    });

    await verifiserBehandlingSluttilstand({
      behandlingId,
      forventetResultatType: 'FASTSATT_LOVVALGSLAND',
      forventetTrygdeavgiftType: 'FORELØPIG',
      forventetIverksettProsess: 'IVERKSETT_VEDTAK_TRYGDEAVTALE',
    });
    await verifiserNorskLovvalgsperiode(
      behandlingId,
      BESTEMMELSE,
      {
        fom: period.start,
        tom: period.end,
      },
      'FULL_DEKNING_FTRL'
    );

    const fakturaserieReferanse = await getFakturaserieReferanse(behandlingId);
    expect(fakturaserieReferanse, 'FAKTURASERIE_REFERANSE skal være satt på behandlingsresultatet').toBeTruthy();

    const serie = await faktureringHelper.hentFakturaserie(fakturaserieReferanse!);
    faktureringHelper.loggFakturaserie(serie);

    expect(serie.intervall, 'Fakturaserie skal ha intervall KVARTAL').toBe('KVARTAL');
    expect(serie.faktura, `Forventet ${antallKvartaler} fakturaer, én per kvartal`).toHaveLength(antallKvartaler);
    for (const faktura of serie.faktura) {
      const sum = faktureringHelper.avrundBelop(faktura.fakturaLinje.reduce((s, l) => s + l.belop, 0));
      expect(sum, `Faktura ${faktura.periodeFra}→${faktura.periodeTil}`).toBe(FORVENTET_BELOP_PER_KVARTAL);
    }
    expect(faktureringHelper.avrundBelop(faktureringHelper.totalBelop(serie)), 'Total trygdeavgift').toBe(totalt);

    // 8. Verifiser fakturabestillinger sendt til OEBS på Kafka
    console.log('Venter på fakturabestillinger til OEBS...');
    const bestillinger = await ventPåMeldinger<FakturaBestiltMelding>(KAFKA_TOPICS.FAKTURA_BESTILT, {
      fraOffsets: offsetsFørVedtak,
      antall: antallKvartaler,
    });
    expect(bestillinger, 'Forventet én OEBS-melding per kvartal').toHaveLength(antallKvartaler);
    const år = period.start.split('.')[2];
    for (const [indeks, melding] of [...bestillinger]
      .sort((a, b) => a.beskrivelse.localeCompare(b.beskrivelse))
      .entries()) {
      expect(melding.beskrivelse).toMatch(new RegExp(`Trygdeavgift ${indeks + 1}\\. kvartal ${år}`));
      expect(melding.fakturaserieReferanse).toBe(fakturaserieReferanse);
      expect(melding.fodselsnummer).toBe(USER_ID_VALID);
      expect(melding.fakturaLinjer, `${melding.beskrivelse} skal ha én linje`).toHaveLength(1);
      expect(melding.fakturaLinjer[0].belop, melding.beskrivelse).toBe(FORVENTET_BELOP_PER_KVARTAL);
    }

    // 9. Opprett ny vurdering og annuller saken
    console.log('Oppretter ny vurdering og annullerer...');
    await hovedside.klikkOpprettNySak();
    await runAndWaitForProcessInstances(page.request, () =>
      opprettSak.opprettNyVurdering(USER_ID_VALID, AARSAK.SØKNAD, saksnummer)
    );
    const nyVurderingId = await withDatabase(async (db) => {
      const rad = await db.queryOne<{ ID: number }>(
        "SELECT ID FROM BEHANDLING WHERE BEH_TYPE = 'NY_VURDERING' ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY",
        {}
      );
      expect(rad, 'Forventet en NY_VURDERING-behandling i DB').not.toBeNull();
      return String(rad!.ID);
    });
    await hovedside.goto();
    await hovedside.åpneBehandlingMedId(nyVurderingId);
    await page.waitForLoadState('networkidle');

    const offsetsFørAnnullering = hentSluttOffsets(KAFKA_TOPICS.FAKTURA_BESTILT);
    await runAndWaitForProcessInstances(page.request, () => annullering.annullerSak());

    // 10. Verifiser kreditering i faktureringskomponenten og til OEBS
    const kjede = await faktureringHelper.ventPåKjedeSum([fakturaserieReferanse!], 0);
    kjede.forEach((s) => faktureringHelper.loggFakturaserie(s));
    const krediteringslinjer = kjede
      .filter((s) => s.fakturaserieReferanse !== fakturaserieReferanse)
      .flatMap((s) => s.faktura.flatMap((f) => f.fakturaLinje));
    expect(krediteringslinjer, 'Forventet én krediteringslinje for hele året').toHaveLength(1);
    expect(krediteringslinjer[0].beskrivelse).toMatch(/(Kreditering|Tilbakebetaling) for periode/);
    expect(faktureringHelper.avrundBelop(krediteringslinjer[0].belop), 'Kreditering av hele året').toBe(-totalt);
    expect(faktureringHelper.avrundBelop(faktureringHelper.totalBelopKjede(kjede)), 'Kjeden skal summere til 0').toBe(
      0
    );

    const krediteringer = await ventPåMeldinger<FakturaBestiltMelding>(KAFKA_TOPICS.FAKTURA_BESTILT, {
      fraOffsets: offsetsFørAnnullering,
      antall: 1,
    });
    expect(krediteringer, 'Forventet én krediteringsmelding til OEBS').toHaveLength(1);
    expect(krediteringer[0].fodselsnummer).toBe(USER_ID_VALID);
    expect(krediteringer[0].fakturaLinjer).toHaveLength(1);
    expect(krediteringer[0].fakturaLinjer[0].belop, 'Kreditering av hele året til OEBS').toBe(-totalt);
  });
});
