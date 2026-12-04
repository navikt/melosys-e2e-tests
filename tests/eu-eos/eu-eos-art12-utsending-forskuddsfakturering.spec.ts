import { test, expect } from '../../fixtures';
import { Page } from '@playwright/test';
import { AuthHelper } from '../../helpers/auth-helper';
import { UnleashHelper } from '../../helpers/unleash-helper';
import { HovedsidePage } from '../../pages/hovedside.page';
import { OpprettNySakPage } from '../../pages/opprett-ny-sak/opprett-ny-sak.page';
import { EuEosBehandlingPage } from '../../pages/behandling/eu-eos-behandling.page';
import { TrygdeavgiftPage } from '../../pages/trygdeavgift/trygdeavgift.page';
import { AnnulleringPage } from '../../pages/behandling/annullering.page';
import {
  USER_ID_VALID,
  SAKSTYPER,
  SAKSTEMA,
  BEHANDLINGSTEMA,
  AARSAK,
  EU_EOS_LAND,
  EU_EOS_LOVVALG,
} from '../../pages/shared/constants';
import { TestPeriods } from '../../helpers/date-helper';
import { runAndWaitForProcessInstances } from '../../helpers/api-helper';
import { verifiserBehandlingSluttilstand } from '../../pages/shared/behandling-sluttilstand.assertions';
import { verifiserNorskLovvalgsperiode } from '../../pages/shared/lovvalgsperiode.assertions';
import { getFakturaserieReferanse, withDatabase } from '../../helpers/db-helper';
import { FaktureringHelper } from '../../helpers/fakturering-helper';
import { KAFKA_TOPICS, FakturaBestiltMelding, hentSluttOffsets, ventPåMeldinger } from '../../helpers/kafka-helper';
import { hentSaksnummerFraUrl } from '../../helpers/url-helper';

/**
 * EØS utsendt arbeidstaker og selvstendig næringsdrivende, artikkel 12 – forskuddsfakturering av trygdeavgift
 * (MELOSYS-8426)
 *
 * Med toggle melosys.artikkel_12.forskuddsfakturering på (av som standard, slås på i beforeEach) får innvilgelse
 * etter artikkel 12.1 og 12.2, og etter konvensjonen med Storbritannia art. 14.1 og 14.2, periode- og
 * trygdeavgiftssteg før vedtakssteget, og vedtaket fører til forskuddsfakturering:
 *   Saksopprettelse (EU_EOS / MEDLEMSKAP_LOVVALG / UTSENDT_ARBEIDSTAKER eller UTSENDT_SELVSTENDIG)
 *     → Inngang → Yrkessituasjon → Virksomhet → Yrkesaktivitet
 *     → Forutg. medl. og Vesentlig virksomhet (arbeidstaker) eller Drift i Norge (næringsdrivende)
 *     → Vurdering arbeidstaker / næringsdrivende (innvilg)
 *     → Lovvalgsbestemmelse og -periode (bestemmelsen vises som tekst, perioden kan forkortes)
 *     → Trygdeavgift (ikke skattepliktig, arbeidsinntekt 50 000/md)
 *     → Vedtak (lovvalgsperioden vises ikke)
 *     → Fakturaserie: KVARTAL, 11 400 per kvartal (3 × 3 800, sats 7,6 %)
 *
 * Hele kjeden (OEBS-meldinger, ny vurdering og annullering med kreditering) testes for 12.1.
 * De andre bestemmelsene testes fram til fakturaserien. Ved anmodning om unntak er flyten uendret.
 *
 * Perioden er hele NESTE år: da blir det én faktura per kvartal uansett kjøredato.
 */
const BRUTTOINNTEKT = '50000';
const FORVENTET_BELOP_PER_KVARTAL = 11400;
const ARBEIDSGIVER = 'Ståles Stål AS';
const PERIODESTEG = 'Lovvalgsbestemmelse og -periode';

interface Sider {
  hovedside: HovedsidePage;
  opprettSak: OpprettNySakPage;
  behandling: EuEosBehandlingPage;
  trygdeavgift: TrygdeavgiftPage;
}

interface Utsending {
  behandlingstema: string;
  /** Behandlingen i oversikten, etter fødselsnummeret */
  behandlingslenke: string;
  vurderingssteg: string;
  /** Stegene fra og med Inngang til og med vurderingen av artikkel 12 */
  steg: (string | RegExp)[];
  /** Fra Yrkesaktivitet til vurderingen av artikkel 12 */
  tilVurdering: (behandling: EuEosBehandlingPage) => Promise<void>;
}

const ARBEIDSTAKER: Utsending = {
  behandlingstema: BEHANDLINGSTEMA.UTSENDT_ARBEIDSTAKER,
  behandlingslenke: 'Utsendt arbeidstaker',
  vurderingssteg: 'Vurdering arbeidstaker',
  steg: [
    'Inngang',
    /Yrkes.?situasjon/,
    'Virksomhet',
    /Yrkes.?aktivitet/,
    'Forutg. medl.',
    'Vesentlig virksomhet',
    'Vurdering arbeidstaker',
  ],
  tilVurdering: async (behandling) => {
    await behandling.velgArbeidstype(true);
    await behandling.svarJaOgFortsett(); // Forutgående medlemskap
    await behandling.svarJaOgFortsett(); // Vesentlig virksomhet i Norge
  },
};

const NÆRINGSDRIVENDE: Utsending = {
  behandlingstema: BEHANDLINGSTEMA.UTSENDT_SELVSTENDIG,
  behandlingslenke: 'Utsendt selvstendig',
  vurderingssteg: 'Vurdering næringsdrivende',
  steg: ['Inngang', /Yrkes.?situasjon/, 'Virksomhet', /Yrkes.?aktivitet/, 'Drift i Norge', 'Vurdering næringsdrivende'],
  tilVurdering: async (behandling) => {
    await behandling.velgSelvstendigNæringsvirksomhet();
    await behandling.klikkBekreftOgFortsett();
    await behandling.svarJaOgFortsett(); // Driver vanligvis virksomhet i Norge
  },
};

async function opprettSakOgGåTilVurdering(page: Page, utsending: Utsending, land: string) {
  await new AuthHelper(page).login();
  const sider: Sider = {
    hovedside: new HovedsidePage(page),
    opprettSak: new OpprettNySakPage(page),
    behandling: new EuEosBehandlingPage(page),
    trygdeavgift: new TrygdeavgiftPage(page),
  };
  const { hovedside, opprettSak, behandling } = sider;
  const period = TestPeriods.fullNextYearPeriod;

  await hovedside.gotoOgOpprettNySak();
  await opprettSak.fyllInnBrukerID(USER_ID_VALID);
  await opprettSak.velgOpprettNySak();
  await opprettSak.velgSakstype(SAKSTYPER.EU_EOS);
  await opprettSak.velgSakstema(SAKSTEMA.MEDLEMSKAP_LOVVALG);
  await opprettSak.velgBehandlingstema(utsending.behandlingstema);
  await behandling.fyllInnFraTilDato(period.start, period.end);
  await behandling.velgLand(land);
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
  await hovedside.åpneBehandling(new RegExp(`${USER_ID_VALID}.*${utsending.behandlingslenke}`));
  await page.waitForLoadState('networkidle');
  const saksnummer = hentSaksnummerFraUrl(page.url());

  await behandling.klikkBekreftOgFortsett();
  await behandling.velgYrkesaktiv();
  await behandling.klikkBekreftOgFortsett({ waitForContent: page.getByRole('checkbox', { name: ARBEIDSGIVER }) });
  await behandling.velgArbeidsgiverOgFortsett(ARBEIDSGIVER);
  await utsending.tilVurdering(behandling);
  await behandling.waitForStepHeading(utsending.vurderingssteg);

  return { ...sider, saksnummer };
}

/**
 * Periodesteget viser bestemmelsen fra vurderingen. Trygdeavgift legges inn, og vedtaket fattes uten at
 * vedtakssteget viser perioden.
 */
async function fullførMedPeriodeOgTrygdeavgift(
  page: Page,
  sider: Sider,
  utsending: Utsending,
  valg: { bestemmelse: string; sluttdato?: string; mottakerinstitusjon: boolean }
): Promise<string> {
  const { behandling, trygdeavgift } = sider;
  const aktivtSteg = page.locator('.stegFane--aktiv');

  await behandling.waitForStepHeading(PERIODESTEG);
  await expect(aktivtSteg.getByText(valg.bestemmelse, { exact: true }), 'Periodesteget skal vise bestemmelsen')
    .toBeVisible();
  await expect(aktivtSteg.getByRole('radio'), 'Bestemmelsen skal ikke kunne endres i periodesteget').toHaveCount(0);
  if (valg.sluttdato) {
    await behandling.forkortLovvalgsperiode(valg.sluttdato);
  }
  await behandling.klikkBekreftOgFortsett();

  await trygdeavgift.ventPåSideLastet();
  await trygdeavgift.velgSkattepliktig(false);
  await trygdeavgift.velgInntektskilde('ARBEIDSINNTEKT');
  await trygdeavgift.fyllInnBruttoinntektMedApiVent(BRUTTOINNTEKT);
  await trygdeavgift.klikkBekreftOgFortsett();

  await behandling.waitForStepHeading('Omfattet av norsk trygdelovgivning');
  await expect(page.locator('.stegIkon'), 'Periode- og trygdeavgiftssteg før vedtak').toHaveText([
    ...utsending.steg,
    'Periode',
    'Trygdeavgift',
    'Vedtak',
  ]);
  await expect(aktivtSteg.getByText('Lovvalgsperiode', { exact: true }), 'Vedtakssteget skal ikke vise perioden')
    .toHaveCount(0);
  await expect(page.locator('.menypanel').getByText('Fakturainformasjon', { exact: true }), 'Fakturainformasjon i menyen')
    .toHaveCount(1);

  // Storbritannia har ingen mottakerinstitusjon i mocken, og da vises ikke nedtrekkslisten
  if (valg.mottakerinstitusjon) {
    await behandling.velgMottakerInstitusjon();
  }
  await runAndWaitForProcessInstances(page.request, () => behandling.fattVedtak(), { timeoutSeconds: 60 });

  return withDatabase(async (db) => {
    const rad = await db.queryOne<{ ID: number }>(
      "SELECT ID FROM BEHANDLING WHERE BEH_TYPE = 'FØRSTEGANG' ORDER BY ID DESC FETCH FIRST 1 ROWS ONLY",
      {}
    );
    expect(rad, 'Forventet en FØRSTEGANG-behandling i DB').not.toBeNull();
    return String(rad!.ID);
  });
}

/** Vedtaket er fattet, lovvalgsperioden er norsk og trygdeavgiften faktureres per kvartal i lovvalgsperioden. */
async function verifiserVedtakOgFakturaserie(
  faktureringHelper: FaktureringHelper,
  behandlingId: string,
  forventet: { kode: string; periode: { fom: string; tom: string }; antallKvartaler: number }
): Promise<string> {
  await verifiserBehandlingSluttilstand({
    behandlingId,
    forventetResultatType: 'FASTSATT_LOVVALGSLAND',
    forventetTrygdeavgiftType: 'FORELØPIG',
    forventetIverksettProsess: 'IVERKSETT_VEDTAK_EOS',
  });
  await verifiserNorskLovvalgsperiode(behandlingId, forventet.kode, forventet.periode);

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
  expect(faktureringHelper.avrundBelop(faktureringHelper.totalBelop(serie)), 'Total trygdeavgift')
    .toBe(FORVENTET_BELOP_PER_KVARTAL * forventet.antallKvartaler);
  return fakturaserieReferanse!;
}

test.describe('EØS utsending art.12 - forskuddsfakturering av trygdeavgift', () => {
  test.beforeEach(async ({ request }) => {
    await new UnleashHelper(request).enableFeature('melosys.artikkel_12.forskuddsfakturering');
  });

  test('12.1: skal fakturere trygdeavgift per kvartal og kreditere ved annullering', async ({ page, request }) => {
    test.setTimeout(300000);
    const faktureringHelper = new FaktureringHelper(request);
    const annullering = new AnnulleringPage(page);
    const period = TestPeriods.fullNextYearPeriod;
    const antallKvartaler = 4;
    const totalt = FORVENTET_BELOP_PER_KVARTAL * antallKvartaler;

    const sider = await opprettSakOgGåTilVurdering(page, ARBEIDSTAKER, EU_EOS_LAND.DANMARK);
    const { hovedside, opprettSak, behandling, saksnummer } = sider;
    await behandling.innvilgeSøknad();
    await behandling.klikkBekreftOgFortsett();

    const offsetsFørVedtak = hentSluttOffsets(KAFKA_TOPICS.FAKTURA_BESTILT);
    const behandlingId = await fullførMedPeriodeOgTrygdeavgift(page, sider, ARBEIDSTAKER, {
      bestemmelse: EU_EOS_LOVVALG.ART_12_1,
      mottakerinstitusjon: true,
    });
    const fakturaserieReferanse = await verifiserVedtakOgFakturaserie(faktureringHelper, behandlingId, {
      kode: 'FO_883_2004_ART12_1',
      periode: { fom: period.start, tom: period.end },
      antallKvartaler,
    });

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

    const kjede = await faktureringHelper.ventPåKjedeSum([fakturaserieReferanse], 0);
    kjede.forEach((s) => faktureringHelper.loggFakturaserie(s));
    const krediteringslinjer = kjede
      .filter((s) => s.fakturaserieReferanse !== fakturaserieReferanse)
      .flatMap((s) => s.faktura.flatMap((f) => f.fakturaLinje));
    expect(krediteringslinjer, 'Forventet én krediteringslinje for hele året').toHaveLength(1);
    expect(krediteringslinjer[0].beskrivelse).toMatch(/(Kreditering|Tilbakebetaling) for periode/);
    expect(faktureringHelper.avrundBelop(krediteringslinjer[0].belop), 'Kreditering av hele året').toBe(-totalt);
    expect(faktureringHelper.avrundBelop(faktureringHelper.totalBelopKjede(kjede)), 'Kjeden skal summere til 0')
      .toBe(0);

    const krediteringer = await ventPåMeldinger<FakturaBestiltMelding>(KAFKA_TOPICS.FAKTURA_BESTILT, {
      fraOffsets: offsetsFørAnnullering,
      antall: 1,
    });
    expect(krediteringer, 'Forventet én krediteringsmelding til OEBS').toHaveLength(1);
    expect(krediteringer[0].fodselsnummer).toBe(USER_ID_VALID);
    expect(krediteringer[0].fakturaLinjer).toHaveLength(1);
    expect(krediteringer[0].fakturaLinjer[0].belop, 'Kreditering av hele året til OEBS').toBe(-totalt);
  });

  test('12.1 kortere periode: skal lagre den forkortede perioden og fakturere bare kvartalene i den', async ({
    page,
    request,
  }) => {
    test.setTimeout(240000);
    const period = TestPeriods.fullNextYearPeriod;
    const sluttdato = `30.06.${period.start.split('.')[2]}`;

    const sider = await opprettSakOgGåTilVurdering(page, ARBEIDSTAKER, EU_EOS_LAND.DANMARK);
    await sider.behandling.innvilgeSøknad();
    await sider.behandling.klikkBekreftOgFortsett();
    const behandlingId = await fullførMedPeriodeOgTrygdeavgift(page, sider, ARBEIDSTAKER, {
      bestemmelse: EU_EOS_LOVVALG.ART_12_1,
      sluttdato,
      mottakerinstitusjon: true,
    });
    await verifiserVedtakOgFakturaserie(new FaktureringHelper(request), behandlingId, {
      kode: 'FO_883_2004_ART12_1',
      periode: { fom: period.start, tom: sluttdato },
      antallKvartaler: 2,
    });
  });

  const flyter: {
    navn: string;
    utsending: Utsending;
    land: string;
    bestemmelse: string;
    kode: string;
    /** Bestemmelsen velges bare når Storbritannia er arbeidsland */
    velgBestemmelse: boolean;
  }[] = [
    {
      navn: '12.2 selvstendig næringsdrivende',
      utsending: NÆRINGSDRIVENDE,
      land: EU_EOS_LAND.DANMARK,
      bestemmelse: EU_EOS_LOVVALG.ART_12_2,
      kode: 'FO_883_2004_ART12_2',
      velgBestemmelse: false,
    },
    {
      navn: 'Storbritannia-konvensjonen art. 14.1 arbeidstaker',
      utsending: ARBEIDSTAKER,
      land: EU_EOS_LAND.STORBRITANNIA,
      bestemmelse: EU_EOS_LOVVALG.KONV_STORBRITANNIA_ART_14_1,
      kode: 'KONV_EFTA_STORBRITANNIA_ART14_1',
      velgBestemmelse: true,
    },
    {
      navn: 'Storbritannia-konvensjonen art. 14.2 selvstendig næringsdrivende',
      utsending: NÆRINGSDRIVENDE,
      land: EU_EOS_LAND.STORBRITANNIA,
      bestemmelse: EU_EOS_LOVVALG.KONV_STORBRITANNIA_ART_14_2,
      kode: 'KONV_EFTA_STORBRITANNIA_ART14_2',
      velgBestemmelse: true,
    },
  ];

  for (const flyt of flyter) {
    test(`${flyt.navn}: skal gi periode- og trygdeavgiftssteg og fakturere per kvartal`, async ({ page, request }) => {
      test.setTimeout(240000);
      const period = TestPeriods.fullNextYearPeriod;

      const sider = await opprettSakOgGåTilVurdering(page, flyt.utsending, flyt.land);
      await sider.behandling.innvilgeSøknad();
      if (flyt.velgBestemmelse) {
        await sider.behandling.velgBestemmelse(flyt.bestemmelse);
      }
      await sider.behandling.klikkBekreftOgFortsett();
      const behandlingId = await fullførMedPeriodeOgTrygdeavgift(page, sider, flyt.utsending, {
        bestemmelse: flyt.bestemmelse,
        mottakerinstitusjon: flyt.land !== EU_EOS_LAND.STORBRITANNIA,
      });
      await verifiserVedtakOgFakturaserie(new FaktureringHelper(request), behandlingId, {
        kode: flyt.kode,
        periode: { fom: period.start, tom: period.end },
        antallKvartaler: 4,
      });
    });
  }

  test('anmodning om unntak: skal gå til artikkel 16 uten periode- og trygdeavgiftssteg', async ({ page }) => {
    test.setTimeout(180000);
    const { behandling } = await opprettSakOgGåTilVurdering(page, ARBEIDSTAKER, EU_EOS_LAND.DANMARK);
    await behandling.velgNeiVilVurdere();
    await behandling.leggTilBegrunnelseForVurdering('Erstatter en annen utsendt person, samlet periode over 24 md.');
    await behandling.klikkBekreftOgFortsett();

    await behandling.waitForStepHeading('Anmodning om unntak');
    await expect(page.locator('.stegIkon'), 'Anmodning om unntak skal ikke ha periode- og trygdeavgiftssteg')
      .toHaveText([...ARBEIDSTAKER.steg, 'Anmodning om unntak']);
    await expect(page.getByText('Fakturainformasjon', { exact: true }), 'Ingen fakturainformasjon ved anmodning')
      .toHaveCount(0);
  });
});
