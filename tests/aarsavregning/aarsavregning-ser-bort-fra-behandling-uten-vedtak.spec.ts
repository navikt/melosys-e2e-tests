import {expect, test} from '../../fixtures';
import type {Page} from '@playwright/test';
import {execSync} from 'node:child_process';
import {AuthHelper} from '../../helpers/auth-helper';
import {HovedsidePage} from '../../pages/hovedside.page';
import {OpprettNySakPage} from '../../pages/opprett-ny-sak/opprett-ny-sak.page';
import {MedlemskapPage} from '../../pages/behandling/medlemskap.page';
import {ArbeidsforholdPage} from '../../pages/behandling/arbeidsforhold.page';
import {LovvalgPage} from '../../pages/behandling/lovvalg.page';
import {ResultatPeriodePage} from '../../pages/behandling/resultat-periode.page';
import {BehandlingPage} from '../../pages/behandling/behandling.page';
import {TrygdeavgiftPage} from '../../pages/trygdeavgift/trygdeavgift.page';
import {VedtakPage} from '../../pages/vedtak/vedtak.page';
import {FORRIGE_AAR, USER_ID_VALID} from '../../pages/shared/constants';
import {UnleashHelper} from '../../helpers/unleash-helper';
import {AdminApiHelper, runAndWaitForProcessInstances, waitForProcessInstances} from '../../helpers/api-helper';
import {publishSkattehendelse} from '../../helpers/skattehendelse-helper';
import {TestPeriods, TestPeriodsISO} from '../../helpers/date-helper';
import {withDatabase} from '../../helpers/db-helper';

/**
 * MELOSYS-8332: årsavregningen ser bort fra behandlinger uten vedtak.
 *
 * En behandling som avsluttes fra behandlingsmenyen («Søknaden er innvilget») får resultattypen
 * MEDLEM_I_FOLKETRYGDEN og beholder trygdeavgiften, men får ingen rad i VEDTAK_METADATA, fordi
 * vedtaket er fattet utenfor Melosys. Fag har avgjort at en slik behandling aldri skal
 * årsavregnes. Testen viser regelen i de to automatiske flytene man kan trigge i e2e:
 *
 *  1. Skattehendelse fra Kafka for året → ingen årsavregning.
 *  2. Jobben for ikke-skattepliktige for året → finner ikke saken.
 *  3. Kontroll: når saksbehandler så fatter vedtak i en ny vurdering, finner jobben saken, og
 *     årsavregningen bygger på vedtaket.
 *
 * Før 8332 (api før b084d5047c) feiler steg 1 og 2: begge oppretter årsavregning på grunnlag av
 * menybehandlingen.
 *
 * Togglen melosys.faktureringskomponenten.ikke-tidligere-perioder er av mens vedtaket i den nye
 * vurderingen fattes, slik at årsavregningen kommer fra jobben og ikke fra vedtaket
 * (OppretteÅrsavregningVedEndring, MELOSYS-8353).
 */

const PERIODE = TestPeriods.previousYearPeriod;
const PERIODE_ISO = TestPeriodsISO.previousYearPeriod;

/** Fyller ut førstegangsbehandlingen til vedtakssteget: FTRL § 2-8 a, ikke-skattepliktig, avgift i forrige år. */
async function fyllUtTilVedtakssteget(page: Page): Promise<void> {
    const hovedside = new HovedsidePage(page);
    const opprettSak = new OpprettNySakPage(page);
    const medlemskap = new MedlemskapPage(page);
    const arbeidsforhold = new ArbeidsforholdPage(page);
    const lovvalg = new LovvalgPage(page);
    const resultatPeriode = new ResultatPeriodePage(page);
    const trygdeavgift = new TrygdeavgiftPage(page);

    await hovedside.gotoOgOpprettNySak();
    await runAndWaitForProcessInstances(
        page.request,
        async () => {
            await opprettSak.opprettStandardSak(USER_ID_VALID);
            await opprettSak.assertions.verifiserBehandlingOpprettet();
        },
        {timeoutSeconds: 30}
    );
    await hovedside.goto();
    await hovedside.åpneBehandling('TRIVIELL KARAFFEL -');

    await medlemskap.velgPeriode(PERIODE.start, PERIODE.end);
    await medlemskap.velgLand('Afghanistan');
    await medlemskap.velgTrygdedekning('FTRL_2_9_FØRSTE_LEDD_C_HELSE_PENSJON');
    await medlemskap.klikkBekreftOgFortsett();

    await arbeidsforhold.fyllUtArbeidsforhold('Ståles Stål AS');

    await lovvalg.velgBestemmelse('FTRL_KAP2_2_8_FØRSTE_LEDD_A');
    await lovvalg.svarJaPaaFørsteSpørsmål();
    await lovvalg.svarJaPaaSpørsmålIGruppe('Har søker vært medlem i minst');
    await lovvalg.svarJaPaaSpørsmålIGruppe('Har søker nær tilknytning til');
    await lovvalg.klikkBekreftOgFortsett();

    await resultatPeriode.fyllUtResultatPeriode('INNVILGET');

    await trygdeavgift.ventPåSideLastet();
    await trygdeavgift.velgSkattepliktig(false);
    await trygdeavgift.velgInntektskilde('INNTEKT_FRA_UTLANDET');
    await trygdeavgift.velgBetalesAga(false);
    await trygdeavgift.fyllInnBruttoinntektMedApiVent('100000');
    await trygdeavgift.klikkBekreftOgFortsett();
}

/** Behandlingsmeny → Avslutt behandling → Søknaden er innvilget → Bekreft, uten å fatte vedtak. */
async function avsluttFraBehandlingsmenyen(page: Page, behandlingId: string): Promise<void> {
    await page.getByRole('button', {name: 'Behandlingsmeny'}).click();
    await page.getByRole('button', {name: 'Avslutt behandling'}).click();
    await page.getByRole('button', {name: 'Søknaden er innvilget'}).click();

    const svar = page.waitForResponse(
        (r) => r.url().includes(`/behandlinger/${behandlingId}/resultat/type`) && r.request().method() === 'POST'
    );
    await page.getByRole('button', {name: 'Bekreft', exact: true}).click();
    expect((await svar).ok(), 'POST /resultat/type skal lykkes').toBe(true);
}

type Behandlingsrad = {STATUS: string; RESULTAT_TYPE: string; VEDTAK: number; AVGIFTSPERIODER: number};

async function hentBehandling(behandlingId: string): Promise<Behandlingsrad> {
    return await withDatabase(async (db) => {
        const rad = await db.queryOne<Behandlingsrad>(
            `SELECT b.STATUS, br.RESULTAT_TYPE,
                    (SELECT COUNT(*) FROM VEDTAK_METADATA vm WHERE vm.BEHANDLINGSRESULTAT_ID = b.ID) AS VEDTAK,
                    (SELECT COUNT(*) FROM TRYGDEAVGIFTSPERIODE t
                       JOIN MEDLEMSKAPSPERIODE m ON m.ID = t.MEDLEMSKAPSPERIODE_ID
                      WHERE m.BEHANDLINGSRESULTAT_ID = b.ID) AS AVGIFTSPERIODER
               FROM BEHANDLING b JOIN BEHANDLINGSRESULTAT br ON br.BEHANDLING_ID = b.ID
              WHERE b.ID = :id`,
            {id: behandlingId}
        );
        expect(rad, `Behandling ${behandlingId} skal finnes`).not.toBeNull();
        return rad!;
    });
}

async function hentÅrsavregninger(): Promise<{BEHANDLING_ID: number; AAR: number; TIDLIGERE_RESULTAT_ID: number | null}[]> {
    return await withDatabase(async (db) =>
        db.query(
            `SELECT a.BEHANDLINGSRESULTAT_ID AS BEHANDLING_ID, a.AAR, a.TIDLIGERE_RESULTAT_ID
               FROM AARSAVREGNING a ORDER BY a.BEHANDLINGSRESULTAT_ID`,
            {}
        )
    );
}

async function antallÅrsavregningsbehandlinger(): Promise<number> {
    return await withDatabase(async (db) => {
        const rad = await db.queryOne<{N: number}>(
            "SELECT COUNT(*) AS N FROM BEHANDLING WHERE BEH_TYPE = 'ÅRSAVREGNING'",
            {}
        );
        return Number(rad!.N);
    });
}

/** Sant når melosys-api har logget `tekst` etter `siden`. */
function apiHarLogget(tekst: string, siden: Date): boolean {
    const logg = execSync(`docker logs melosys-api --since ${siden.toISOString()} 2>&1`, {
        encoding: 'utf-8',
        maxBuffer: 10 * 1024 * 1024,
    });
    return logg.includes(tekst);
}

test.describe('Årsavregning ser bort fra behandling uten vedtak (MELOSYS-8332)', () => {
    test('behandling avsluttet fra behandlingsmenyen gir ingen årsavregning, vedtak i ny vurdering gir', async ({
        page,
        request,
    }) => {
        test.setTimeout(240_000);
        const auth = new AuthHelper(page);
        const unleash = new UnleashHelper(request);
        const adminApi = new AdminApiHelper();
        const hovedside = new HovedsidePage(page);
        const opprettSak = new OpprettNySakPage(page);
        const behandling = new BehandlingPage(page);
        const trygdeavgift = new TrygdeavgiftPage(page);
        const vedtak = new VedtakPage(page);

        await unleash.disableFeature('melosys.faktureringskomponenten.ikke-tidligere-perioder');
        await auth.login();

        // --- Gitt: førstegangsbehandling med avgift for forrige år, avsluttet fra behandlingsmenyen ---
        await fyllUtTilVedtakssteget(page);
        const menybehandlingId = new URL(page.url()).searchParams.get('behandlingID');
        expect(menybehandlingId, 'behandlingID skal stå i URL-en').not.toBeNull();

        await avsluttFraBehandlingsmenyen(page, menybehandlingId!);
        await waitForProcessInstances(page.request, 30);

        const menybehandling = await hentBehandling(menybehandlingId!);
        console.log(`🔍 Menybehandling ${menybehandlingId}: ${JSON.stringify(menybehandling)}`);
        expect(menybehandling.STATUS, 'Menybehandlingen skal være avsluttet').toBe('AVSLUTTET');
        expect(menybehandling.RESULTAT_TYPE).toBe('MEDLEM_I_FOLKETRYGDEN');
        expect(Number(menybehandling.VEDTAK), 'Menybehandlingen skal ikke ha vedtaksmetadata').toBe(0);
        expect(Number(menybehandling.AVGIFTSPERIODER), 'Menybehandlingen skal ha trygdeavgift').toBeGreaterThan(0);

        await unleash.enableFeature('melosys.faktureringskomponenten.ikke-tidligere-perioder');

        // --- 1. Skattehendelse for året: ingen årsavregning ---
        // Før 8332 oppretter consumeren en årsavregningsprosess; etter 8332 logger den at ingen sak
        // har trygdeavgift. Vi venter på det som kommer først, og krever at det er loggen.
        const førSkattehendelse = new Date(Date.now() - 2_000);
        publishSkattehendelse({gjelderPeriode: String(FORRIGE_AAR), identifikator: USER_ID_VALID, hendelsetype: 'NY'});
        const ingenSakLogg = `Fant ingen sak med trygdeavgift for aktør: ${USER_ID_VALID}`;
        await expect
            .poll(
                async () => apiHarLogget(ingenSakLogg, førSkattehendelse) || (await antallÅrsavregningsbehandlinger()) > 0,
                {message: 'Venter på at skattehendelsen er behandlet', timeout: 60_000}
            )
            .toBe(true);
        await waitForProcessInstances(page.request, 30);
        expect(await antallÅrsavregningsbehandlinger(), 'Skattehendelsen skal ikke gi årsavregning').toBe(0);
        expect(apiHarLogget(ingenSakLogg, førSkattehendelse), 'api skal logge at ingen sak har trygdeavgift').toBe(true);

        // --- 2. Jobben for ikke-skattepliktige for året: finner ikke saken ---
        await adminApi.finnIkkeSkattepliktigeSaker(request, PERIODE_ISO.start, PERIODE_ISO.end, true);
        const førsteJobb = await adminApi.waitForIkkeSkattepliktigeSakerJob(request, 60, 1000);
        await waitForProcessInstances(page.request, 30);
        expect(førsteJobb.antallFunnet ?? 0, 'Jobben skal ikke finne saken').toBe(0);
        expect(await antallÅrsavregningsbehandlinger(), 'Jobben skal ikke gi årsavregning').toBe(0);

        // --- 3. Kontroll: vedtak i ny vurdering → jobben finner saken, grunnlaget er vedtaket ---
        await unleash.disableFeature('melosys.faktureringskomponenten.ikke-tidligere-perioder');
        await hovedside.goto();
        await hovedside.klikkOpprettNySak();
        await runAndWaitForProcessInstances(
            page.request,
            () => opprettSak.opprettNyVurdering(USER_ID_VALID, 'SØKNAD'),
            {timeoutSeconds: 30}
        );
        await hovedside.goto();
        await page.getByRole('link', {name: 'TRIVIELL KARAFFEL -'}).first().click();
        // Uten denne ventingen hopper web tilbake til første steg når behandlingen er lastet,
        // og klikket på Trygdeavgift går tapt (sett på CI, der testen ikke har slowMo).
        await page.getByRole('heading', {name: 'Personopplysninger'}).waitFor({state: 'visible'});
        await page.waitForLoadState('networkidle');
        await behandling.gåTilTrygdeavgift();
        await trygdeavgift.ventPåSideLastet();
        await trygdeavgift.klikkBekreftOgFortsett();
        await expect(
            page.getByRole('combobox', {name: /^Oppgi grunn for nytt vedtak/}),
            'Etter trygdeavgift skal vedtakssteget for ny vurdering vises'
        ).toBeVisible({timeout: 15_000});

        const nyVurderingId = new URL(page.url()).searchParams.get('behandlingID');
        expect(nyVurderingId, 'behandlingID skal stå i URL-en').not.toBeNull();
        expect(nyVurderingId).not.toBe(menybehandlingId);

        await runAndWaitForProcessInstances(
            page.request,
            () => vedtak.fattVedtakForNyVurdering('FEIL_I_BEHANDLING'),
            {timeoutSeconds: 60}
        );
        const nyVurdering = await hentBehandling(nyVurderingId!);
        expect(Number(nyVurdering.VEDTAK), 'Den nye vurderingen skal ha vedtaksmetadata').toBe(1);
        expect(await antallÅrsavregningsbehandlinger(), 'Vedtaket skal ikke selv gi årsavregning (togglen er av)').toBe(0);

        await unleash.enableFeature('melosys.faktureringskomponenten.ikke-tidligere-perioder');
        await adminApi.finnIkkeSkattepliktigeSaker(request, PERIODE_ISO.start, PERIODE_ISO.end, true);
        const andreJobb = await adminApi.waitForIkkeSkattepliktigeSakerJob(request, 60, 1000);
        await waitForProcessInstances(page.request, 60);
        expect(andreJobb.antallProsessert, 'Jobben skal finne saken når den har et vedtak').toBe(1);

        const årsavregninger = await hentÅrsavregninger();
        console.log(`🔍 Årsavregninger: ${JSON.stringify(årsavregninger)}`);
        expect(årsavregninger, 'Én årsavregning').toHaveLength(1);
        expect(Number(årsavregninger[0].AAR)).toBe(FORRIGE_AAR);
        expect(
            String(årsavregninger[0].TIDLIGERE_RESULTAT_ID),
            'Årsavregningen skal bygge på vedtaket, ikke på menybehandlingen'
        ).toBe(nyVurderingId);
    });
});
