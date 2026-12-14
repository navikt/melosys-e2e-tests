import { test, expect } from '../../fixtures';
import { Page, APIRequestContext } from '@playwright/test';
import { AuthHelper } from '../../helpers/auth-helper';
import { UnleashHelper } from '../../helpers/unleash-helper';
import { SedHelper } from '../../helpers/sed-helper';
import { HovedsidePage } from '../../pages/hovedside.page';
import { EuEosUtpekingPage } from '../../pages/behandling/eu-eos-utpeking.page';
import { TrygdeavgiftPage } from '../../pages/trygdeavgift/trygdeavgift.page';
import { OpprettNySakPage } from '../../pages/opprett-ny-sak/opprett-ny-sak.page';
import { AnnulleringPage } from '../../pages/behandling/annullering.page';
import { AARSAK, BRUKERNAVN_VALID, USER_ID_VALID } from '../../pages/shared/constants';
import { hentSaksnummerFraUrl } from '../../helpers/url-helper';
import { TestPeriodsISO } from '../../helpers/date-helper';
import { getProcessMarker, runAndWaitForProcessInstances, waitForNewProcessInstances } from '../../helpers/api-helper';
import { fetchStoredJournalposter, fetchStoredSedDocuments } from '../../helpers/mock-helper';
import { verifiserBehandlingSluttilstand } from '../../pages/shared/behandling-sluttilstand.assertions';
import { getFakturaserieReferanse, withDatabase } from '../../helpers/db-helper';
import { FaktureringHelper } from '../../helpers/fakturering-helper';
import { KAFKA_TOPICS, FakturaBestiltMelding, hentSluttOffsets, ventPåMeldinger } from '../../helpers/kafka-helper';

/**
 * EØS beslutning om norsk lovvalg (A003, Norge utpekt) – forskuddsfakturering av trygdeavgift (MELOSYS-8428)
 *
 * Med toggle melosys.norge_utpekt.forskuddsfakturering på (av som standard, slås på i beforeEach) får godkjent
 * utpeking av Norge et trygdeavgiftssteg mellom Vurdering og Vedtak, og vedtaket fører til forskuddsfakturering:
 *   Inngående A003 (lovvalgsland NO, art. 13.1.a, hele neste år)
 *     → Inngang → Virksomhet → Vurdering (godkjenn; bestemmelse og periode kommer fra SED-en)
 *     → Trygdeavgift (ikke skattepliktig, 50 000/md)
 *     → Vedtak → A012 til utlandet
 *     → Fakturaserie: KVARTAL, 4 fakturaer
 *
 * Sats: arbeidsinntekt 7,6 % (11 400 per kvartal), næringsinntekt 10,8 % (16 200 per kvartal).
 * Hele kjeden (OEBS-meldinger, ny vurdering og annullering med kreditering) testes for arbeidsinntekt.
 * Næringsinntekt testes fram til fakturaserien. Ved avvist utpeking er flyten uendret.
 *
 * Perioden er hele NESTE år: da blir det én faktura per kvartal uansett kjøredato.
 */
const BRUTTOINNTEKT = '50000';
const ANTALL_KVARTALER = 4;
const VEDTAKSSTEG = 'Omfattet av norsk trygdelovgivning';

async function mottaA003OgGåTilVurdering(page: Page, request: APIRequestContext): Promise<EuEosUtpekingPage> {
  const periode = TestPeriodsISO.fullNextYearPeriod;
  const markør = await getProcessMarker(request);
  const resultat = await new SedHelper(request).sendSed({
    sedType: 'A003',
    bucType: 'LA_BUC_02',
    lovvalgsland: 'NO',
    artikkel: '13_1_a',
    periodeFom: periode.start,
    periodeTom: periode.end,
    // A012 sendes på bucen A003 kom på, så den må finnes i RINA-mocken.
    opprettBucIRina: true,
  });
  expect(resultat.success, `Send A003 feilet: ${resultat.message}`).toBe(true);
  await waitForNewProcessInstances(request, markør, { expectedNew: 1, timeoutSeconds: 60 });

  await new AuthHelper(page).login();
  const hovedside = new HovedsidePage(page);
  await hovedside.goto();
  await hovedside.åpneBehandling(`${BRUKERNAVN_VALID} -`);
  await page.waitForLoadState('networkidle');

  const utpeking = new EuEosUtpekingPage(page);
  await utpeking.bekreftInngang();
  await utpeking.velgVirksomhetOgFortsett();
  return utpeking;
}

async function godkjennMedTrygdeavgift(page: Page, utpeking: EuEosUtpekingPage, inntektskilde: string) {
  const trygdeavgift = new TrygdeavgiftPage(page);
  await utpeking.godkjennUtpekingOgGåTilTrygdeavgift();
  await trygdeavgift.ventPåSideLastet();
  await trygdeavgift.velgSkattepliktig(false);
  await trygdeavgift.velgInntektskilde(inntektskilde);
  await trygdeavgift.fyllInnBruttoinntektMedApiVent(BRUTTOINNTEKT);
  await trygdeavgift.klikkBekreftOgFortsett();

  await expect(page.getByRole('heading', { name: VEDTAKSSTEG })).toBeVisible();
  await expect(page.locator('.stegIkon'), 'Trygdeavgiftssteg mellom Vurdering og Vedtak').toHaveText([
    'Inngang',
    'Virksomhet',
    'Vurdering',
    'Trygdeavgift',
    'Vedtak',
  ]);
  await expect(
    page.locator('.menypanel').getByText('Fakturainformasjon', { exact: true }),
    'Fakturainformasjon i menyen'
  ).toHaveCount(1);
}

async function hentBehandlingId(): Promise<string> {
  return withDatabase(async (db) => {
    const rad = await db.queryOne<{ ID: number }>(
      "SELECT ID FROM BEHANDLING WHERE BEH_TEMA = 'BESLUTNING_LOVVALG_NORGE' ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY",
      {}
    );
    expect(rad, 'Forventet en behandling for beslutning om norsk lovvalg').not.toBeNull();
    return String(rad!.ID);
  });
}

async function verifiserVedtakOgFakturaserie(
  request: APIRequestContext,
  utpeking: EuEosUtpekingPage,
  perKvartal: number
): Promise<string> {
  const behandlingId = await hentBehandlingId();
  await utpeking.assertions.verifiserGodkjentUtpekingIverksatt(request);
  await verifiserBehandlingSluttilstand({
    behandlingId,
    forventetStatus: 'MIDLERTIDIG_LOVVALGSBESLUTNING',
    forventetResultatType: 'FASTSATT_LOVVALGSLAND',
    forventetTrygdeavgiftType: 'FORELØPIG',
    forventetIverksettProsess: 'IVERKSETT_VEDTAK_EOS',
  });

  const fakturaserieReferanse = await getFakturaserieReferanse(behandlingId);
  expect(fakturaserieReferanse, 'FAKTURASERIE_REFERANSE skal være satt på behandlingsresultatet').toBeTruthy();
  const faktureringHelper = new FaktureringHelper(request);
  const serie = await faktureringHelper.hentFakturaserie(fakturaserieReferanse!);
  faktureringHelper.loggFakturaserie(serie);

  expect(serie.intervall, 'Fakturaserie skal ha intervall KVARTAL').toBe('KVARTAL');
  expect(serie.faktura, `Forventet ${ANTALL_KVARTALER} fakturaer, én per kvartal`).toHaveLength(ANTALL_KVARTALER);
  for (const faktura of serie.faktura) {
    const sum = faktureringHelper.avrundBelop(faktura.fakturaLinje.reduce((s, l) => s + l.belop, 0));
    expect(sum, `Faktura ${faktura.periodeFra}→${faktura.periodeTil}`).toBe(perKvartal);
  }
  expect(faktureringHelper.avrundBelop(faktureringHelper.totalBelop(serie)), 'Total trygdeavgift for året').toBe(
    perKvartal * ANTALL_KVARTALER
  );
  return fakturaserieReferanse!;
}

test.describe('EØS beslutning om norsk lovvalg (A003) - forskuddsfakturering av trygdeavgift', () => {
  test.beforeEach(async ({ request }) => {
    await new UnleashHelper(request).enableFeature('melosys.norge_utpekt.forskuddsfakturering');
  });

  test('godkjent utpeking med arbeidsinntekt: skal fakturere per kvartal og kreditere ved annullering', async ({
    page,
    request,
  }) => {
    test.setTimeout(360000);
    const perKvartal = 11400;
    const totalt = perKvartal * ANTALL_KVARTALER;
    const faktureringHelper = new FaktureringHelper(request);
    const utpeking = await mottaA003OgGåTilVurdering(page, request);
    const saksnummer = hentSaksnummerFraUrl(page.url());
    await godkjennMedTrygdeavgift(page, utpeking, 'ARBEIDSINNTEKT');

    const sedFør = await fetchStoredSedDocuments(request, 'A012');
    const journalposterFør = await fetchStoredJournalposter(request);
    const offsetsFørVedtak = hentSluttOffsets(KAFKA_TOPICS.FAKTURA_BESTILT);
    await runAndWaitForProcessInstances(
      request,
      () => utpeking.fyllBegrunnelseOgFattVedtak('Norge godkjenner utpekingen.'),
      { timeoutSeconds: 90 }
    );

    await utpeking.assertions.verifiserA012Sendt(request, sedFør, journalposterFør);
    const fakturaserieReferanse = await verifiserVedtakOgFakturaserie(request, utpeking, perKvartal);

    console.log('Venter på fakturabestillinger til OEBS...');
    const bestillinger = await ventPåMeldinger<FakturaBestiltMelding>(KAFKA_TOPICS.FAKTURA_BESTILT, {
      fraOffsets: offsetsFørVedtak,
      antall: ANTALL_KVARTALER,
    });
    const år = TestPeriodsISO.fullNextYearPeriod.start.slice(0, 4);
    expect(bestillinger, 'Forventet én OEBS-melding per kvartal').toHaveLength(ANTALL_KVARTALER);
    const sortert = [...bestillinger].sort((a, b) => a.beskrivelse.localeCompare(b.beskrivelse));
    for (const [indeks, melding] of sortert.entries()) {
      expect(melding.beskrivelse).toMatch(new RegExp(`Trygdeavgift ${indeks + 1}\\. kvartal ${år}`));
      expect(melding.fakturaserieReferanse, melding.beskrivelse).toBe(fakturaserieReferanse);
      expect(melding.fodselsnummer, melding.beskrivelse).toBe(USER_ID_VALID);
      expect(melding.fakturaLinjer, `${melding.beskrivelse} skal ha én linje`).toHaveLength(1);
      expect(melding.fakturaLinjer[0].belop, melding.beskrivelse).toBe(perKvartal);
    }

    console.log('Oppretter ny vurdering og annullerer...');
    const hovedside = new HovedsidePage(page);
    await hovedside.goto();
    await hovedside.klikkOpprettNySak();
    await runAndWaitForProcessInstances(request, () =>
      new OpprettNySakPage(page).opprettNyVurdering(USER_ID_VALID, AARSAK.SØKNAD, saksnummer)
    );
    const nyVurderingId = await withDatabase(async (db) => {
      const rad = await db.queryOne<{ ID: number; BEH_TEMA: string }>(
        "SELECT ID, BEH_TEMA FROM BEHANDLING WHERE BEH_TYPE = 'NY_VURDERING' ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY",
        {}
      );
      expect(rad, 'Forventet en NY_VURDERING-behandling i DB').not.toBeNull();
      expect(rad!.BEH_TEMA, 'Ny vurdering skal arve temaet').toBe('BESLUTNING_LOVVALG_NORGE');
      return String(rad!.ID);
    });
    await hovedside.goto();
    await hovedside.åpneBehandlingMedId(nyVurderingId);
    await page.waitForLoadState('networkidle');

    const offsetsFørAnnullering = hentSluttOffsets(KAFKA_TOPICS.FAKTURA_BESTILT);
    await runAndWaitForProcessInstances(request, () => new AnnulleringPage(page).annullerSak());

    const kjede = await faktureringHelper.ventPåKjedeSum([fakturaserieReferanse], 0);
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

  test('godkjent utpeking med næringsinntekt: skal fakturere 10,8 % per kvartal', async ({ page, request }) => {
    test.setTimeout(240000);
    const utpeking = await mottaA003OgGåTilVurdering(page, request);
    await godkjennMedTrygdeavgift(page, utpeking, 'NÆRINGSINNTEKT');
    await runAndWaitForProcessInstances(
      request,
      () => utpeking.fyllBegrunnelseOgFattVedtak('Norge godkjenner utpekingen.'),
      { timeoutSeconds: 90 }
    );
    await verifiserVedtakOgFakturaserie(request, utpeking, 16200);
  });

  test('avvist utpeking: skal gå til avvis utpeking uten trygdeavgiftssteg', async ({ page, request }) => {
    test.setTimeout(180000);
    const utpeking = await mottaA003OgGåTilVurdering(page, request);
    await utpeking.avvisUtpekingOgFortsett();

    await expect(page.locator('.stegIkon'), 'Avvist utpeking skal ikke ha trygdeavgiftssteg').toHaveText([
      'Inngang',
      'Virksomhet',
      'Vurdering',
      'Avvis utpeking',
    ]);
    await expect(page.getByText('Fakturainformasjon', { exact: true }), 'Ingen fakturainformasjon ved avvisning').toHaveCount(0);
  });
});
