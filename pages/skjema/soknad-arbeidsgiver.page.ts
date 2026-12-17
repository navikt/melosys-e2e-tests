import { Page, expect } from '@playwright/test';
import {
  SoknadUtsendtArbeidstakerPage,
  hentSkjemaIdFraUrl,
} from './soknad-utsendt-arbeidstaker.page';
import {
  fyllArbeidsstedForStatligArbeidsgiver,
  fyllUtsendingsperiodeOgLand,
  lagreOgFortsett,
  startSoknadViaIntroside,
  svarRadio,
} from './skjema-utils';

/**
 * Opplysninger om foretakets samlede virksomhet (MELOSYS-8251). Kreves når arbeidsgiveren har
 * færre enn 20 ansatte i Enhetsregisteret eller er et bemannings-/vikarbyrå. Andelene er prosent.
 */
/**
 * Norsk virksomhet som utbetaler lønn i lønnssteget. Oppgis med hovedenhetens orgnr, så velger
 * brukeren underenheten fra «Velg virksomhet (underenhet)».
 */
export interface NorskLonnsvirksomhet {
  hovedenhetOrgnr: string;
  underenhetOrgnr: string;
  underenhetNavn: string;
}

export interface SamletVirksomhet {
  antallAdministrativtAnsatte: number;
  antallUtsendteArbeidstakere: number;
  andelAnsatteRekruttertINorge: number;
  andelOmsetningINorge: number;
  andelOppdragUtfortINorge: number;
  andelOppdragskontrakterInngattINorge: number;
}

/**
 * Page Object for den digitale «Utsendt arbeidstaker»-søknaden, variant ARBEIDSGIVER.
 *
 * Dekker de to arbeidsgiver-variantene (verifisert live 2026-06-28):
 *  - **Begge deler** («Skal du fylle ut søknaden for arbeidstaker?» = Ja, med fullmakt):
 *    11 steg, skjemadel ARBEIDSGIVER_OG_ARBEIDSTAKERS_DEL.
 *  - **Kun arbeidsgiver-del** (= Nei, oppgir arbeidstaker manuelt): 8 steg (ingen AT-steg),
 *    skjemadel ARBEIDSGIVERS_DEL → melosys-api setter behandling AVVENT_DOK_PART (T3).
 *
 * De fire arbeidsgiver-stegene (arbeidsgiverens-virksomhet-i-norge, utenlandsoppdraget,
 * arbeidssted-i-utlandet, arbeidstakerens-lonn) finnes kun her. Arbeidstaker-stegene
 * (arbeidssituasjon/skatteforhold/familiemedlemmer) og hale-stegene (tilleggsopplysninger/
 * vedlegg/oppsummering/kvittering) er identiske med DEG SELV og gjenbrukes via en komponert
 * {@link SoknadUtsendtArbeidstakerPage}.
 *
 * Egen POM (utvider IKKE BasePage) av samme grunn som DEG SELV-POM-en.
 */
export class SoknadArbeidsgiverPage {
  /** Komponert DEG SELV-POM som leverer de delte AT- og hale-stegene. */
  private readonly felles: SoknadUtsendtArbeidstakerPage;

  constructor(private page: Page) {
    this.felles = new SoknadUtsendtArbeidstakerPage(page);
  }

  /**
   * Fra rollevalg-siden (/representasjon): velg ARBEIDSGIVER, velg organisasjon (Altinn-tilgang),
   * velg/oppgi arbeidstaker, bekreft og start søknaden.
   *
   * @param opts.arbeidsgiverOrgnr  organisasjonen du har Altinn-tilgang til (f.eks. 999999999).
   * @param opts.arbeidstakerFnr    arbeidstakerens fødselsnummer.
   * @param opts.medFullmakt        true = fyll ut for begge (krever fullmakt fra arbeidstaker);
   *                                 false = send kun arbeidsgiver-delen, arbeidstaker fyller ut selv.
   * @param opts.arbeidstakerEtternavn  påkrevd når medFullmakt=false (PDL-oppslag på navn + fnr).
   * @returns søknads-id (UUID) fra URL-en.
   */
  async velgArbeidsgiverOgStart(opts: {
    arbeidsgiverOrgnr: string;
    arbeidstakerFnr: string;
    medFullmakt: boolean;
    arbeidstakerEtternavn?: string;
  }): Promise<string> {
    await this.page.getByRole('link', { name: /^ARBEIDSGIVER/ }).click();
    await this.page.waitForURL(/\/oversikt/);
    return this.velgVirksomhetArbeidstakerOgStart(opts);
  }

  /**
   * Som {@link velgArbeidsgiverOgStart}, men via rollevalg RÅDGIVER: et ekstra steg velger
   * rådgivingsfirmaet (fritt org.nr-/EREG-oppslag — ikke Altinn-begrenset, så en hvilken som
   * helst innlogget bruker kan opptre som rådgiver). Arbeidsgiver + arbeidstaker velges deretter
   * på samme oversikt som arbeidsgiver-flyten (arbeidsgiver fra Altinn-tilganger, arbeidstaker
   * fra fullmakt). medFullmakt=true gir RADGIVER_MED_FULLMAKT (begge deler).
   *
   * @param opts.radgiverfirmaOrgnr  org.nr til rådgivingsfirmaet (EREG-oppslag).
   * @param opts.radgiverfirmaNavn   forventet firmanavn (ventes på før «Ok», bekrefter EREG-treff).
   */
  async velgRadgiverOgStart(opts: {
    radgiverfirmaOrgnr: string;
    radgiverfirmaNavn: string;
    arbeidsgiverOrgnr: string;
    arbeidstakerFnr: string;
    medFullmakt: boolean;
    arbeidstakerEtternavn?: string;
  }): Promise<string> {
    const page = this.page;
    await page.getByRole('link', { name: /^RÅDGIVER/ }).click();
    await page.waitForURL(/\/velg-radgiverfirma/);
    await page.getByRole('textbox', { name: /Søk på virksomhet/ }).fill(opts.radgiverfirmaOrgnr);
    // Vent på at EREG-oppslaget rendrer firmanavnet før vi bekrefter.
    await expect(page.getByText(opts.radgiverfirmaNavn)).toBeVisible({ timeout: 10000 });
    await page.getByRole('button', { name: 'Ok', exact: true }).click();
    await page.waitForURL(/\/oversikt/);
    return this.velgVirksomhetArbeidstakerOgStart(opts);
  }

  /**
   * Felles oversikt-logikk (delt av arbeidsgiver- og rådgiver-rollevalget): velg virksomhet,
   * velg/oppgi arbeidstaker, bekreft og start. Forutsetter at vi står på /oversikt.
   */
  private async velgVirksomhetArbeidstakerOgStart(opts: {
    arbeidsgiverOrgnr: string;
    arbeidstakerFnr: string;
    medFullmakt: boolean;
    arbeidstakerEtternavn?: string;
  }): Promise<string> {
    const page = this.page;
    // Velg arbeidsgiver i Aksel-comboboxen (Altinn-tilganger, underenheter gruppert under hovedenheten).
    // Knappen åpner en liste med eget filterfelt. Filtrer på orgnr og velg treffet.
    await page.getByRole('combobox', { name: /Velg arbeidsgiver/ }).click();
    await page.getByRole('combobox', { name: 'Filtrer', exact: true }).fill(opts.arbeidsgiverOrgnr);
    await page.getByRole('option', { name: new RegExp(`\\(${opts.arbeidsgiverOrgnr}\\)`) }).click();

    if (opts.medFullmakt) {
      // «Ja» → velg arbeidstaker fra fullmakt-lista (begge deler).
      await svarRadio(page, /Skal du fylle ut søknaden for arbeidstaker/, 'Ja');
      const arbeidstakerCombo = page.getByRole('combobox', { name: /Velg arbeidstaker/ });
      await arbeidstakerCombo.click();
      await arbeidstakerCombo.fill(opts.arbeidstakerFnr);
      await page.getByRole('option', { name: new RegExp(opts.arbeidstakerFnr) }).click();
    } else {
      // «Nei» → oppgi arbeidstaker manuelt og verifiser mot PDL (kun arbeidsgiver-del).
      expect(
        opts.arbeidstakerEtternavn,
        'arbeidstakerEtternavn er påkrevd når medFullmakt=false'
      ).toBeTruthy();
      await svarRadio(page, /Skal du fylle ut søknaden for arbeidstaker/, 'Nei');
      await page.getByRole('textbox', { name: 'Fødsels-/d-nummer' }).fill(opts.arbeidstakerFnr);
      const etternavnFelt = page.getByRole('textbox', { name: 'Etternavn' });
      await etternavnFelt.fill(opts.arbeidstakerEtternavn!);
      // Flere knapper heter «Søk» (toppmeny-søk + evt. tabellsøk i «Tidligere innsendte»);
      // verifiseringsknappen er den første «Søk» etter etternavn-feltet i DOM.
      await etternavnFelt.locator('xpath=following::button[normalize-space()="Søk"][1]').click();
      // Vent på at personen er verifisert (vises som «NAVN - fnr») før vi kan starte (PDL-oppslag).
      await expect(page.getByText(new RegExp(opts.arbeidstakerFnr))).toBeVisible({ timeout: 15000 });
    }

    await startSoknadViaIntroside(page);
    return hentSkjemaIdFraUrl(page);
  }

  // ---- Arbeidsgiver-spesifikke steg ------------------------------------------------------

  /**
   * Steg 1: utsendingsperiode og land. Går videre til arbeidsgiverens-virksomhet-i-norge, eller
   * rett til arbeidssted-i-utlandet når arbeidsgiveren er statlig.
   */
  async fyllUtsendingsperiodeOgLand(
    land: string | string[] = 'Frankrike',
    nesteUrl: RegExp = /\/arbeidsgiverens-virksomhet-i-norge/,
    aaregVarsel?: 'vises' | 'vises-ikke'
  ): Promise<void> {
    await fyllUtsendingsperiodeOgLand(this.page, land, nesteUrl, aaregVarsel);
  }

  /** Steg 2: arbeidsgiverens virksomhet i Norge (privat virksomhet med ordinær drift). */
  async fyllArbeidsgiverensVirksomhet(samletVirksomhet?: SamletVirksomhet): Promise<void> {
    const page = this.page;
    if (samletVirksomhet) {
      await expect(page.getByRole('radiogroup', { name: /bemannings- eller vikarbyrå/ })).toHaveCount(0);
      await this.fyllSamletVirksomhet(samletVirksomhet);
    } else {
      await svarRadio(page, /bemannings- eller vikarbyrå/, 'Nei');
      await svarRadio(page, /Opprettholder arbeidsgiveren vanlig drift/, 'Ja');
    }
    await lagreOgFortsett(page, /\/utenlandsoppdraget/);
  }

  /**
   * MELOSYS-8251/7672: virksomheten har færre enn 20 ansatte eller er et NUF i EREG-mocken, så steget
   * viser de seks feltene om foretakets samlede virksomhet i stedet for spørsmålet om vanlig drift.
   */
  private async fyllSamletVirksomhet(data: SamletVirksomhet): Promise<void> {
    const page = this.page;
    await expect(page.getByRole('radiogroup', { name: /Opprettholder arbeidsgiveren vanlig drift/ })).toHaveCount(0);
    await expect(
      page.getByRole('heading', { name: 'Opplysninger om foretakets samlede virksomhet' })
    ).toBeVisible();
    const felter: [string, number][] = [
      ['Antall administrativt ansatte', data.antallAdministrativtAnsatte],
      ['Antall utsendte arbeidstakere', data.antallUtsendteArbeidstakere],
      ['Andel ansatte rekruttert i Norge', data.andelAnsatteRekruttertINorge],
      ['Andel omsetning opptjent i Norge', data.andelOmsetningINorge],
      ['Andel oppdrag utført i Norge', data.andelOppdragUtfortINorge],
      ['Andel oppdragskontrakter inngått i Norge', data.andelOppdragskontrakterInngattINorge],
    ];
    for (const [label, verdi] of felter) {
      await page.getByRole('textbox', { name: label, exact: true }).fill(String(verdi));
    }
  }

  /** Steg 3: utenlandsoppdraget. */
  async fyllUtenlandsoppdraget(): Promise<void> {
    const page = this.page;
    await svarRadio(page, /oppdrag i landet arbeidstaker skal sendes ut til/, 'Ja');
    await svarRadio(page, /ansatt på grunn av dette utenlandsoppdraget/, 'Nei');
    await svarRadio(page, /fortsatt være ansatt hos dere i hele utsendingsperioden/, 'Ja');
    await svarRadio(page, /Erstatter arbeidstaker en annen person/, 'Nei');
    await lagreOgFortsett(page, /\/arbeidssted-i-utlandet/);
  }

  /** Steg 4: arbeidssted i utlandet (fast arbeidssted på land med adresse). */
  async fyllArbeidssted(): Promise<void> {
    const page = this.page;
    await page.getByLabel('Hvor skal arbeidet utføres?').selectOption({ label: 'På land' });
    await page.getByRole('textbox', { name: 'Navn på virksomheten' }).fill('Utenlandsk Avdeling SARL');
    // «Ja» på fast arbeidssted avslører adressefeltene; «Land» fylles automatisk fra steg 1.
    await svarRadio(page, /Har arbeidstakeren fast arbeidssted i/, 'Ja');
    await page.getByRole('textbox', { name: 'Gate/vei' }).fill('Hovedgata');
    await page.getByRole('textbox', { name: 'Nummer' }).fill('12');
    await page.getByRole('textbox', { name: 'Postkode' }).fill('75001');
    await page.getByRole('textbox', { name: 'By/sted/region' }).fill('Paris');
    await svarRadio(page, /jobbe på hjemmekontor/, 'Nei');
    await lagreOgFortsett(page, /\/arbeidstakerens-lonn/);
  }

  /**
   * Steg 5: arbeidstakerens lønn. Neste steg avhenger av variant:
   * begge deler → arbeidssituasjon, kun arbeidsgiver-del → tilleggsopplysninger.
   */
  async fyllArbeidstakerensLonn(nesteUrl: RegExp, norskLonnsvirksomhet?: NorskLonnsvirksomhet): Promise<void> {
    if (norskLonnsvirksomhet) {
      await svarRadio(this.page, /Utbetaler du som arbeidsgiver all lønn/, 'Nei');
      await this.leggTilNorskLonnsvirksomhet(norskLonnsvirksomhet);
    } else {
      await svarRadio(this.page, /Utbetaler du som arbeidsgiver all lønn/, 'Ja');
    }
    await lagreOgFortsett(this.page, nesteUrl);
  }

  private async leggTilNorskLonnsvirksomhet(virksomhet: NorskLonnsvirksomhet): Promise<void> {
    const page = this.page;
    await page.getByRole('button', { name: 'Legg til norsk virksomhet' }).click();
    const dialog = page.getByRole('dialog', { name: 'Legg til norsk virksomhet' });
    await dialog.getByRole('textbox', { name: 'Organisasjonsnummer' }).fill(virksomhet.hovedenhetOrgnr);
    await dialog.getByRole('combobox', { name: 'Velg virksomhet (underenhet)' }).click({ timeout: 30000 });
    await page
      .getByRole('option', { name: `${virksomhet.underenhetNavn} (${virksomhet.underenhetOrgnr})` })
      .click();
    await dialog.getByRole('button', { name: 'Lagre' }).click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText(virksomhet.underenhetNavn, { exact: true })).toBeVisible();
  }

  /**
   * Statlig arbeidsgiver (MELOSYS-7670/7694): både virksomhetssteget og utenlandsoppdraget er
   * borte, så arbeidssted i utlandet er steg 2 av 9 i stedet for steg 4 av 11. Aksel FormProgress
   * rendrer steglista lazy og sammenslått, så telleren er det eneste som alltid står i DOM-en.
   */
  private async verifiserStatligFlyt(): Promise<void> {
    const page = this.page;
    await expect(page.getByRole('heading', { name: 'Arbeidssted i utlandet', level: 1 })).toBeVisible();
    await expect(page.getByText('Steg 2 av 9', { exact: true })).toBeVisible();
  }

  // ---- Orkestrering ----------------------------------------------------------------------

  /**
   * Full innsending som arbeidsgiver MED fullmakt — fyller ut BEGGE deler (11 steg).
   * @param opts.statligArbeidsgiver    true når EREG klassifiserer arbeidsgiveren som statlig
   *                                     (STAT/6100): virksomhetssteget og utenlandsoppdraget finnes
   *                                     ikke, og arbeidsstedet oppgis uten type og hjemmekontor (9 steg).
   *                                     Flyten forutsetter at arbeidstakeren mangler arbeidsforhold i
   *                                     AAREG hos arbeidsgiveren, og verifiserer AAREG-varselet.
   * @param opts.samletVirksomhet       fylles ut når arbeidsgiveren har færre enn 20 ansatte i
   *                                     EREG (MELOSYS-8251), f.eks. Steinars Stein 888888888, eller
   *                                     er et NUF (MELOSYS-7672), f.eks. 555555555.
   * @param opts.norskLonnsvirksomhet   svar «Nei» på om arbeidsgiveren betaler all lønn, og legg
   *                                     til denne norske virksomheten som lønnsutbetaler.
   * @returns søknads-id (UUID) og referansenummer fra kvitteringen.
   */
  async fyllUtOgSendInnBeggeDeler(opts: {
    arbeidsgiverOrgnr: string;
    arbeidstakerFnr: string;
    land?: string;
    vedleggFilsti?: string;
    statligArbeidsgiver?: boolean;
    samletVirksomhet?: SamletVirksomhet;
    norskLonnsvirksomhet?: NorskLonnsvirksomhet;
  }): Promise<{ skjemaId: string; referanse: string }> {
    const skjemaId = await this.velgArbeidsgiverOgStart({
      arbeidsgiverOrgnr: opts.arbeidsgiverOrgnr,
      arbeidstakerFnr: opts.arbeidstakerFnr,
      medFullmakt: true,
    });
    const referanse = await this.fyllAlleStegBeggeDeler(
      opts.land,
      opts.vedleggFilsti,
      opts.statligArbeidsgiver ?? false,
      opts.samletVirksomhet,
      opts.norskLonnsvirksomhet
    );
    return { skjemaId, referanse };
  }

  /**
   * Full innsending som RÅDGIVER med fullmakt — fyller ut BEGGE deler (11 steg) på vegne av et
   * rådgivingsfirma. Som begge-deler-flyten, men med et innledende rådgiverfirma-valg.
   * @returns søknads-id (UUID) og referansenummer fra kvitteringen.
   */
  async fyllUtOgSendInnRadgiverBeggeDeler(opts: {
    radgiverfirmaOrgnr: string;
    radgiverfirmaNavn: string;
    arbeidsgiverOrgnr: string;
    arbeidstakerFnr: string;
    land?: string;
    vedleggFilsti?: string;
  }): Promise<{ skjemaId: string; referanse: string }> {
    const skjemaId = await this.velgRadgiverOgStart({
      radgiverfirmaOrgnr: opts.radgiverfirmaOrgnr,
      radgiverfirmaNavn: opts.radgiverfirmaNavn,
      arbeidsgiverOrgnr: opts.arbeidsgiverOrgnr,
      arbeidstakerFnr: opts.arbeidstakerFnr,
      medFullmakt: true,
    });
    const referanse = await this.fyllAlleStegBeggeDeler(opts.land, opts.vedleggFilsti);
    return { skjemaId, referanse };
  }

  /** Fyll ut alle steg for begge-deler-varianten (AG-steg + AT-steg + hale) og send inn. */
  private async fyllAlleStegBeggeDeler(
    land?: string,
    vedleggFilsti?: string,
    statligArbeidsgiver = false,
    samletVirksomhet?: SamletVirksomhet,
    norskLonnsvirksomhet?: NorskLonnsvirksomhet
  ): Promise<string> {
    if (statligArbeidsgiver) {
      // Statlig arbeidsgiver velger land i flervalgslisten, med ett arbeidssted per land.
      const statligeLand = [land ?? 'Frankrike'];
      await this.fyllUtsendingsperiodeOgLand(statligeLand, /\/arbeidssted-i-utlandet/, 'vises');
      await this.verifiserStatligFlyt();
      await fyllArbeidsstedForStatligArbeidsgiver(this.page, statligeLand, /\/arbeidstakerens-lonn/);
    } else {
      await this.fyllUtsendingsperiodeOgLand(land);
      await this.fyllArbeidsgiverensVirksomhet(samletVirksomhet);
      await this.fyllUtenlandsoppdraget();
      await this.fyllArbeidssted();
    }
    await this.fyllArbeidstakerensLonn(/\/arbeidssituasjon/, norskLonnsvirksomhet);
    // AT-stegene er identiske med DEG SELV → gjenbruk komponert POM.
    await this.felles.fyllArbeidssituasjon();
    await this.felles.fyllSkatteforholdOgInntekt();
    await this.felles.fyllFamiliemedlemmer();
    await this.felles.fyllTilleggsopplysninger();
    await this.felles.fyllVedlegg(vedleggFilsti);
    return this.felles.sendInnOgHentReferanse();
  }

  /**
   * Full innsending av KUN arbeidsgiver-delen (8 steg, ingen AT-steg). Arbeidstaker oppgis
   * manuelt. melosys-api setter behandling AVVENT_DOK_PART (venter på arbeidstakerens del).
   * @returns søknads-id (UUID) og referansenummer fra kvitteringen.
   */
  async fyllUtOgSendInnArbeidsgiversDel(opts: {
    arbeidsgiverOrgnr: string;
    arbeidstakerFnr: string;
    arbeidstakerEtternavn: string;
    land?: string;
    vedleggFilsti?: string;
  }): Promise<{ skjemaId: string; referanse: string }> {
    const skjemaId = await this.velgArbeidsgiverOgStart({
      arbeidsgiverOrgnr: opts.arbeidsgiverOrgnr,
      arbeidstakerFnr: opts.arbeidstakerFnr,
      arbeidstakerEtternavn: opts.arbeidstakerEtternavn,
      medFullmakt: false,
    });
    await this.fyllUtsendingsperiodeOgLand(opts.land);
    await this.fyllArbeidsgiverensVirksomhet();
    await this.fyllUtenlandsoppdraget();
    await this.fyllArbeidssted();
    await this.fyllArbeidstakerensLonn(/\/tilleggsopplysninger/);
    await this.felles.fyllTilleggsopplysninger();
    await this.felles.fyllVedlegg(opts.vedleggFilsti);
    const referanse = await this.felles.sendInnOgHentReferanse();
    return { skjemaId, referanse };
  }
}
