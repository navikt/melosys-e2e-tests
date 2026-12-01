import { Page, expect } from '@playwright/test';
import { BasePage } from '../shared/base.page';
import { erSkrivekallMotApi, sporKall, ventPåAutolagringHvisDenStarter } from '../shared/kall-sporing';
import { EuEosBehandlingAssertions } from './eu-eos-behandling.assertions';

/**
 * Page Object for EU/EØS behandling workflow
 *
 * Ansvar:
 * - Fylle inn periode (med dateplukker)
 * - Velge land (EU/EØS-land)
 * - Bekrefte første steg
 * - Velge yrkesaktiv/selvstendig
 * - Velge arbeidsgiver(e)
 * - Velge arbeidstype (lønnet arbeid)
 * - Svare på spørsmål (Ja/Nei)
 * - Innvilge/avslå søknad
 * - Fatte vedtak
 *
 * Relaterte sider:
 * - OpprettNySakPage (navigerer fra)
 * - Komplett arbeidsflyt (siste steg)
 *
 * @example
 * const behandling = new EuEosBehandlingPage(page);
 * await behandling.fyllInnFraTilDato('01.01.2024', '01.01.2026');
 * await behandling.velgLand('Danmark');
 * await behandling.klikkBekreftOgFortsett();
 * await behandling.velgYrkesaktiv();
 * await behandling.klikkBekreftOgFortsett();
 */
export class EuEosBehandlingPage extends BasePage {
  readonly assertions: EuEosBehandlingAssertions;

  // Locators - Periode
  private readonly åpneDatepickerButton = this.page.getByRole('button', {
    name: 'Åpne datovelger'
  });

  private readonly årDropdown = this.page.getByRole('dialog').getByLabel('År');

  private readonly fraDatoField = this.page.getByRole('textbox', { name: 'Fra' });
  private readonly tilDatoField = this.page.getByRole('textbox', { name: 'Til' });

  // Locators - Land
  private readonly landDropdown = this.page.getByRole('combobox', {
    name: 'I hvilke land skal arbeidet/næringen utføres i?',
    exact: true
  });

  // Locators - Yrkesaktiv/Selvstendig
  private readonly yrkesaktivRadio = this.page.getByRole('radio', {
    name: 'Yrkesaktiv',
    exact: true
  });

  private readonly yrkesaktivDirekteTilRadio = this.page.getByRole('radio', {
    name: 'Yrkesaktiv, direkte til'
  });

  private readonly selvstendigRadio = this.page.getByRole('radio', {
    name: 'Selvstendig',
    exact: true
  });

  // Locators - Arbeidstype
  private readonly lønnetArbeidRadio = this.page.getByRole('radio', {
    name: 'Lønnet arbeid'
  });

  private readonly ulønnetArbeidRadio = this.page.getByRole('radio', {
    name: 'Ulønnet arbeid'
  });

  // Locators - Søknadsresultat
  private readonly innvilgeSøknadRadio = this.page.getByRole('radio', {
    name: 'Ja, jeg vil innvilge søknaden'
  });

  private readonly avslåSøknadRadio = this.page.getByRole('radio', {
    name: 'Nei, jeg vil avslå søknaden'
  });

  // Felles knapper
  private readonly bekreftOgFortsettButton = this.page.getByRole('button', {
    name: 'Bekreft og fortsett'
  });

  private readonly fattVedtakButton = this.page.getByRole('button', {
    name: 'Fatt vedtak'
  });

  // Institution selection dropdown (Vedtak step)
  private readonly institusjonDropdown = this.page.getByLabel('Velg utenlandsk institusjon som skal motta SED');

  // Step headings - used to verify which step we're on
  private readonly stepHeading = this.page.locator('main h1').first();

  constructor(page: Page) {
    super(page);
    this.assertions = new EuEosBehandlingAssertions(page);
  }

  /**
   * Wait for a specific step heading to appear
   * This is critical for ensuring step transitions have completed in the UI
   *
   * @param stepName - The expected step heading (e.g., 'Yrkessituasjon', 'Virksomhet')
   * @param timeout - Maximum wait time in ms (default: 30000)
   */
  async waitForStepHeading(stepName: string, timeout: number = 30000): Promise<void> {
    console.log(`⏳ Waiting for step heading: "${stepName}"...`);
    const startTime = Date.now();

    try {
      // Wait for the VISIBLE heading to contain the expected text
      // React keeps all step components mounted but hidden
      await this.page.waitForFunction(
        (expectedText) => {
          const headings = document.querySelectorAll('main h1');
          for (const h of headings) {
            const el = h as HTMLElement;
            if (el.offsetHeight > 0 && el.offsetWidth > 0) {
              return el.textContent?.includes(expectedText) ?? false;
            }
          }
          return false;
        },
        stepName,
        { timeout }
      );

      const elapsed = Date.now() - startTime;
      console.log(`✅ Step heading "${stepName}" appeared after ${elapsed}ms`);
    } catch (error) {
      // Log current heading for debugging
      const currentHeading = await this.stepHeading.textContent().catch(() => 'N/A');
      console.error(`❌ Timeout waiting for step heading "${stepName}"`);
      console.error(`   Current heading: "${currentHeading}"`);
      throw error;
    }
  }

  /**
   * Åpne dateplukker og velg år og dag
   * Brukes for startdato
   *
   * @param år - År (f.eks. '2024')
   * @param dag - Dag som tekst (f.eks. 'fredag 1', 'lørdag 15')
   */
  async velgPeriodeMedDatepicker(år: string, dag: string): Promise<void> {
    await this.åpneDatepickerButton.first().click();
    console.log('✅ Åpnet dateplukker');

    await this.årDropdown.selectOption(år);
    console.log(`✅ Valgte år: ${år}`);

    await this.page.getByRole('button', { name: dag, exact: true }).click();
    console.log(`✅ Valgte dag: ${dag}`);
  }

  /**
   * Fyll inn startdato i tekstfelt
   *
   * @param dato - Dato i format DD.MM.YYYY (f.eks. '01.01.2024')
   */
  async fyllInnStartdato(dato: string): Promise<void> {
    await this.fraDatoField.click();
    await this.fraDatoField.fill(dato);
    await this.fraDatoField.press('Enter');
    console.log(`✅ Fylte inn startdato: ${dato}`);
  }

  /**
   * Fyll inn sluttdato i tekstfelt
   *
   * @param dato - Dato i format DD.MM.YYYY (f.eks. '01.01.2026')
   */
  async fyllInnSluttdato(dato: string): Promise<void> {
    await this.tilDatoField.click();
    await this.tilDatoField.fill(dato);
    await this.tilDatoField.press('Enter');
    console.log(`✅ Fylte inn sluttdato: ${dato}`);
  }

  /**
   * Fyll inn både startdato og sluttdato
   * Hjelpemetode som kombinerer startdato og sluttdato
   *
   * @param fraDato - Startdato i format DD.MM.YYYY (f.eks. '01.01.2024')
   * @param tilDato - Sluttdato i format DD.MM.YYYY (f.eks. '01.01.2026')
   */
  async fyllInnFraTilDato(fraDato: string, tilDato: string): Promise<void> {
    await this.fyllInnStartdato(fraDato);
    await this.fyllInnSluttdato(tilDato);
    console.log(`✅ Fylte inn periode: ${fraDato} - ${tilDato}`);
  }

  /**
   * Søk etter landet i land-comboboxen og velg det
   *
   * @param landNavn - Navn på land (f.eks. 'Danmark', 'Sverige')
   */
  async velgLand(landNavn: string): Promise<void> {
    await this.landDropdown.fill(landNavn);
    await this.page.getByRole('option', { name: landNavn, exact: true }).click();
    await this.landDropdown.press('Escape');
    await expect(this.page.getByRole('button', { name: `${landNavn} slett`, exact: true })).toBeVisible();
    console.log(`✅ Valgte land: ${landNavn}`);
  }

  /**
   * Velg andre land (for "Arbeid i flere land") - comboboxen er flervalg, så landet legges til de allerede valgte
   *
   * @param landNavn - Navn på land (f.eks. 'Norge')
   */
  async velgAndreLand(landNavn: string): Promise<void> {
    await this.velgLand(landNavn);
  }

  /**
   * Velg "Yrkesaktiv" radio-knapp
   */
  async velgYrkesaktiv(): Promise<void> {
    // Vent på at radio-knapp er synlig og stabil før sjekking (unngår race condition)
    await this.yrkesaktivRadio.waitFor({ state: 'visible' });
    await this.yrkesaktivRadio.check();
    console.log('✅ Valgte: Yrkesaktiv');
  }

  /**
   * Velg "Yrkesaktiv, direkte til" radio-knapp
   * Brukes for utsendt arbeidstaker der man går direkte til unntak/brev-steg
   */
  async velgYrkesaktivDirekteTil(): Promise<void> {
    await this.yrkesaktivDirekteTilRadio.waitFor({ state: 'visible' });
    await this.yrkesaktivDirekteTilRadio.check();
    console.log('✅ Valgte: Yrkesaktiv, direkte til');
  }

  /**
   * Velg "Selvstendig" radio-knapp
   */
  async velgSelvstendig(): Promise<void> {
    // Vent på at radio-knapp er synlig og stabil før sjekking (unngår race condition)
    await this.selvstendigRadio.waitFor({ state: 'visible' });
    await this.selvstendigRadio.check();
    console.log('✅ Valgte: Selvstendig');
  }

  /**
   * Velg arbeidsgiver(e) med checkbox
   *
   * @param arbeidsgiverNavn - Navn på arbeidsgiver (f.eks. 'Ståles Stål AS')
   */
  async velgArbeidsgiver(arbeidsgiverNavn: string): Promise<void> {
    console.log(`🔍 Leter etter arbeidsgiver checkbox: "${arbeidsgiverNavn}"`);

    // CRITICAL: Wait for network to be idle FIRST to ensure employer list has loaded
    // The checkbox won't exist until the backend provides the employer data
    await this.page.waitForLoadState('networkidle', { timeout: 15000 }).catch(() => {
      console.log('⚠️  Network idle timeout, continuing anyway (employer list might still load)');
    });

    // Debug: Se hva som finnes på siden
    const pageContent = await this.page.content();
    console.log(`📄 Sidelengde: ${pageContent.length} bytes`);

    // Debug: Tell hvor mange checkboxer som finnes
    const allCheckboxes = await this.page.getByRole('checkbox').count();
    console.log(`✓ Fant ${allCheckboxes} checkboxer totalt på siden`);

    // Debug: Vis URL for å bekrefte hvilket steg vi er på
    console.log(`🔗 Nåværende URL: ${this.page.url()}`);

    const checkbox = this.page.getByRole('checkbox', { name: arbeidsgiverNavn });

    // Vent på at checkbox er synlig og stabil før sjekking (unngår race condition)
    // Increased timeout to 45s for slow CI environments
    try {
      await checkbox.waitFor({ state: 'visible', timeout: 45000 });

      // Målt på CI: avkrysningen lagrer ikke (0 av 20); lagringen kommer ved
      // «Bekreft og fortsett». Vent derfor bare hvis en lagring faktisk starter.
      const autolagring = sporKall(this.page, erSkrivekallMotApi);
      await checkbox.check();
      await ventPåAutolagringHvisDenStarter(autolagring, `Arbeidsgiver ${arbeidsgiverNavn}`);

      console.log(`✅ Valgte arbeidsgiver: ${arbeidsgiverNavn}`);
    } catch (error) {
      // Debug: Hvis det feiler, vis hva som faktisk finnes på siden
      console.error(`❌ Kunne ikke finne checkbox "${arbeidsgiverNavn}"`);
      console.error(`📸 Tar screenshot for debugging...`);
      await this.page.screenshot({ path: 'debug-missing-checkbox.png', fullPage: true });

      // List alle checkboxer som finnes
      const checkboxes = await this.page.getByRole('checkbox').all();
      console.error(`📋 Tilgjengelige checkboxer (${checkboxes.length}):`);
      for (const cb of checkboxes) {
        const label = await cb.getAttribute('aria-label') || await cb.getAttribute('name') || 'ingen label';
        console.error(`   - ${label}`);
      }

      throw error;
    }
  }

  /**
   * Velg "Lønnet arbeid" radio-knapp
   */
  async velgLønnetArbeid(): Promise<void> {
    // Vent på at radio-knapp er synlig og stabil før sjekking (unngår race condition)
    await this.lønnetArbeidRadio.waitFor({ state: 'visible' });
    await this.lønnetArbeidRadio.check();
    console.log('✅ Valgte: Lønnet arbeid');
  }

  /**
   * Velg "Ulønnet arbeid" radio-knapp
   */
  async velgUlønnetArbeid(): Promise<void> {
    // Vent på at radio-knapp er synlig og stabil før sjekking (unngår race condition)
    await this.ulønnetArbeidRadio.waitFor({ state: 'visible' });
    await this.ulønnetArbeidRadio.check();
    console.log('✅ Valgte: Ulønnet arbeid');
  }

  /** Yrkesaktivitet ved utsending: selvstendig næringsvirksomhet gir vurdering etter artikkel 12.2 */
  async velgSelvstendigNæringsvirksomhet(): Promise<void> {
    const radio = this.page.getByRole('radio', { name: 'Selvstendig næringsvirksomhet', exact: true });
    await radio.waitFor({ state: 'visible' });
    await radio.check();
    console.log('✅ Valgte: Selvstendig næringsvirksomhet');
  }

  /**
   * Velg bestemmelse ved innvilgelse eller anmodning i vurderingen av artikkel 12.
   * Kan bare velges når Storbritannia er eneste arbeidsland; ellers er bestemmelsen satt.
   *
   * @param bestemmelse - Synlig tekst, f.eks. EU_EOS_LOVVALG.KONV_STORBRITANNIA_ART_14_1
   */
  async velgBestemmelse(bestemmelse: string): Promise<void> {
    await this.page.getByRole('combobox', { name: 'Velg bestemmelse' }).selectOption({ label: bestemmelse });
    console.log(`✅ Valgte bestemmelse: ${bestemmelse}`);
  }

  /**
   * Forkort lovvalgsperioden i periodesteget
   *
   * @param sluttdato - Ny sluttdato på formatet DD.MM.YYYY
   */
  async forkortLovvalgsperiode(sluttdato: string): Promise<void> {
    const aktivtSteg = this.page.locator('.stegFane--aktiv');
    await aktivtSteg.getByRole('checkbox', { name: 'Lovvalget innvilges for en kortere periode' }).check();
    const felt = aktivtSteg.getByRole('textbox', { name: 'Sluttdato' });
    await felt.fill(sluttdato);
    await felt.press('Tab');
    console.log(`✅ Forkortet lovvalgsperioden til ${sluttdato}`);
  }

  /**
   * Svar "Ja" på første synlige spørsmål
   * Brukes når det bare er ett spørsmål på siden
   */
  async svarJa(): Promise<void> {
    const jaRadio = this.page.getByRole('radio', { name: 'Ja' });
    // Vent på at radio-knapp er synlig og stabil før sjekking (unngår race condition)
    // 45s timeout for slow CI step transitions (30s var for kort)
    await jaRadio.waitFor({ state: 'visible', timeout: 45000 });
    await jaRadio.check();
    console.log('✅ Svarte: Ja');
  }

  /**
   * Svar "Nei" på første synlige spørsmål
   */
  async svarNei(): Promise<void> {
    const neiRadio = this.page.getByRole('radio', { name: 'Nei' });
    // Vent på at radio-knapp er synlig og stabil før sjekking (unngår race condition)
    // 45s timeout for slow CI step transitions (30s var for kort)
    await neiRadio.waitFor({ state: 'visible', timeout: 45000 });
    await neiRadio.check();
    console.log('✅ Svarte: Nei');
  }

  /**
   * Velg "Ja, jeg vil innvilge søknaden"
   */
  async innvilgeSøknad(): Promise<void> {
    // Vent på at radio-knapp er synlig og stabil før sjekking (unngår race condition)
    await this.innvilgeSøknadRadio.waitFor({ state: 'visible' });
    await this.innvilgeSøknadRadio.check();
    console.log('✅ Valgte: Innvilge søknaden');
  }

  /**
   * Velg "Nei, jeg vil avslå søknaden"
   */
  async avslåSøknad(): Promise<void> {
    // Vent på at radio-knapp er synlig og stabil før sjekking (unngår race condition)
    await this.avslåSøknadRadio.waitFor({ state: 'visible' });
    await this.avslåSøknadRadio.check();
    console.log('✅ Valgte: Avslå søknaden');
  }

  /**
   * Velg "Nei, jeg vil vurdere" radio-knapp
   * Brukes for å vurdere saken videre (fører til begrunnelse-steg)
   */
  async velgNeiVilVurdere(): Promise<void> {
    const radio = this.page.getByRole('radio', { name: 'Nei, jeg vil vurdere' });
    await radio.waitFor({ state: 'visible' });
    await radio.check();
    console.log('✅ Valgte: Nei, jeg vil vurdere');
  }

  /**
   * Kryss av begrunnelse for at utsendingsbestemmelsen ikke er oppfylt
   * @param tekst - Begrunnelsestekst (f.eks. 'Erstatter en annen utsendt person...')
   */
  async leggTilBegrunnelseForVurdering(tekst: string): Promise<void> {
    const gruppe = this.page.getByRole('group', {
      name: 'Legg til begrunnelse for at utsendingsbestemmelse ikke er oppfylt',
      exact: true
    });
    await gruppe.getByRole('checkbox', { name: tekst }).check();
    console.log(`✅ La til begrunnelse: ${tekst.substring(0, 50)}...`);
  }

  /**
   * Klikk "Bekreft og fortsett" knapp
   * Venter på at siden er klar etter navigasjon
   *
   * IMPORTANT: This method waits for specific step transition API calls AND
   * verifies that the UI has actually transitioned to the next step by
   * waiting for the heading to change.
   *
   * Each step transition triggers 5-6 POST requests to save all form data:
   * - POST /api/avklartefakta/{id} -> 200 (clarified facts)
   * - POST /api/vilkaar/{id} -> 200 (conditions)
   * - POST /api/anmodningsperioder/{id} -> 200 (request periods)
   * - POST /api/utpekingsperioder/{id} -> 200 (designation periods)
   * - POST /api/mottatteopplysninger/{id} -> 200 (received info, often 2x)
   *
   * We wait for the two most critical endpoints (avklartefakta and vilkaar)
   * which are always present in step transitions, then verify the heading changed.
   */
  async klikkBekreftOgFortsett(options?: {
    waitForContent?: import('@playwright/test').Locator;
    waitForContentTimeout?: number;
  }): Promise<void> {
    await this.clickStepButtonWithRetry(this.bekreftOgFortsettButton, {
      ...options,
      verifyHeadingChange: true,
    });
  }

  /**
   * Velg lovvalgsbestemmelse på lovvalgssteget ved å klikke valg-teksten.
   *
   * I EU/EØS-flyten velges bestemmelsen som et klikkbart tekstvalg (ikke en
   * nedtrekksliste). Bruk konstantene i EU_EOS_LOVVALG for teksten.
   *
   * @param bestemmelseTekst - Synlig tekst for bestemmelsen
   *                           (f.eks. 'Rfo. 883/2004 art.11(3)(b)')
   */
  async velgLovvalgsbestemmelse(bestemmelseTekst: string): Promise<void> {
    // .first() unngår strict-mode-brudd dersom teksten finnes flere steder
    // (f.eks. både som valg og som valgt-visning) på lovvalgssteget.
    const valg = this.page.getByText(bestemmelseTekst, { exact: false }).first();
    await valg.waitFor({ state: 'visible', timeout: 15000 });
    await valg.click();
    console.log(`✅ Valgte lovvalgsbestemmelse: ${bestemmelseTekst}`);
  }

  /**
   * Velg mottaker-institusjon fra dropdown på vedtak-steget
   * Denne må velges før "Fatt vedtak" kan klikkes
   *
   * @param institusjon - Institusjons-verdi (f.eks. 'DK:72', 'SE:ACC12600')
   *                      Hvis ikke angitt, velges første tilgjengelige institusjon
   */
  async velgMottakerInstitusjon(institusjon?: string): Promise<void> {
    await this.institusjonDropdown.waitFor({ state: 'visible', timeout: 10000 });

    // Nedtrekkslisten vises først når institusjonene er hentet, så vi venter på at valget
    // finnes, ikke på kallet (målt på CI: 5 av 5 ventet forgjeves i 10 s på kallet).
    const ønsketValg = institusjon
      ? this.institusjonDropdown.locator(`option[value="${institusjon}"]`)
      : this.institusjonDropdown.locator('option:not([value=""])').filter({ hasNotText: 'Velg' });
    await expect(ønsketValg.first()).toBeAttached({ timeout: 10000 });

    if (institusjon) {
      // Select specific institution
      await this.institusjonDropdown.selectOption(institusjon);
      console.log(`✅ Valgte mottaker-institusjon: ${institusjon}`);
    } else {
      // Select first available institution (not the "Velg..." placeholder)
      const options = await this.institusjonDropdown.locator('option').all();
      for (const option of options) {
        const value = await option.getAttribute('value');
        const text = await option.textContent();
        if (value && value !== '' && text && !text.includes('Velg')) {
          await this.institusjonDropdown.selectOption(value);
          console.log(`✅ Valgte første tilgjengelige mottaker-institusjon: ${text} (${value})`);
          return;
        }
      }
      throw new Error('Ingen tilgjengelige institusjoner i dropdown');
    }
  }

  /**
   * Velg obligatorisk "grunn for nytt vedtak" på vedtak-steget.
   * For en nyvurdering (NV) er feltet påkrevd, og "Fatt vedtak" forblir
   * deaktivert til en grunn er valgt.
   *
   * @param grunn - Grunn-kode (f.eks. 'FEIL_I_BEHANDLING')
   */
  async velgGrunnForNyttVedtak(grunn: string): Promise<void> {
    const dropdown = this.page.getByRole('combobox', {
      name: /Oppgi grunn for nytt vedtak/
    });
    await dropdown.waitFor({ state: 'visible', timeout: 10000 });
    await dropdown.selectOption(grunn);
    console.log(`✅ Valgte grunn for nytt vedtak: ${grunn}`);
  }

  /**
   * Klikk "Fatt vedtak" knapp for å fullføre behandlingen
   * EU/EØS fatter vedtak direkte uten egen vedtaksside
   *
   * IMPORTANT: This method waits for the critical vedtak creation API call.
   * The endpoint POST /api/saksflyt/vedtak/{id}/fatt creates the vedtak document
   * and can take 30-60 seconds on CI.
   *
   * Network pattern:
   * - POST /api/saksflyt/vedtak/{id}/fatt -> 204 (vedtak creation)
   * - POST /api/kontroll/ferdigbehandling -> 400 (completion check, may fail)
   */
  async fattVedtak(): Promise<void> {
    // Vent på at nettverket er stille før vi fatter vedtak
    // Dette sikrer at alle tidligere API-kall er fullført
    await this.page.waitForLoadState('networkidle', { timeout: 10000 });

    // Vent på at "Fatt vedtak"-knappen er synlig og aktivert
    await this.fattVedtakButton.waitFor({ state: 'visible', timeout: 10000 });

    // CRITICAL: Set up response listener BEFORE clicking
    // Wait for the vedtak creation API - this is the MOST IMPORTANT endpoint!
    const responsePromise = this.page.waitForResponse(
      response => response.url().includes('/api/saksflyt/vedtak/') &&
                  response.url().includes('/fatt') &&
                  response.request().method() === 'POST' &&
                  (response.status() === 200 || response.status() === 204),
      { timeout: 60000 } // Long timeout - vedtak creation can take 30-60 seconds on CI
    );

    await this.fattVedtakButton.click();

    // Wait for vedtak creation to complete
    const response = await responsePromise;
    console.log(`✅ Vedtak fattet - API completed: ${response.url()} -> ${response.status()}`);
  }

  /**
   * Fullfør periode-seksjonen
   * Hjelpemetode for første steg
   *
   * @param år - År (default: '2024')
   * @param dag - Dag (default: 'fredag 1')
   * @param sluttdato - Sluttdato (default: '01.01.2026')
   * @param land - Land (default: 'Danmark')
   */
  async fyllUtPeriodeOgLand(
    år: string = '2024',
    dag: string = 'fredag 1',
    sluttdato: string = '01.01.2026',
    land: string = 'Danmark'
  ): Promise<void> {
    await this.velgPeriodeMedDatepicker(år, dag);
    await this.fyllInnSluttdato(sluttdato);
    await this.velgLand(land);
    await this.klikkBekreftOgFortsett();
  }

  /**
   * Fullfør yrkesaktiv/selvstendig-seksjonen
   * Hjelpemetode for andre steg
   *
   * @param erYrkesaktiv - true for Yrkesaktiv, false for Selvstendig (default: true)
   */
  async velgYrkesaktivEllerSelvstendigOgFortsett(erYrkesaktiv: boolean = true): Promise<void> {
    if (erYrkesaktiv) {
      await this.velgYrkesaktiv();
    } else {
      await this.velgSelvstendig();
    }
    await this.klikkBekreftOgFortsett();
  }

  /**
   * Fullfør arbeidsgiver-seksjonen
   * Hjelpemetode for tredje steg
   *
   * @param arbeidsgiverNavn - Navn på arbeidsgiver (default: 'Ståles Stål AS')
   */
  async velgArbeidsgiverOgFortsett(arbeidsgiverNavn: string = 'Ståles Stål AS', options?: {
    waitForContent?: import('@playwright/test').Locator;
  }): Promise<void> {
    await this.velgArbeidsgiver(arbeidsgiverNavn);
    await this.klikkBekreftOgFortsett(options ? { waitForContent: options.waitForContent } : undefined);
  }

  /**
   * Fullfør arbeidstype-seksjonen
   * Hjelpemetode for fjerde steg
   *
   * @param erLønnetArbeid - true for Lønnet arbeid, false for Ulønnet arbeid (default: true)
   */
  async velgArbeidstype(erLønnetArbeid: boolean = true): Promise<void> {
    if (erLønnetArbeid) {
      await this.velgLønnetArbeid();
    } else {
      await this.velgUlønnetArbeid();
    }
    await this.klikkBekreftOgFortsett();
  }

  /**
   * Svar "Ja" på et spørsmål og gå videre
   * Hjelpemetode for spørsmålssteg
   */
  async svarJaOgFortsett(): Promise<void> {
    await this.svarJa();
    await this.klikkBekreftOgFortsett();
  }

  /**
   * Innvilg søknad og fatt vedtak
   * Hjelpemetode for siste steg
   *
   * @param institusjon - Institusjons-verdi for mottaker av SED (f.eks. 'DK:72')
   *                      Hvis ikke angitt, velges første tilgjengelige institusjon
   */
  async innvilgeOgFattVedtak(institusjon?: string): Promise<void> {
    await this.innvilgeSøknad();
    await this.klikkBekreftOgFortsett();

    // Velg mottaker-institusjon før vi kan fatte vedtak
    await this.velgMottakerInstitusjon(institusjon);

    await this.fattVedtak();
  }

  /**
   * Fullfør hele EU/EØS behandlingsflyt med standardverdier
   * Hjelpemetode for komplett arbeidsflyt
   */
  async fyllUtEuEosBehandling(): Promise<void> {
    await this.fyllUtPeriodeOgLand();
    await this.velgYrkesaktivEllerSelvstendigOgFortsett();
    await this.velgArbeidsgiverOgFortsett();
    await this.velgArbeidstype();
    await this.svarJaOgFortsett(); // Første spørsmål
    await this.svarJaOgFortsett(); // Andre spørsmål
    await this.innvilgeOgFattVedtak();
  }
}
