import { Page, Locator, expect } from '@playwright/test';
import { BasePage } from './shared/base.page';
import { MELOSYS_URL, TIMEOUT_API, TIMEOUT_LONG } from './shared/constants';

/**
 * Page Object for the Melosys main page (hovedside)
 *
 * Responsibilities:
 * - Navigation to main page
 * - Initiating "create new case" workflow
 * - Search functionality (future)
 *
 * Related pages:
 * - OpprettNySakPage (navigates to when clicking "Opprett ny sak")
 *
 * @example
 * const hovedside = new HovedsidePage(page);
 * await hovedside.goto();
 * await hovedside.klikkOpprettNySak();
 */
export class HovedsidePage extends BasePage {
  // Locators
  private readonly opprettNySakButton = this.page.getByRole('button', {
    name: 'Opprett ny sak/behandling',
  });

  private readonly søkField = this.page.getByPlaceholder('F.nr./d-nr./saksnr.');

  private readonly søkButton = this.page.getByRole('button', { name: 'Søk' });

  private readonly visBehandlingButton = this.page.getByRole('button', {
    name: 'Vis behandling',
  });

  private readonly gåTilForsidenLink = this.page.getByRole('link', {
    name: 'Gå til forsiden',
  });

  constructor(page: Page) {
    super(page);
  }

  /**
   * Navigate to the main Melosys page
   */
  async goto(): Promise<void> {
    await super.goto(MELOSYS_URL);
  }

  /**
   * Click "Opprett ny sak/behandling" button
   * This will navigate to the "Opprett ny sak" page
   */
  async klikkOpprettNySak(): Promise<void> {
    await this.opprettNySakButton.click();
  }

  /**
   * Navigate to main page and click "Opprett ny sak" in one step
   * Convenience method for common workflow
   */
  async gotoOgOpprettNySak(): Promise<void> {
    await this.goto();
    await this.klikkOpprettNySak();
  }

  /**
   * Verify main page is loaded
   * Checks that the "Opprett ny sak" button is visible
   */
  async verifiserHovedside(): Promise<void> {
    await this.waitForElement(this.opprettNySakButton);
  }

  /**
   * Search for a user by their fødselsnummer, d-nummer, or saksnummer
   *
   * @param søkeord - Search term (fnr/d-nr/saksnr)
   */
  async søkEtterBruker(søkeord: string): Promise<void> {
    await this.søkField.click();
    await this.søkField.fill(søkeord);
    await this.søkButton.click();
  }

  /**
   * Click "Vis behandling" button after searching
   */
  async klikkVisBehandling(): Promise<void> {
    await this.visBehandlingButton.click();
  }

  /**
   * Click "Gå til forsiden" link to return to main page
   */
  async gåTilForsiden(): Promise<void> {
    await this.gåTilForsidenLink.click();
  }

  /**
   * Open the first case whose link text contains the given substring. The
   * hovedside link is rendered as "<NAVN> - <fnr>", so passing BRUKERNAVN_VALID
   * (or USER_ID_VALID, or any unique substring of the link) will match.
   *
   * @param søketekst - Substring to match in the link text
   */
  async åpneSak(søketekst: string): Promise<void> {
    const lenke = this.page.getByRole('link', { name: new RegExp(søketekst) }).first();
    await lenke.waitFor({ state: 'visible', timeout: TIMEOUT_LONG });
    await lenke.click();
  }

  async åpneAarsavregningForSaksnummer(saksnummer: string): Promise<void> {
    const lenker = this.page
      .locator(`a[href*="${saksnummer}"]`)
      .filter({ hasText: /Årsavregning/ });

    await expect(lenker).toHaveCount(1, { timeout: TIMEOUT_LONG });
    await this.åpneBehandlingslenke(lenker.first());
  }

  /**
   * Klikk en behandlingslenke og vent til web har hentet behandlingen. melosys-api endrer
   * status fra OPPRETTET til UNDER_BEHANDLING i det kallet når oppgaven er tildelt
   * saksbehandleren, så en DB-assert før kallet er ferdig kan lese OPPRETTET.
   *
   * @returns behandlingID fra lenken
   */
  async åpneBehandlingslenke(lenke: Locator): Promise<string> {
    const href = await lenke.getAttribute('href');
    const behandlingId = href?.match(/behandlingID=(\d+)/)?.[1];
    expect(behandlingId, `Fant ikke behandlingID i lenken: ${href}`).toBeTruthy();

    const behandlingHentet = this.page.waitForResponse(
      r => r.request().method() === 'GET' && new URL(r.url()).pathname.endsWith(`/api/behandlinger/${behandlingId}`),
      { timeout: TIMEOUT_API },
    );
    await lenke.click();
    const svar = await behandlingHentet;
    expect(svar.ok(), `GET ${svar.url()} svarte ${svar.status()}`).toBeTruthy();
    return behandlingId!;
  }

  /**
   * Wait for a behandling link in the saksoversikt, reloading if it is not there yet.
   *
   * The saksoversikt rows are fetched via an async API call AFTER the page's
   * DOMContentLoaded (BasePage.goto only awaits 'domcontentloaded'), so the row
   * for a just-created or just-decided behandling can lag behind the navigation.
   * A bare locator with the default 10s timeout therefore races on a loaded CI
   * runner. This waits for the link, and if it does not appear, reloads the
   * saksoversikt and retries until the time budget is spent. Reloading is safe
   * here because the hovedside is a normal page, not the client-side step wizard.
   *
   * @param link - Locator identifying the link
   * @param beskrivelse - Description used in timeout errors
   * @param timeout - Total budget across reloads in ms (default 45000)
   */
  private async ventPåLenkeMedReload(
    link: Locator,
    beskrivelse: string,
    timeout: number
  ): Promise<Locator> {
    const deadline = Date.now() + timeout;
    for (let forsøk = 1; ; forsøk++) {
      try {
        await link.waitFor({ state: 'visible', timeout: 8000 });
        return link;
      } catch {
        if (Date.now() >= deadline) {
          throw new Error(
            `Fant ikke behandlingslenke "${beskrivelse}" i saksoversikten innen ${timeout}ms`
          );
        }
        console.log(
          `⏳ Behandlingslenke ikke synlig (forsøk ${forsøk}), laster saksoversikten på nytt...`
        );
        await this.page.reload();
        await this.page.waitForLoadState('domcontentloaded');
      }
    }
  }

  /** Locate a behandling link by accessible name. */
  private async finnBehandlingslenke(navn: string | RegExp, timeout: number): Promise<Locator> {
    const link = this.page.getByRole('link', { name: navn }).first();
    return this.ventPåLenkeMedReload(link, String(navn), timeout);
  }

  /**
   * Open a behandling from the saksoversikt by matching the link's accessible name.
   * Robust against the async saksoversikt-loading race — see finnBehandlingslenke.
   *
   * @param navn - Accessible name (substring) or RegExp identifying the link
   * @param timeout - Total budget across reloads in ms (default 45000)
   */
  async åpneBehandling(navn: string | RegExp, timeout = 45000): Promise<void> {
    const link = await this.finnBehandlingslenke(navn, timeout);
    await link.click();
  }

  async åpneBehandlingMedId(behandlingId: number | string, timeout = 45000): Promise<void> {
    const link = this.page
      .locator(
        `a[href*="behandlingID=${behandlingId}&"], a[href$="behandlingID=${behandlingId}"]`
      )
      .first();
    await this.ventPåLenkeMedReload(link, `behandlingID=${behandlingId}`, timeout);
    await link.click();
  }

  /**
   * Wait for a behandling link to appear in the saksoversikt and return it.
   * Use for assertions (e.g., that an auto-created årsavregning shows up) where
   * the row may lag behind navigation. Robust against the loading race via reload.
   *
   * @param navn - Accessible name (substring) or RegExp identifying the link
   * @param timeout - Total budget across reloads in ms (default 45000)
   */
  async ventPåBehandlingslenke(navn: string | RegExp, timeout = 45000): Promise<Locator> {
    return this.finnBehandlingslenke(navn, timeout);
  }

  /**
   * Plukk neste ledige sak med saksplukkeren («Behandle sak») på forsiden. Brukes når oppgaven ikke er
   * tildelt saksbehandleren, for eksempel når svar på anmodning om unntak er mottatt.
   */
  async plukkSak(valg: { sakstype: string; sakstema: string; behandlingstema: string }): Promise<void> {
    const saksplukker = this.page.locator('.saksplukker');
    await saksplukker.getByLabel('Sakstype').selectOption({ label: valg.sakstype });
    await saksplukker.getByLabel('Sakstema').selectOption({ label: valg.sakstema });
    await saksplukker.getByLabel('Behandlingstema').selectOption({ label: valg.behandlingstema });
    await saksplukker.getByRole('button', { name: 'Behandle sak' }).click();
    await this.page.waitForURL(/saksbehandling/);
    await this.page.waitForLoadState('networkidle');
    console.log(`✅ Plukket sak: ${valg.behandlingstema}`);
  }
}
