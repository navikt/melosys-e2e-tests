import { APIRequestContext, Page } from '@playwright/test';
import { test, expect } from '../../../fixtures';
import { AuthHelper } from '../../../helpers/auth-helper';
import { UnleashHelper } from '../../../helpers/unleash-helper';
import { HovedsidePage } from '../../../pages/hovedside.page';
import { OpprettNySakPage } from '../../../pages/opprett-ny-sak/opprett-ny-sak.page';
import { EuEosBehandlingPage } from '../../../pages/behandling/eu-eos-behandling.page';
import { AnmodningUnntakPage } from '../../../pages/eu-eos/unntak/anmodning-unntak.page';
import { TrygdeavgiftPage } from '../../../pages/trygdeavgift/trygdeavgift.page';
import { AnnulleringPage } from '../../../pages/behandling/annullering.page';
import { SvarAnmodningUnntakAssertions } from '../../../pages/eu-eos/unntak/svar-anmodning-unntak.assertions';
import { runAndWaitForProcessInstances, waitForProcessInstances } from '../../../helpers/api-helper';
import { fetchStoredSedDocuments, findNewRinaSedDocument } from '../../../helpers/mock-helper';
import { SedHelper } from '../../../helpers/sed-helper';
import { getFakturaserieReferanse, withDatabase } from '../../../helpers/db-helper';
import { FaktureringHelper } from '../../../helpers/fakturering-helper';
import { TestPeriods } from '../../../helpers/date-helper';
import { KAFKA_TOPICS, FakturaBestiltMelding, hentSluttOffsets, ventPåMeldinger } from '../../../helpers/kafka-helper';
import { hentSaksnummerFraUrl } from '../../../helpers/url-helper';
import { verifiserBehandlingSluttilstand } from '../../../pages/shared/behandling-sluttilstand.assertions';
import { verifiserNorskLovvalgsperiode } from '../../../pages/shared/lovvalgsperiode.assertions';
import {
  USER_ID_VALID,
  SAKSTYPER,
  SAKSTEMA,
  BEHANDLINGSTEMA,
  AARSAK,
  EU_EOS_LAND,
} from '../../../pages/shared/constants';

/**
 * EU/EØS anmodning om unntak, artikkel 16.1 – forskuddsfakturering av trygdeavgift (MELOSYS-8438)
 *
 * Med toggle melosys.artikkel_16.forskuddsfakturering på (av som standard, slås på i beforeEach) velger
 * saksbehandler i steget «Anmodning om unntak» om trygdeavgift skal betales til NAV (Ja/Nei, Nei er standard):
 *   Saksopprettelse (EU_EOS / MEDLEMSKAP_LOVVALG / UTSENDT_ARBEIDSTAKER)
 *     → Inngang → Yrkessituasjon (direkte til) → Virksomhet → Anmodning om unntak (Trygdeavgift Ja/Nei)
 *     → A001 sendes, og svaret fra Danmark kommer på samme LA_BUC_01
 *
 * Ja og innvilgelse eller delvis innvilgelse: svaret behandles manuelt
 *     → Svar på anmodning → Trygdeavgift (ikke skattepliktig, arbeidsinntekt 50 000/md) → Vedtak
 *     → Fakturaserie: KVARTAL, 11 400 per kvartal (3 × 3 800, sats 7,6 %) for perioden fra svaret
 * Nei: innvilgelse gir automatisk vedtak som før, uten trygdeavgift. Delvis innvilgelse behandles manuelt
 *     og går rett til vedtak, uten trygdeavgiftssteg og uten fakturaserie.
 * Avslag (Ja eller Nei): manuell behandling rett til vedtak, uten trygdeavgiftssteg og uten fakturaserie.
 * Annullering i en ny vurdering krediterer fakturaserien.
 *
 * Perioden er hele NESTE år: da blir det én faktura per kvartal uansett kjøredato.
 */
const BRUTTOINNTEKT = '50000';
const FORVENTET_BELOP_PER_KVARTAL = 11400;
const ARBEIDSGIVER = 'Ståles Stål AS';
const FRITEKST = 'Begrunnelse for vedtak';
const STEG = {
  ANMODNING: 'Anmodning om unntak',
  SVAR: 'Svar på anmodning om unntak',
  INNVILGELSE: 'Omfattet av norsk trygdelovgivning',
  DELVIS_INNVILGELSE: 'Delvis innvilgelse',
  AVSLAG: 'Avslag',
};

type Beslutning = 'INNVILGELSE' | 'DELVIS_INNVILGELSE' | 'AVSLAG';

interface Sider {
  hovedside: HovedsidePage;
  opprettSak: OpprettNySakPage;
  behandling: EuEosBehandlingPage;
  unntak: AnmodningUnntakPage;
  trygdeavgift: TrygdeavgiftPage;
}

interface SendtAnmodning extends Sider {
  saksnummer: string;
  behandlingId: string;
  rinaSaksnummer: string;
}

async function ventPåBehandlingStatus(behandlingId: string, status: string, timeoutMs = 60000): Promise<void> {
  await expect
    .poll(
      () =>
        withDatabase(async (db) => {
          const rad = await db.queryOne<{ STATUS: string }>('SELECT status FROM behandling WHERE id = :id', {
            id: behandlingId,
          });
          return rad?.STATUS;
        }),
      { message: `Behandling ${behandlingId} skal få status ${status}`, timeout: timeoutMs, intervals: [2000] }
    )
    .toBe(status);
}

async function sisteBehandlingId(type: 'FØRSTEGANG' | 'NY_VURDERING'): Promise<string> {
  return withDatabase(async (db) => {
    const rad = await db.queryOne<{ ID: number }>(
      'SELECT id FROM behandling WHERE beh_type = :type ORDER BY id DESC FETCH FIRST 1 ROWS ONLY',
      { type }
    );
    expect(rad, `Forventet en ${type}-behandling i DB`).not.toBeNull();
    return String(rad!.ID);
  });
}

/** Oppretter saken, går direkte til anmodning om unntak og sender A001 med valgt trygdeavgift. */
async function opprettSakOgSendAnmodning(
  page: Page,
  request: APIRequestContext,
  trygdeavgift: { skalBetalesTilNav: boolean } | 'toggle av'
): Promise<SendtAnmodning> {
  await new AuthHelper(page).login();
  const sider: Sider = {
    hovedside: new HovedsidePage(page),
    opprettSak: new OpprettNySakPage(page),
    behandling: new EuEosBehandlingPage(page),
    unntak: new AnmodningUnntakPage(page),
    trygdeavgift: new TrygdeavgiftPage(page),
  };
  const { hovedside, opprettSak, behandling, unntak } = sider;
  const period = TestPeriods.fullNextYearPeriod;

  await hovedside.gotoOgOpprettNySak();
  await opprettSak.fyllInnBrukerID(USER_ID_VALID);
  await opprettSak.velgOpprettNySak();
  await opprettSak.velgSakstype(SAKSTYPER.EU_EOS);
  await opprettSak.velgSakstema(SAKSTEMA.MEDLEMSKAP_LOVVALG);
  await opprettSak.velgBehandlingstema(BEHANDLINGSTEMA.UTSENDT_ARBEIDSTAKER);
  await behandling.fyllInnFraTilDato(period.start, period.end);
  await behandling.velgLand(EU_EOS_LAND.DANMARK);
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
  await hovedside.goto();
  await hovedside.åpneBehandling(new RegExp(`${USER_ID_VALID}.*Utsendt arbeidstaker`));
  await page.waitForLoadState('networkidle');
  const saksnummer = hentSaksnummerFraUrl(page.url());
  const behandlingId = await sisteBehandlingId('FØRSTEGANG');

  await behandling.klikkBekreftOgFortsett();
  await behandling.velgYrkesaktiv();
  await behandling.velgYrkesaktivDirekteTil();
  await behandling.klikkBekreftOgFortsett({ waitForContent: page.getByRole('checkbox', { name: ARBEIDSGIVER }) });
  await behandling.velgArbeidsgiverOgFortsett(ARBEIDSGIVER);
  await behandling.waitForStepHeading(STEG.ANMODNING);

  if (trygdeavgift === 'toggle av') {
    await unntak.verifiserTrygdeavgiftValg('skjult');
  } else {
    await unntak.verifiserTrygdeavgiftValg('Nei');
    if (trygdeavgift.skalBetalesTilNav) {
      await unntak.velgTrygdeavgift(true);
      await unntak.verifiserTrygdeavgiftValg('Ja');
    }
  }

  await unntak.fyllUtBrevSkjema({
    artikkel: 'FO_883_2004_ART11_3A',
    begrunnelse: 'KORTVARIG_PERIODE_RETUR_NORSK_AG',
  });
  const forventetValg = trygdeavgift === 'toggle av' ? null : trygdeavgift.skalBetalesTilNav;
  const rinaSaksnummer = await sendBrevene(page, request, unntak, behandlingId, forventetValg);
  console.log(`✅ A001 sendt for ${saksnummer}, rinaSaksnummer=${rinaSaksnummer}`);

  return { ...sider, saksnummer, behandlingId, rinaSaksnummer };
}

/** Sender A001 og orienteringsbrev, og sjekker at valget om trygdeavgift er lagret. Returnerer RINA-saksnummeret. */
async function sendBrevene(
  page: Page,
  request: APIRequestContext,
  unntak: AnmodningUnntakPage,
  behandlingId: string,
  forventetValg: boolean | null
): Promise<string> {
  const docsBefore = await fetchStoredSedDocuments(request, 'A001');
  await runAndWaitForProcessInstances(page.request, () => unntak.klikkSendBrevene(), { timeoutSeconds: 60 });
  const a001 = await findNewRinaSedDocument(request, 'A001', docsBefore);
  await ventPåBehandlingStatus(behandlingId, 'ANMODNING_UNNTAK_SENDT');

  const lagretValg = await withDatabase(async (db) =>
    db.queryOne<{ SKAL_BEREGNE_TRYGDEAVGIFT: number | null }>(
      'SELECT skal_beregne_trygdeavgift FROM anmodningsperiode WHERE beh_resultat_id = :id',
      { id: behandlingId }
    )
  );
  const forventet = forventetValg === null ? null : forventetValg ? 1 : 0;
  expect(lagretValg?.SKAL_BEREGNE_TRYGDEAVGIFT ?? null, 'Lagret valg om trygdeavgift').toBe(forventet);
  return a001.caseId;
}

/** Svaret fra Danmark kommer på samme BUC. A011 er innvilgelse, A002 er delvis innvilgelse eller avslag. */
async function mottaSvar(
  request: APIRequestContext,
  anmodning: SendtAnmodning,
  beslutning: Beslutning,
  forventetStatus: string,
  delvisInnvilgetPeriode?: { fom: string; tom: string }
): Promise<void> {
  const resp = await new SedHelper(request).sendSed({
    sedType: beslutning === 'INNVILGELSE' ? 'A011' : 'A002',
    bucType: 'LA_BUC_01',
    rinaSaksnummer: anmodning.rinaSaksnummer,
    fnr: USER_ID_VALID,
    landkode: 'DK',
    svarAnmodningUnntak: { beslutning, begrunnelse: 'Svar fra utenlandsk myndighet', delvisInnvilgetPeriode },
  });
  expect(resp.success, `Svaret ble ikke sendt: ${resp.message}`).toBe(true);
  await ventPåBehandlingStatus(anmodning.behandlingId, forventetStatus);
  await waitForProcessInstances(request, 30);
}

/** Oppgaven er ikke tildelt noen når svaret kommer, så saksbehandler plukker saken på forsiden. */
async function åpneBehandling(page: Page, anmodning: SendtAnmodning): Promise<void> {
  await anmodning.hovedside.goto();
  await anmodning.hovedside.plukkSak({
    sakstype: 'EU/EØS-land',
    sakstema: 'Medlemskap og lovvalg',
    behandlingstema: 'Utsendt arbeidstaker / skip / direkte til artikkel 16',
  });
  expect(page.url(), 'Plukket feil behandling').toContain(`behandlingID=${anmodning.behandlingId}`);
}

/** Behandlingen åpnes på første steg, så saksbehandler går til svaret i steglisten. */
async function gåTilSvaret(page: Page, anmodning: SendtAnmodning): Promise<void> {
  await page.locator('.stegIkon').filter({ hasText: 'Svar på anmodning' }).click();
  await anmodning.behandling.waitForStepHeading(STEG.SVAR);
}

/** Åpner behandlingen og går fra «Svar på anmodning» via trygdeavgift til vedtakssteget. */
async function behandleSvarMedTrygdeavgift(page: Page, anmodning: SendtAnmodning, vedtakssteg: string): Promise<void> {
  const { behandling, unntak, trygdeavgift } = anmodning;
  await åpneBehandling(page, anmodning);
  await gåTilSvaret(page, anmodning);
  await unntak.verifiserValgtSvar(vedtakssteg === STEG.DELVIS_INNVILGELSE ? 'Delvis innvilgelse' : 'Innvilgelse');
  await behandling.klikkBekreftOgFortsett();

  await trygdeavgift.ventPåSideLastet();
  await trygdeavgift.velgSkattepliktig(false);
  await trygdeavgift.velgInntektskilde('ARBEIDSINNTEKT');
  await trygdeavgift.fyllInnBruttoinntektMedApiVent(BRUTTOINNTEKT);
  await trygdeavgift.klikkBekreftOgFortsett();

  await behandling.waitForStepHeading(vedtakssteg);
  await expect(page.locator('.menypanel').getByText('Fakturainformasjon', { exact: true }), 'Fakturainformasjon i menyen')
    .toHaveCount(1);
}

/** Vedtakssteget nås uten trygdeavgiftssteg, og menyen har ikke fakturainformasjon. */
async function verifiserUtenTrygdeavgift(page: Page): Promise<void> {
  await expect(page.locator('.stegIkon', { hasText: 'Trygdeavgift' }), 'Ingen trygdeavgiftssteg').toHaveCount(0);
  await expect(page.locator('.menypanel').getByText('Fakturainformasjon', { exact: true }), 'Ingen fakturainformasjon')
    .toHaveCount(0);
}

async function fattVedtak(page: Page, behandling: EuEosBehandlingPage, grunnForNyttVedtak?: string): Promise<void> {
  await page.locator('.stegFane--aktiv').getByRole('textbox', { name: 'Fritekstfelt til begrunnelse' }).fill(FRITEKST);
  if (grunnForNyttVedtak) {
    await behandling.velgGrunnForNyttVedtak(grunnForNyttVedtak);
  }
  await runAndWaitForProcessInstances(page.request, () => behandling.fattVedtak(), { timeoutSeconds: 60 });
}

/** Vedtaket er fattet, lovvalgsperioden er norsk og trygdeavgiften faktureres per kvartal i perioden fra svaret. */
async function verifiserVedtakOgFakturaserie(
  faktureringHelper: FaktureringHelper,
  behandlingId: string,
  forventet: { periode: { fom: string; tom: string }; antallKvartaler: number }
): Promise<string> {
  await verifiserBehandlingSluttilstand({
    behandlingId,
    forventetResultatType: 'FASTSATT_LOVVALGSLAND',
    forventetTrygdeavgiftType: 'FORELØPIG',
    forventetIverksettProsess: 'IVERKSETT_VEDTAK_EOS',
  });
  await verifiserNorskLovvalgsperiode(behandlingId, 'FO_883_2004_ART16_1', forventet.periode);

  const fakturaserieReferanse = await getFakturaserieReferanse(behandlingId);
  expect(fakturaserieReferanse, 'FAKTURASERIE_REFERANSE skal være satt på behandlingsresultatet').toBeTruthy();
  const serie = await faktureringHelper.hentFakturaserie(fakturaserieReferanse!);
  faktureringHelper.loggFakturaserie(serie);

  expect(serie.intervall, 'Fakturaserie skal ha intervall KVARTAL').toBe('KVARTAL');
  expect(serie.faktura, `Forventet ${forventet.antallKvartaler} fakturaer, én per kvartal`)
    .toHaveLength(forventet.antallKvartaler);
  for (const faktura of serie.faktura) {
    const sum = faktureringHelper.avrundBelop(faktura.fakturaLinje.reduce((s, l) => s + l.belop, 0));
    expect(sum, `Faktura ${faktura.periodeFra}→${faktura.periodeTil}`).toBe(FORVENTET_BELOP_PER_KVARTAL);
  }
  return fakturaserieReferanse!;
}

async function opprettOgÅpneNyVurdering(page: Page, anmodning: SendtAnmodning): Promise<string> {
  const { hovedside, opprettSak } = anmodning;
  await hovedside.goto();
  await hovedside.klikkOpprettNySak();
  await runAndWaitForProcessInstances(page.request, () =>
    opprettSak.opprettNyVurdering(USER_ID_VALID, AARSAK.SØKNAD, anmodning.saksnummer)
  );
  const nyVurderingId = await sisteBehandlingId('NY_VURDERING');
  await hovedside.goto();
  await hovedside.åpneBehandlingMedId(nyVurderingId);
  await page.waitForLoadState('networkidle');
  return nyVurderingId;
}

test.describe('EU/EØS anmodning om unntak art. 16.1 - forskuddsfakturering av trygdeavgift', () => {
  test.beforeEach(async ({ request }) => {
    await new UnleashHelper(request).enableFeature('melosys.artikkel_16.forskuddsfakturering');
  });

  test('Ja og innvilgelse: skal fakturere trygdeavgift per kvartal og kreditere ved annullering', async ({
    page,
    request,
  }) => {
    test.setTimeout(360000);
    const faktureringHelper = new FaktureringHelper(request);
    const period = TestPeriods.fullNextYearPeriod;

    const anmodning = await opprettSakOgSendAnmodning(page, request, { skalBetalesTilNav: true });
    await mottaSvar(request, anmodning, 'INNVILGELSE', 'SVAR_ANMODNING_MOTTATT');

    await behandleSvarMedTrygdeavgift(page, anmodning, STEG.INNVILGELSE);
    const offsetsFørVedtak = hentSluttOffsets(KAFKA_TOPICS.FAKTURA_BESTILT);
    await fattVedtak(page, anmodning.behandling);
    const fakturaserieReferanse = await verifiserVedtakOgFakturaserie(faktureringHelper, anmodning.behandlingId, {
      periode: { fom: period.start, tom: period.end },
      antallKvartaler: 4,
    });

    // Annulleres serien før fakturaene er sendt, blir den bare kansellert uten kreditering
    const bestillinger = await ventPåMeldinger<FakturaBestiltMelding>(KAFKA_TOPICS.FAKTURA_BESTILT, {
      fraOffsets: offsetsFørVedtak,
      antall: 4,
    });
    expect(bestillinger, 'Forventet én OEBS-melding per kvartal').toHaveLength(4);
    for (const melding of bestillinger) {
      expect(melding.fakturaserieReferanse).toBe(fakturaserieReferanse);
      expect(melding.fakturaLinjer[0].belop, melding.beskrivelse).toBe(FORVENTET_BELOP_PER_KVARTAL);
    }

    console.log('Oppretter ny vurdering og annullerer...');
    await opprettOgÅpneNyVurdering(page, anmodning);
    await runAndWaitForProcessInstances(page.request, () => new AnnulleringPage(page).annullerSak());

    const kjede = await faktureringHelper.ventPåKjedeSum([fakturaserieReferanse], 0);
    kjede.forEach((s) => faktureringHelper.loggFakturaserie(s));
    expect(faktureringHelper.avrundBelop(faktureringHelper.totalBelopKjede(kjede)), 'Kjeden skal summere til 0')
      .toBe(0);
  });

  test('Ja og delvis innvilgelse: skal fakturere bare kvartalene i perioden fra svaret', async ({ page, request }) => {
    test.setTimeout(240000);
    const år = TestPeriods.fullNextYearPeriod.start.split('.')[2];

    const anmodning = await opprettSakOgSendAnmodning(page, request, { skalBetalesTilNav: true });
    await mottaSvar(request, anmodning, 'DELVIS_INNVILGELSE', 'SVAR_ANMODNING_MOTTATT', {
      fom: `${år}-01-01`,
      tom: `${år}-06-30`,
    });

    await behandleSvarMedTrygdeavgift(page, anmodning, STEG.DELVIS_INNVILGELSE);
    await fattVedtak(page, anmodning.behandling);
    await verifiserVedtakOgFakturaserie(new FaktureringHelper(request), anmodning.behandlingId, {
      periode: { fom: `01.01.${år}`, tom: `30.06.${år}` },
      antallKvartaler: 2,
    });
  });

  for (const skalBetalesTilNav of [true, false]) {
    test(`${skalBetalesTilNav ? 'Ja' : 'Nei'} og avslag: skal gå rett til vedtak uten trygdeavgift`, async ({
      page,
      request,
    }) => {
      test.setTimeout(240000);
      const anmodning = await opprettSakOgSendAnmodning(page, request, { skalBetalesTilNav });
      await mottaSvar(request, anmodning, 'AVSLAG', 'SVAR_ANMODNING_MOTTATT');

      const { behandling } = anmodning;
      await åpneBehandling(page, anmodning);
      await gåTilSvaret(page, anmodning);
      await anmodning.unntak.verifiserValgtSvar('Avslag');
      await behandling.klikkBekreftOgFortsett();

      await behandling.waitForStepHeading(STEG.AVSLAG);
      await verifiserUtenTrygdeavgift(page);
      await fattVedtak(page, behandling);

      expect(await getFakturaserieReferanse(anmodning.behandlingId), 'Ingen fakturaserie ved avslag').toBeFalsy();
    });
  }

  test('Nei og delvis innvilgelse: skal gå rett til vedtak uten trygdeavgift og fakturaserie', async ({
    page,
    request,
  }) => {
    test.setTimeout(240000);
    const år = TestPeriods.fullNextYearPeriod.start.split('.')[2];

    const anmodning = await opprettSakOgSendAnmodning(page, request, { skalBetalesTilNav: false });
    await mottaSvar(request, anmodning, 'DELVIS_INNVILGELSE', 'SVAR_ANMODNING_MOTTATT', {
      fom: `${år}-01-01`,
      tom: `${år}-06-30`,
    });

    const { behandling } = anmodning;
    await åpneBehandling(page, anmodning);
    await gåTilSvaret(page, anmodning);
    await anmodning.unntak.verifiserValgtSvar('Delvis innvilgelse');
    await behandling.klikkBekreftOgFortsett();

    await behandling.waitForStepHeading(STEG.DELVIS_INNVILGELSE);
    await verifiserUtenTrygdeavgift(page);
    await fattVedtak(page, behandling);

    await verifiserBehandlingSluttilstand({
      behandlingId: anmodning.behandlingId,
      forventetResultatType: 'FASTSATT_LOVVALGSLAND',
      forventetIverksettProsess: 'IVERKSETT_VEDTAK_EOS',
    });
    await verifiserNorskLovvalgsperiode(anmodning.behandlingId, 'FO_883_2004_ART16_1', {
      fom: `01.01.${år}`,
      tom: `30.06.${år}`,
    });
    expect(await getFakturaserieReferanse(anmodning.behandlingId), 'Ingen fakturaserie når trygdeavgift er Nei')
      .toBeFalsy();
  });

  test('Nei og innvilgelse: skal fatte vedtak automatisk uten trygdeavgift', async ({ page, request }) => {
    test.setTimeout(240000);
    const anmodning = await opprettSakOgSendAnmodning(page, request, { skalBetalesTilNav: false });
    await mottaSvar(request, anmodning, 'INNVILGELSE', 'AVSLUTTET');

    await new SvarAnmodningUnntakAssertions(page).verifiserAutoVedtakVedInnvilgelse(request);
    expect(await getFakturaserieReferanse(anmodning.behandlingId), 'Ingen fakturaserie når trygdeavgift er Nei')
      .toBeFalsy();
  });

  test('toggle av: skal ikke vise valget, og innvilgelse gir automatisk vedtak', async ({ page, request }) => {
    test.setTimeout(240000);
    await new UnleashHelper(request).disableFeature('melosys.artikkel_16.forskuddsfakturering');

    const anmodning = await opprettSakOgSendAnmodning(page, request, 'toggle av');
    await mottaSvar(request, anmodning, 'INNVILGELSE', 'AVSLUTTET');

    await new SvarAnmodningUnntakAssertions(page).verifiserAutoVedtakVedInnvilgelse(request);
  });
});
