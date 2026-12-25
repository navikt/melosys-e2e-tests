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
  KafkaOffsets,
  FakturaBestiltMelding,
  hentSluttOffsets,
  ventPåMeldinger,
} from '../../helpers/kafka-helper';
import { hentSaksnummerFraUrl } from '../../helpers/url-helper';

const BRUTTOINNTEKT = '50000';
const ANTALL_KVARTALER = 4;
const FORVENTET_BELOP_PER_KVARTAL = 11400;
const FORVENTET_TOTAL_BELOP = FORVENTET_BELOP_PER_KVARTAL * ANTALL_KVARTALER;
const ARBEIDSGIVER = 'Ståles Stål AS';
const BESTEMMELSE = 'AUS_ART9_2';

async function hentSisteBehandlingId(behandlingstype: 'FØRSTEGANG' | 'NY_VURDERING'): Promise<string> {
  return withDatabase(async (db) => {
    const rad = await db.queryOne<{ ID: number }>(
      'SELECT ID FROM BEHANDLING WHERE BEH_TYPE = :type ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY',
      { type: behandlingstype }
    );
    expect(rad, `Forventet en ${behandlingstype}-behandling i DB`).not.toBeNull();
    return String(rad!.ID);
  });
}

async function verifiserFakturaserie(
  faktureringHelper: FaktureringHelper,
  behandlingId: string
): Promise<string> {
  const fakturaserieReferanse = await getFakturaserieReferanse(behandlingId);
  expect(fakturaserieReferanse, 'FAKTURASERIE_REFERANSE skal være satt på behandlingsresultatet').toBeTruthy();

  const serie = await faktureringHelper.hentFakturaserie(fakturaserieReferanse!);
  faktureringHelper.loggFakturaserie(serie);

  expect(serie.intervall, 'Fakturaserie skal ha intervall KVARTAL').toBe('KVARTAL');
  expect(serie.faktura, `Forventet ${ANTALL_KVARTALER} fakturaer, én per kvartal`).toHaveLength(ANTALL_KVARTALER);
  for (const faktura of serie.faktura) {
    const sum = faktureringHelper.avrundBelop(faktura.fakturaLinje.reduce((s, l) => s + l.belop, 0));
    expect(sum, `Faktura ${faktura.periodeFra}→${faktura.periodeTil}`).toBe(FORVENTET_BELOP_PER_KVARTAL);
  }
  expect(faktureringHelper.avrundBelop(faktureringHelper.totalBelop(serie)), 'Total trygdeavgift').toBe(
    FORVENTET_TOTAL_BELOP
  );
  return fakturaserieReferanse!;
}

async function verifiserFakturaBestiltPåKafka(
  fraOffsets: KafkaOffsets,
  fakturaserieReferanse: string,
  periodeStart: string
): Promise<void> {
  const bestillinger = await ventPåMeldinger<FakturaBestiltMelding>(KAFKA_TOPICS.FAKTURA_BESTILT, {
    fraOffsets,
    antall: ANTALL_KVARTALER,
  });
  expect(bestillinger, 'Forventet én OEBS-melding per kvartal').toHaveLength(ANTALL_KVARTALER);
  const år = periodeStart.split('.')[2];
  for (const [indeks, melding] of [...bestillinger]
    .sort((a, b) => a.beskrivelse.localeCompare(b.beskrivelse))
    .entries()) {
    expect(melding.beskrivelse).toMatch(new RegExp(`Trygdeavgift ${indeks + 1}\\. kvartal ${år}`));
    expect(melding.fakturaserieReferanse).toBe(fakturaserieReferanse);
    expect(melding.fodselsnummer).toBe(USER_ID_VALID);
    expect(melding.fakturaLinjer, `${melding.beskrivelse} skal ha én linje`).toHaveLength(1);
    expect(melding.fakturaLinjer[0].belop, melding.beskrivelse).toBe(FORVENTET_BELOP_PER_KVARTAL);
  }
}

async function verifiserKreditering(
  faktureringHelper: FaktureringHelper,
  fakturaserieReferanse: string,
  fraOffsets: KafkaOffsets
): Promise<void> {
  const kjede = await faktureringHelper.ventPåKjedeSum([fakturaserieReferanse], 0);
  kjede.forEach((s) => faktureringHelper.loggFakturaserie(s));

  const krediteringslinjer = kjede
    .filter((s) => s.fakturaserieReferanse !== fakturaserieReferanse)
    .flatMap((s) => s.faktura.flatMap((f) => f.fakturaLinje));
  expect(krediteringslinjer, 'Forventet én krediteringslinje for hele året').toHaveLength(1);
  expect(krediteringslinjer[0].beskrivelse).toMatch(/(Kreditering|Tilbakebetaling) for periode/);
  expect(faktureringHelper.avrundBelop(krediteringslinjer[0].belop), 'Kreditering av hele året').toBe(
    -FORVENTET_TOTAL_BELOP
  );
  expect(faktureringHelper.avrundBelop(faktureringHelper.totalBelopKjede(kjede)), 'Kjeden skal summere til 0').toBe(0);

  const krediteringer = await ventPåMeldinger<FakturaBestiltMelding>(KAFKA_TOPICS.FAKTURA_BESTILT, {
    fraOffsets,
    antall: 1,
  });
  expect(krediteringer, 'Forventet én krediteringsmelding til OEBS').toHaveLength(1);
  expect(krediteringer[0].fodselsnummer).toBe(USER_ID_VALID);
  expect(krediteringer[0].fakturaLinjer).toHaveLength(1);
  expect(krediteringer[0].fakturaLinjer[0].belop, 'Kreditering av hele året til OEBS').toBe(-FORVENTET_TOTAL_BELOP);
}

test.describe('Trygdeavtale - forskuddsfakturering av trygdeavgift', () => {
  test.beforeEach(async ({ request }) => {
    await new UnleashHelper(request).enableFeature('melosys.avtaleland.forskuddsfakturering');
  });

  test('skal fakturere trygdeavgift per kvartal og kreditere ved annullering (Australia)', async ({
    page,
    request,
  }) => {
    test.setTimeout(300_000);
    await new AuthHelper(page).login();

    const hovedside = new HovedsidePage(page);
    const opprettSak = new OpprettNySakPage(page);
    const behandling = new TrygdeavtaleBehandlingPage(page);
    const trygdeavgift = new TrygdeavgiftPage(page);
    const arbeidssted = new TrygdeavtaleArbeidsstedPage(page);
    const annullering = new AnnulleringPage(page);
    const faktureringHelper = new FaktureringHelper(request);
    const periode = TestPeriods.fullNextYearPeriod;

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

    await hovedside.goto();
    await hovedside.åpneBehandling(new RegExp(USER_ID_VALID));
    await page.waitForLoadState('networkidle');
    const saksnummer = hentSaksnummerFraUrl(page.url());

    await behandling.fyllUtPeriodeOgLand(periode.start, periode.end, 'AU');
    await behandling.velgArbeidsgiverOgFortsett(ARBEIDSGIVER);
    await behandling.innvilgeOgVelgBestemmelse(BESTEMMELSE);

    await trygdeavgift.ventPåSideLastet();
    await trygdeavgift.velgSkattepliktig(false);
    await trygdeavgift.velgInntektskilde('ARBEIDSINNTEKT');
    await trygdeavgift.fyllInnBruttoinntektMedApiVent(BRUTTOINNTEKT);
    await trygdeavgift.klikkBekreftOgFortsett();

    await arbeidssted.klikkBekreftOgFortsettHvisVises();

    await expect(
      page.locator('.menypanel').getByText('Fakturainformasjon', { exact: true }),
      'Fakturainformasjon i menyen'
    ).toHaveCount(1);

    const offsetsFørVedtak = hentSluttOffsets(KAFKA_TOPICS.FAKTURA_BESTILT);
    await runAndWaitForProcessInstances(
      page.request,
      () => arbeidssted.fyllUtArbeidsstedOgFattVedtak('Test'),
      { timeoutSeconds: 60 }
    );

    const behandlingId = await hentSisteBehandlingId('FØRSTEGANG');
    await verifiserBehandlingSluttilstand({
      behandlingId,
      forventetResultatType: 'FASTSATT_LOVVALGSLAND',
      forventetTrygdeavgiftType: 'FORELØPIG',
      forventetIverksettProsess: 'IVERKSETT_VEDTAK_TRYGDEAVTALE',
    });
    await verifiserNorskLovvalgsperiode(
      behandlingId,
      BESTEMMELSE,
      { fom: periode.start, tom: periode.end },
      'FULL_DEKNING_FTRL'
    );

    const fakturaserieReferanse = await verifiserFakturaserie(faktureringHelper, behandlingId);
    await verifiserFakturaBestiltPåKafka(offsetsFørVedtak, fakturaserieReferanse, periode.start);

    await hovedside.klikkOpprettNySak();
    await runAndWaitForProcessInstances(page.request, () =>
      opprettSak.opprettNyVurdering(USER_ID_VALID, AARSAK.SØKNAD, saksnummer)
    );
    const nyVurderingId = await hentSisteBehandlingId('NY_VURDERING');
    await hovedside.goto();
    await hovedside.åpneBehandlingMedId(nyVurderingId);
    await page.waitForLoadState('networkidle');

    const offsetsFørAnnullering = hentSluttOffsets(KAFKA_TOPICS.FAKTURA_BESTILT);
    await runAndWaitForProcessInstances(page.request, () => annullering.annullerSak());

    await verifiserKreditering(faktureringHelper, fakturaserieReferanse, offsetsFørAnnullering);
  });
});
