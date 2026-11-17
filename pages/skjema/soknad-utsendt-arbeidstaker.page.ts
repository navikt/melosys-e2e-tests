import { Page, expect } from '@playwright/test';
import {
  ddmmyyyy,
  fyllArbeidsstedForStatligArbeidsgiver,
  fyllUtsendingsperiodeOgLand,
  lagreOgFortsett,
  startSoknadViaIntroside,
  svarRadio,
} from './skjema-utils';

/**
 * Page Object for den digitale «Utsendt arbeidstaker»-søknaden i melosys-skjema-web,
 * variant DEG SELV (arbeidstaker fyller ut sin egen del).
 *
 * Selvstendig POM (utvider IKKE pages/shared/base.page.ts) fordi BasePage er koblet til
 * melosys-web/FormHelper. Bruker rolle-baserte selektorer (label/legend/knappetekst) sider
 * Aksel-komponentene genererer dynamiske id-er.
 *
 * Stegrekkefølge for DEG SELV-arbeidstaker (verifisert i live-flyt 2026-06-21):
 *   oversikt → skjema/start (bekreft) → utsendingsperiode-og-land → arbeidssituasjon
 *   → skatteforhold-og-inntekt → familiemedlemmer → tilleggsopplysninger → vedlegg
 *   → oppsummering → kvittering
 *
 * Statsansatt (statlig arbeidsgiver + arbeidsforhold i AAREG, MELOSYS-7694) som sender før
 * arbeidsgiveren, oppgir selv arbeidsstedet og svarer på lønn i skatteforhold-steget:
 *   utsendingsperiode-og-land → arbeidssituasjon → arbeidssted-i-utlandet
 *   → skatteforhold-og-inntekt → familiemedlemmer → tilleggsopplysninger → vedlegg → oppsummering
 *
 * Steg-metodene for arbeidssituasjon t.o.m. oppsummering deles med arbeidsgiver-varianten
 * (begge deler) — se soknad-arbeidsgiver.page.ts som komponerer denne POM-en for AT-stegene.
 */
export class SoknadUtsendtArbeidstakerPage {
  constructor(private page: Page) {}

  /**
   * Fra rollevalg-siden (/representasjon): velg DEG SELV, oppgi arbeidsgiver og start søknaden.
   * @returns søknads-id (UUID) fra URL-en.
   */
  async startSoknadSomDegSelv(arbeidsgiverOrgnr = '999999999'): Promise<string> {
    const page = this.page;
    await page.getByRole('link', { name: 'DEG SELV' }).click();
    await page.waitForURL(/\/oversikt/);

    // Har brukeren arbeidsforhold i Aa-registeret, vises de i en nedtrekksliste
    // (togglen melosys.skjema.arbeidsforhold-aareg). Arbeidsgivere utenfor listen
    // oppgis via «Annen arbeidsgiver», som viser org.nr.-feltet.
    const arbeidsforholdVelger = page.getByRole('combobox', { name: 'Velg arbeidsgiver', exact: true });
    const orgnrFelt = page.getByRole('textbox', { name: 'Arbeidsgivers organisasjonsnummer' });
    await expect(arbeidsforholdVelger.or(orgnrFelt)).toBeVisible();
    if (await arbeidsforholdVelger.isVisible()) {
      const aaregValg = arbeidsforholdVelger.locator('option', { hasText: `(${arbeidsgiverOrgnr})` });
      if ((await aaregValg.count()) > 0) {
        await arbeidsforholdVelger.selectOption(arbeidsgiverOrgnr);
        await startSoknadViaIntroside(page);
        return hentSkjemaIdFraUrl(page);
      }
      await arbeidsforholdVelger.selectOption({ label: 'Annen arbeidsgiver – oppgi organisasjonsnummer' });
    }

    // Arbeidsgiveren settes i skjemaet først når ereg-oppslaget har svart. Klikkes
    // «Start søknad» før det, viser oversikten en valideringsfeil og går ikke videre.
    // Oppslaget går mot nettet fordi siden er ny; et cache-treff ville gitt tidsavbrudd her.
    const eregSvar = page.waitForResponse(
      r => r.url().includes(`/api/ereg/organisasjon-med-juridisk-enhet/${arbeidsgiverOrgnr}`) && r.ok(),
      { timeout: 30000 },
    );
    await orgnrFelt.fill(arbeidsgiverOrgnr);
    const org = await (await eregSvar).json();
    await expect(page.locator('form').getByText(org.juridiskEnhet.navn, { exact: true })).toBeVisible();
    await startSoknadViaIntroside(page);
    return hentSkjemaIdFraUrl(page);
  }

  async fyllUtsendingsperiodeOgLand(land = 'Frankrike', aaregVarsel?: 'vises' | 'vises-ikke'): Promise<void> {
    await fyllUtsendingsperiodeOgLand(this.page, land, /\/arbeidssituasjon/, aaregVarsel);
  }

  async fyllArbeidssituasjon(): Promise<void> {
    await svarRadio(this.page, /lønnet arbeid i Norge/, 'Ja');
    await svarRadio(this.page, /selvstendig virksomhet eller arbeide for en annen/, 'Nei');
    await lagreOgFortsett(this.page, /\/skatteforhold-og-inntekt/);
  }

  /** Statsansatt: spørsmålet om lønnet arbeid før utsending vises ikke. */
  async fyllArbeidssituasjonSomStatsansatt(): Promise<void> {
    const page = this.page;
    await expect(page.getByRole('heading', { name: 'Arbeidssituasjon', level: 1 })).toBeVisible();
    await expect(page.getByRole('radiogroup', { name: /lønnet arbeid i Norge/ })).toHaveCount(0);
    await svarRadio(page, /selvstendig virksomhet eller arbeide for en annen/, 'Nei');
    await lagreOgFortsett(page, /\/arbeidssted-i-utlandet/);
  }

  /** Statsansatt som sender først: oppgir selv arbeidsstedet (du-form, kun på land). */
  async fyllArbeidsstedSomStatsansatt(): Promise<void> {
    await expect(
      this.page.getByRole('radiogroup', { name: 'Har du fast arbeidssted i dette landet, eller veksler det ofte?' })
    ).toBeVisible();
    await fyllArbeidsstedForStatligArbeidsgiver(this.page, /\/skatteforhold-og-inntekt/);
  }

  /**
   * Statsansatt som sender først: svarer på om arbeidsgiveren utbetaler all lønn, og får ikke
   * spørsmålene om inntektskilder og inntektstype.
   */
  async fyllSkatteforholdSomStatsansatt(): Promise<void> {
    const page = this.page;
    await svarRadio(page, /Utbetaler arbeidsgiveren din all lønn/, 'Ja');
    await svarRadio(page, /skattepliktig til Norge/, 'Ja');
    await expect(page.getByRole('checkbox', { name: 'Lønnsinntekt' })).toHaveCount(0);
    await svarRadio(page, /pengestøtte fra et annet EØS-land/, 'Nei');
    await lagreOgFortsett(page, /\/familiemedlemmer/);
  }

  async fyllSkatteforholdOgInntekt(): Promise<void> {
    const page = this.page;
    await svarRadio(page, /skattepliktig til Norge/, 'Ja');
    await page.getByRole('checkbox', { name: 'Norsk virksomhet' }).check();
    await page.getByRole('checkbox', { name: 'Lønnsinntekt' }).check();
    await svarRadio(page, /pengestøtte fra et annet EØS-land/, 'Nei');
    await lagreOgFortsett(page, /\/familiemedlemmer/);
  }

  async fyllFamiliemedlemmer(): Promise<void> {
    await svarRadio(this.page, /ektefelle, partner, samboer eller barn/, 'Nei');
    await lagreOgFortsett(this.page, /\/tilleggsopplysninger/);
  }

  async fyllTilleggsopplysninger(): Promise<void> {
    await svarRadio(this.page, /flere opplysninger til søknaden/, 'Nei');
    await lagreOgFortsett(this.page, /\/vedlegg/);
  }

  /**
   * Vedlegg-steget. Uten argument svarer den «Nei» (ingen vedlegg). Med en filsti svarer
   * den «Ja» og laster opp filen (deles av arbeidsgiver-varianten + T3 sin journalpost-assert).
   * @param filsti absolutt sti til en fil (PDF/JPG/PNG, maks 10 MB) — lastes opp via det
   *               skjulte file-input-feltet bak «Velg filer».
   */
  async fyllVedlegg(filsti?: string): Promise<void> {
    const page = this.page;
    if (filsti) {
      await svarRadio(page, /annen dokumentasjon/, 'Ja');
      await page.locator('input[type="file"]').setInputFiles(filsti);
      // Filnavnet vises som lenke med en gang, også mens opplastingen pågår. Først når
      // skjema-api har lagret vedlegget, peker lenken på /vedlegg/<id>/innhold, og da teller
      // steget det som lastet opp. Klikker vi «Lagre og fortsett» før det, viser steget
      // «Du må laste opp minst ett vedlegg» og blir stående (målt: lenken var synlig 13 ms
      // etter setInputFiles, opplastingen tok 57 ms).
      const filnavn = filsti.split('/').pop()!;
      await expect(page.getByRole('link', { name: filnavn })).toHaveAttribute(
        'href',
        /\/vedlegg\/[^/]+\/innhold$/,
        { timeout: 15000 },
      );
    } else {
      await svarRadio(page, /annen dokumentasjon/, 'Nei');
    }
    await lagreOgFortsett(page, /\/oppsummering/);
  }

  /**
   * Send inn fra oppsummeringssiden og returner referansenummeret fra kvitteringen.
   */
  async sendInnOgHentReferanse(): Promise<string> {
    const page = this.page;
    await expect(page.getByRole('heading', { name: 'Oppsummering' })).toBeVisible();
    await page.getByRole('button', { name: 'Send søknad' }).click();

    await page.waitForURL(/\/kvittering/);
    await expect(page.getByRole('heading', { name: 'Takk!' })).toBeVisible();

    const kvitteringstekst = await page
      .getByText(/Vi har mottatt din søknad med referanse/)
      .innerText();
    // Feil HER hvis kvitteringsteksten ikke inneholder en referanse — tom streng ville ellers
    // smyge forbi T1-assertionen som en forvirrende regex-mismatch på '' i stedet for her.
    const referanse = kvitteringstekst.match(/referanse\s+([A-Z0-9]+)/)?.[1];
    expect(referanse, `Fant ikke referansenummer i kvitteringen: "${kvitteringstekst}"`).toBeTruthy();
    return referanse!;
  }

  /**
   * Fyll ut hele DEG SELV-flyten og send inn.
   * @returns søknads-id (UUID, korrelerer mot SKJEMA_SAK_MAPPING i melosys-api) og referansenummeret.
   */
  async fyllUtOgSendInnKomplettSoknad(
    arbeidsgiverOrgnr = '999999999',
    land = 'Frankrike',
    vedleggFilsti?: string
  ): Promise<{ skjemaId: string; referanse: string }> {
    const skjemaId = await this.startSoknadSomDegSelv(arbeidsgiverOrgnr);
    await this.fyllUtsendingsperiodeOgLand(land);
    await this.fyllArbeidssituasjon();
    await this.fyllSkatteforholdOgInntekt();
    await this.fyllFamiliemedlemmer();
    await this.fyllTilleggsopplysninger();
    await this.fyllVedlegg(vedleggFilsti);
    const referanse = await this.sendInnOgHentReferanse();
    return { skjemaId, referanse };
  }

  /**
   * Fyll ut og send inn arbeidstakers del som statsansatt før arbeidsgiveren har sendt sin del.
   * Krever en arbeidstaker med arbeidsforhold i AAREG hos den statlige arbeidsgiveren
   * (JUNIOR 77777777777 hos 666666666 i mocken), så AAREG-varselet skal ikke vises.
   */
  async fyllUtOgSendInnSomStatsansatt(
    arbeidsgiverOrgnr: string,
    land: string
  ): Promise<{ skjemaId: string; referanse: string }> {
    const skjemaId = await this.startSoknadSomDegSelv(arbeidsgiverOrgnr);
    await this.fyllUtsendingsperiodeOgLand(land, 'vises-ikke');
    await this.fyllArbeidssituasjonSomStatsansatt();
    await this.fyllArbeidsstedSomStatsansatt();
    await this.fyllSkatteforholdSomStatsansatt();
    await this.fyllFamiliemedlemmer();
    await this.fyllTilleggsopplysninger();
    await this.fyllVedlegg();
    const referanse = await this.sendInnOgHentReferanse();
    return { skjemaId, referanse };
  }
}

/**
 * Hent søknads-id-en (UUID) ut av URL-en på første skjema-steg. Feil med en presis melding hvis
 * URL-formen har endret seg — ellers bæres en tom id videre til SKJEMA_SAK_MAPPING-oppslaget i T2
 * og gir en misvisende «Kafka-mottak feilet»-timeout 45s senere.
 */
export function hentSkjemaIdFraUrl(page: Page): string {
  const skjemaId = page.url().match(/\/skjema\/([0-9a-f-]{36})\//i)?.[1];
  expect(skjemaId, `Fant ikke søknads-id (UUID) i URL-en: ${page.url()}`).toBeTruthy();
  return skjemaId!;
}

export { ddmmyyyy };
