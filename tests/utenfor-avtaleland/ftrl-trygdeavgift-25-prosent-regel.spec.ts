import { Page, expect } from '@playwright/test';
import { test } from '../../fixtures';
import { AuthHelper } from '../../helpers/auth-helper';
import { HovedsidePage } from '../../pages/hovedside.page';
import { OpprettNySakPage } from '../../pages/opprett-ny-sak/opprett-ny-sak.page';
import { MedlemskapPage } from '../../pages/behandling/medlemskap.page';
import { ArbeidsforholdPage } from '../../pages/behandling/arbeidsforhold.page';
import { LovvalgPage } from '../../pages/behandling/lovvalg.page';
import { ResultatPeriodePage } from '../../pages/behandling/resultat-periode.page';
import { TrygdeavgiftPage } from '../../pages/trygdeavgift/trygdeavgift.page';
import { VedtakPage } from '../../pages/vedtak/vedtak.page';
import {
  AARSAK,
  BEHANDLINGSTEMA,
  SAKSTEMA,
  SAKSTYPER,
  USER_ID_VALID,
} from '../../pages/shared/constants';

import { UnleashHelper } from '../../helpers/unleash-helper';
import { hentMinstebeløp } from '../../helpers/trygdeavgift-beregning-helper';

/** Året perioden i testene ligger i. Minstebeløpet hentes for samme år. */
const TESTÅR = new Date().getFullYear();

/**
 * FTRL Trygdeavgift — 25%-regelen og minstebeløp
 *
 * Spec: specs/ftrl-trygdeavgift-25-prosent-regel.md
 *
 * Tester scenarioer for trygdeavgiftsberegning med 25%-regelen:
 * 1. 25%-regelen begrenser avgiften (sats viser *, dekning helsedel/pensjonsdel)
 * 2. 25%-regelen med Full dekning (pliktig medlem, § 2-1)
 * 3. Inntekt under minstebeløpet (sats viser **, avgift 0 nkr)
 *
 * Minstebeløp-sensitive tester henter faktisk minstebeløp via hentMinstebeløp()
 * for å være robuste mot G-justering år for år.
 *
 * Oppsett scenario 1 og 3:
 * - Dekning: FTRL_2_9_FØRSTE_LEDD_C_HELSE_PENSJON (§ 2-8 a, frivillig)
 * - Periode: Inneværende år (tidl. år gir bare årsavregning-melding)
 * - Toggle: melosys.trygdeavgift.25-prosentregel
 *
 * Oppsett scenario 2:
 * - Dekning: FULL_DEKNING_FTRL (§ 2-1, pliktig)
 * - Tester pliktig-stien i BeregningService (fastsettAvgiftPliktigMed25prosentregel)
 */
test.describe('FTRL Trygdeavgift — 25%-regelen', () => {

  /** Felles oppsett: login, unleash, opprett sak, naviger til behandling */
  async function fellesOppsett(page: Page, request: any) {
    const unleash = new UnleashHelper(request);
    await unleash.enableFeature('melosys.trygdeavgift.25-prosentregel');

    const auth = new AuthHelper(page);
    await auth.login();

    const hovedside = new HovedsidePage(page);
    const opprettSak = new OpprettNySakPage(page);

    await hovedside.gotoOgOpprettNySak();
    await opprettSak.opprettStandardSak(USER_ID_VALID);
    await opprettSak.assertions.verifiserBehandlingOpprettet();

    await page.getByRole('link', { name: 'TRIVIELL KARAFFEL -' }).click();
    return { opprettSak };
  }

  /** Frivillig medlem: Helse+Pensjon-dekning med § 2-8 a
   *  Bruker full årsperiode (01.01-31.12) for stabile beregninger.
   *  NB: currentYearPeriod varierer i lengde (6 mnd fremover), som
   *  påvirker om inntekt havner over/under minstebeløpet.
   *
   *  Perioder-steget foreslår pensjonsdelen fra dagens dato. Med
   *  `pensjonsdelHeleÅret` innvilges helse- og pensjonsdel for hele året i stedet.
   */
  async function opprettSakFrivilligHelsePensjon(
    page: Page,
    request: any,
    { pensjonsdelHeleÅret = false } = {},
  ): Promise<TrygdeavgiftPage> {
    await fellesOppsett(page, request);

    const medlemskap = new MedlemskapPage(page);
    const arbeidsforhold = new ArbeidsforholdPage(page);
    const lovvalg = new LovvalgPage(page);
    const resultatPeriode = new ResultatPeriodePage(page);

    const year = new Date().getFullYear();
    await medlemskap.velgPeriode(`01.01.${year}`, `31.12.${year}`);
    await medlemskap.velgFlereLandIkkeKjentHvilke();
    await medlemskap.velgTrygdedekning('FTRL_2_9_FØRSTE_LEDD_C_HELSE_PENSJON');
    await medlemskap.klikkBekreftOgFortsett();

    await arbeidsforhold.fyllUtArbeidsforhold('Ståles Stål AS');

    await lovvalg.velgBestemmelse('FTRL_KAP2_2_8_FØRSTE_LEDD_A');
    await lovvalg.svarJaPaaFørsteSpørsmål();
    await lovvalg.svarJaPaaSpørsmålIGruppe('Har søker vært medlem i minst');
    await lovvalg.svarJaPaaSpørsmålIGruppe('Har søker nær tilknytning til');
    await lovvalg.klikkBekreftOgFortsett();

    await resultatPeriode.ventPåSideLastet();
    if (pensjonsdelHeleÅret) {
      await resultatPeriode.innvilgÉnPeriode(
        `01.01.${year}`, `31.12.${year}`, 'FTRL_2_9_FØRSTE_LEDD_C_HELSE_PENSJON'
      );
    } else {
      await resultatPeriode.fyllUtResultatPeriode('INNVILGET');
    }

    const trygdeavgift = new TrygdeavgiftPage(page);
    await trygdeavgift.ventPåSideLastet();
    return trygdeavgift;
  }

  /** Pliktig medlem: Full dekning med § 2-1 (midlertidig arbeid)
   *  Bruker full årsperiode for stabile beregninger (som frivillig).
   */
  async function opprettSakPliktigFullDekning(page: Page, request: any): Promise<TrygdeavgiftPage> {
    await fellesOppsett(page, request);

    const medlemskap = new MedlemskapPage(page);
    const arbeidsforhold = new ArbeidsforholdPage(page);
    const lovvalg = new LovvalgPage(page);
    const resultatPeriode = new ResultatPeriodePage(page);

    const year = new Date().getFullYear();
    await medlemskap.velgPeriode(`01.01.${year}`, `31.12.${year}`);
    await medlemskap.velgFlereLandIkkeKjentHvilke();
    await medlemskap.velgTrygdedekning('FULL_DEKNING_FTRL');
    await medlemskap.klikkBekreftOgFortsett();

    await arbeidsforhold.fyllUtArbeidsforhold('Ståles Stål AS');

    // § 2-1 Lovvalg: bestemmelse + situasjon + spørsmål
    await lovvalg.velgBestemmelse('FTRL_KAP2_2_1');
    await lovvalg.velgBrukersSituasjon('MIDLERTIDIG_ARBEID_2_1_FJERDE_LEDD');
    await lovvalg.svarJaPaaFørsteSpørsmål();
    await lovvalg.svarJaPaaSpørsmål([
      'Er søkers arbeidsoppdrag i',
      'Plikter arbeidsgiver å betale',
      'Har søker lovlig opphold i'
    ]);
    await lovvalg.klikkBekreftOgFortsett();

    // Full dekning har én periode (ingen helse/pensjon-split)
    await resultatPeriode.ventPåSideLastet();
    await resultatPeriode.fyllUtResultatPeriode('INNVILGET');

    const trygdeavgift = new TrygdeavgiftPage(page);
    await trygdeavgift.ventPåSideLastet();
    return trygdeavgift;
  }

  test('25%-regelen begrenser avgiften', async ({ page, request }) => {
    test.setTimeout(120000);
    // Pensjonsdel for hele året, så beregningsregelen ikke avhenger av kjøredatoen.
    const trygdeavgift = await opprettSakFrivilligHelsePensjon(page, request, { pensjonsdelHeleÅret: true });

    // Litt over minstebeløpet, men lav nok til at 25%-regelen treffer.
    // Ratio 1.21 speiler det forholdet som fungerte med tidligere hardkodet
    // verdi (10000 kr/md ved minstebeløp ~99k/år).
    const månedligMinstebeløp = Math.floor((await hentMinstebeløp(request, TESTÅR)) / 12);
    const månedsinntekt = String(Math.floor(månedligMinstebeløp * 1.21));

    await trygdeavgift.velgSkattepliktig(false);
    await trygdeavgift.velgInntektskilde('INNTEKT_FRA_UTLANDET');
    await trygdeavgift.velgBetalesAga(false);
    await trygdeavgift.fyllInnBruttoinntektMedApiVent(månedsinntekt);

    await trygdeavgift.assertions.verifiserTrygdeavgiftBeregnet();
    await trygdeavgift.assertions.verifiserSatsKolonne(0, '*');
    await trygdeavgift.assertions.verifiserForklaringstekst(
      'Beregnet etter 25 %-regelen'
    );

    // Frivillig helse+pensjon: dekning splittes i helsedel og pensjonsdel
    await trygdeavgift.assertions.verifiserDekningKolonne(0, /Helsedel/);
    await trygdeavgift.assertions.verifiserDekningKolonne(1, /Pensjonsdel/);

    await trygdeavgift.klikkBekreftOgFortsett();

    // Verifiser at backend har lagret riktig BEREGNINGSREGEL — dette er grunnlaget
    // for at dokgen-mapperne i melosys-api PR #3333 sender riktige DTO-felter
    // (beregningsregel + minstebeløp) til brevmalen.
    await trygdeavgift.assertions.verifiserDbTrygdeavgiftsperioder([
      { beregningsregel: 'TJUEFEM_PROSENT_REGEL', trygdesatsErNull: true, avgiftsdel: 'HELSE' },
      { beregningsregel: 'TJUEFEM_PROSENT_REGEL', trygdesatsErNull: true, avgiftsdel: 'PENSJON' },
    ]);

    const vedtak = new VedtakPage(page);
    await vedtak.klikkFattVedtak();
  });

  test('25%-regelen med Full dekning — pliktig medlem', async ({ page, request }) => {
    test.setTimeout(120000);
    const trygdeavgift = await opprettSakPliktigFullDekning(page, request);

    // Litt over minstebeløpet, men lav nok til at 25%-regelen treffer.
    // Ratio 1.21 speiler det forholdet som fungerte med tidligere hardkodet
    // verdi (10000 kr/md ved minstebeløp ~99k/år).
    const månedligMinstebeløp = Math.floor((await hentMinstebeløp(request, TESTÅR)) / 12);
    const månedsinntekt = String(Math.floor(månedligMinstebeløp * 1.21));

    await page.waitForLoadState('networkidle');
    await trygdeavgift.velgSkattepliktig(false);
    await trygdeavgift.velgInntektskilde('ARBEIDSINNTEKT');
    await trygdeavgift.fyllInnBruttoinntektMedApiVent(månedsinntekt);

    await trygdeavgift.assertions.verifiserTrygdeavgiftBeregnet();
    await trygdeavgift.assertions.verifiserSatsKolonne(0, '*');
    await trygdeavgift.assertions.verifiserForklaringstekst(
      'Beregnet etter 25 %-regelen'
    );

    await trygdeavgift.klikkBekreftOgFortsett();

    // Full dekning (pliktig § 2-1): kun én periode, ingen helse/pensjon-split.
    // AVGIFTSDEL er typisk null for full dekning. TRYGDESATS er null pga 25%-regel.
    await trygdeavgift.assertions.verifiserDbTrygdeavgiftsperioder([
      { beregningsregel: 'TJUEFEM_PROSENT_REGEL', trygdesatsErNull: true, avgiftsdel: null },
    ]);

    const vedtak = new VedtakPage(page);
    await vedtak.klikkFattVedtak();
  });

  test('inntekt under minstebeløpet — avgift 0 kr', async ({ page, request }) => {
    test.setTimeout(120000);
    const trygdeavgift = await opprettSakFrivilligHelsePensjon(page, request);

    // Henter faktisk minstebeløp fra melosys-trygdeavgift-beregning og legger oss
    // trygt under, slik at testen tåler G-justering år for år.
    const månedligMinstebeløp = Math.floor((await hentMinstebeløp(request, TESTÅR)) / 12);
    const månedsinntekt = String(månedligMinstebeløp - 100);

    await trygdeavgift.velgSkattepliktig(false);
    await trygdeavgift.velgInntektskilde('INNTEKT_FRA_UTLANDET');
    await trygdeavgift.velgBetalesAga(false);
    await trygdeavgift.fyllInnBruttoinntektMedApiVent(månedsinntekt);

    // Under minstebeløpet: ingen tabell vises, kun infomelding.
    await expect(
      page.getByRole('heading', { name: 'Foreløpig beregnet trygdeavgift' })
    ).toBeVisible({ timeout: 10000 });
    await expect(page.getByText(/inntekten er under minstebeløpet/i)).toBeVisible();

    await trygdeavgift.klikkBekreftOgFortsett();

    // Antall rader og avgiftsdel bestemmes av melosys-trygdeavgift-beregning og testes der.
    await trygdeavgift.assertions.verifiserDbTrygdeavgiftsperioder(
      { beregningsregel: 'MINSTEBELØP', trygdesatsErNull: true }
    );

    const vedtak = new VedtakPage(page);
    await vedtak.klikkFattVedtak();
  });
});

/**
 * FTRL Pensjonist — 25%-regelen
 *
 * Dekker stegvelger 2 fra MELOSYS-7989: visning av 25%-regel for FTRL Pensjonist-saker.
 * Pensjonist-flyten har 5 steg (uten Virksomhet): Inngang → Bestemmelse → Perioder
 * → Trygdeavgift → Vedtak. Pliktig medlem etter § 2-5.
 */
test.describe('FTRL Pensjonist — 25%-regelen', () => {
  test('25%-regelen for FTRL Pensjonist', async ({ page, request }) => {
    test.setTimeout(120000);

    // Pensjonist-forskuddet beregnes for perioden «i dag → 31.12», som KRYMPER
    // utover året. Backend (MonthCalculator) teller startmåneden som brøk av
    // gjenstående dager, og avkorter IKKE minstebeløpet for delår.
    // Derfor kan vi ikke hardkode en månedsinntekt mot en 12-måneders antagelse:
    // gjør vi det, faller periodeinntekten under minstebeløpet senere på året og
    // beregningen blir MINSTEBELØP (`**`) i stedet for 25%-regel (`*`).
    // Skaler i stedet månedsinntekten mot gjenstående måneder slik at
    // periodeinntekten lander trygt inne i 25%-regel-båndet:
    //   minstebeløp (99 650) < periodeinntekt < minstebeløp / (1 − 0,25/sats)
    // Helsedel-sats for pensjon (HELSE_UTEN_SYKEPENGER, IKKE_SKATTEPLIKTIG,
    // PENSJON_UFØRETRYGD) er 9,1 % → øvre grense ≈ 156 700. Vi sikter på
    // 1,3 × minstebeløp (≈ 129 500), midt i båndet uansett kjøremåned.
    const minstebeløp = await hentMinstebeløp(request, TESTÅR);
    // Hele måneder ga 99 428 kr < minstebeløp 29.09 (3,07 mnd, ikke 4).
    const iDag = new Date();
    const dagerIMåneden = new Date(iDag.getFullYear(), iDag.getMonth() + 1, 0).getDate();
    const restMånederIÅret =
      (dagerIMåneden - iDag.getDate() + 1) / dagerIMåneden + (11 - iDag.getMonth());
    const månedsinntekt = String(
      Math.ceil((minstebeløp * 1.3) / restMånederIÅret),
    );

    const unleash = new UnleashHelper(request);
    await unleash.enableFeature('melosys.trygdeavgift.25-prosentregel');

    const auth = new AuthHelper(page);
    await auth.login();

    const hovedside = new HovedsidePage(page);
    const opprettSak = new OpprettNySakPage(page);

    await hovedside.gotoOgOpprettNySak();
    await opprettSak.fyllInnBrukerID(USER_ID_VALID);
    await opprettSak.velgSakstype(SAKSTYPER.FTRL);
    await opprettSak.velgSakstema(SAKSTEMA.MEDLEMSKAP_LOVVALG);
    await opprettSak.velgBehandlingstema(BEHANDLINGSTEMA.PENSJONIST);
    await opprettSak.velgAarsak(AARSAK.SØKNAD);
    await opprettSak.leggBehandlingIMine();
    await opprettSak.klikkOpprettNyBehandling();
    await opprettSak.assertions.verifiserBehandlingOpprettet();

    await page.getByRole('link', { name: 'TRIVIELL KARAFFEL -' }).click();

    // Inngang (Medlemskap) — frivillig helse+pensjon-dekning
    const medlemskap = new MedlemskapPage(page);
    await medlemskap.velgPeriode(`01.01.${TESTÅR}`, `31.12.${TESTÅR}`);
    await medlemskap.velgFlereLandIkkeKjentHvilke();
    await medlemskap.velgTrygdedekning('FTRL_2_9_FØRSTE_LEDD_C_HELSE_PENSJON');
    await medlemskap.klikkBekreftOgFortsett();

    // Bestemmelse (Lovvalg) — § 2-8 første ledd bokstav d (pensjonist)
    const lovvalg = new LovvalgPage(page);
    await lovvalg.velgBestemmelse('FTRL_KAP2_2_8_FØRSTE_LEDD_D');
    await lovvalg.svarJaPaaFørsteSpørsmål();
    await lovvalg.svarJaPaaSpørsmålIGruppe('Mottar søker pensjon');
    await lovvalg.svarJaPaaSpørsmålIGruppe('Har søker minst 30 års medlemskap');
    await lovvalg.svarJaPaaSpørsmålIGruppe('Har søker minst 10 års medlemskap');
    await lovvalg.svarJaPaaSpørsmålIGruppe('Har søker nær tilknytning');
    await lovvalg.klikkBekreftOgFortsett();

    // Perioder — default-verdier (Innvilget/Avslått/Innvilget) er gyldige for
    // pensjonist + helse/pensjon-dekning. Bare bekreft og gå videre.
    const resultatPeriode = new ResultatPeriodePage(page);
    await resultatPeriode.ventPåSideLastet();
    await resultatPeriode.klikkBekreftOgFortsett();

    const trygdeavgift = new TrygdeavgiftPage(page);
    await trygdeavgift.ventPåSideLastet();
    await trygdeavgift.velgSkattepliktig(false);
    await trygdeavgift.velgInntektskilde('PENSJON');
    await trygdeavgift.fyllInnBruttoinntektMedApiVent(månedsinntekt);

    await trygdeavgift.assertions.verifiserTrygdeavgiftBeregnet();
    await trygdeavgift.assertions.verifiserSatsKolonne(0, '*');
    await trygdeavgift.assertions.verifiserForklaringstekst(
      'Beregnet etter 25 %-regelen'
    );

    await trygdeavgift.klikkBekreftOgFortsett();

    // Frivillig pensjonist § 2-8 d med helse+pensjon-dekning: kun helsedel betales
    // (pensjonsdel utgår siden søker allerede mottar pensjon → 1 periode med HELSE).
    await trygdeavgift.assertions.verifiserDbTrygdeavgiftsperioder([
      { beregningsregel: 'TJUEFEM_PROSENT_REGEL', trygdesatsErNull: true, avgiftsdel: 'HELSE' },
    ]);

    const vedtak = new VedtakPage(page);
    await vedtak.klikkFattVedtak();
  });
});
