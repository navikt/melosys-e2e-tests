import { Page } from '@playwright/test';
import { test } from '../../fixtures';
import { AuthHelper } from '../../helpers/auth-helper';
import { runAndWaitForProcessInstances } from '../../helpers/api-helper';
import { hentNyVurdering } from '../../helpers/db-helper';
import { HovedsidePage } from '../../pages/hovedside.page';
import { OpprettNySakPage } from '../../pages/opprett-ny-sak/opprett-ny-sak.page';
import { EuEosPensjonistBehandlingPage } from '../../pages/behandling/eu-eos-pensjonist-behandling.page';
import { TrygdeavgiftPage } from '../../pages/trygdeavgift/trygdeavgift.page';
import { verifiserBehandlingSluttilstand } from '../../pages/shared/behandling-sluttilstand.assertions';
import { verifiserVedtaksmetadata } from '../../pages/shared/vedtaksmetadata.assertions';
import {
  AARSAK,
  BEHANDLINGSTEMA,
  SAKSTEMA,
  SAKSTYPER,
  USER_ID_VALID,
} from '../../pages/shared/constants';

/**
 * MELOSYS-8421: et vedtak i en ny vurdering for en EØS-pensjonist skal lagres som
 * ENDRINGSVEDTAK. Det første vedtaket i saken skal fortsatt være FØRSTEGANGSVEDTAK.
 *
 * Flyt: opprett EØS-pensjonistsak (sakstema trygdeavgift) → fyll ut periode, bostedsland
 * og trygdeavgift → «Bekreft og send» → opprett ny vurdering på samme sak → gå gjennom
 * de kopierte opplysningene → «Bekreft og send» igjen → begge iverksettingene går ferdig.
 *
 * Perioden ligger i inneværende år, så trygdeavgiftssteget viser feltene og ikke
 * varselet om at tidligere år fastsettes på årsavregning.
 */
const ÅR = new Date().getFullYear();
const FRA_OG_MED = `01.01.${ÅR}`;
const TIL_OG_MED = `31.12.${ÅR}`;
const BOSTEDSLAND = 'BE';
const INNTEKTSKILDE = 'PENSJON';
const BRUTTOINNTEKT_PER_MÅNED = '20000';
const IVERKSETT_PROSESS = 'IVERKSETT_EOS_PENSJONIST_AVGIFT';

function behandlingIdFraUrl(page: Page): string {
  const id = new URL(page.url()).searchParams.get('behandlingID');
  if (!id) {
    throw new Error(`Fant ikke behandlingID i URL-en: ${page.url()}`);
  }
  return id;
}

test.describe('EU/EØS pensjonist - ny vurdering (MELOSYS-8421)', () => {
  test('vedtak i ny vurdering lagres som ENDRINGSVEDTAK', async ({ page }) => {
    // To vedtak, en ny vurdering og to iverksettinger
    test.setTimeout(240000);

    const auth = new AuthHelper(page);
    await auth.login();

    const hovedside = new HovedsidePage(page);
    const opprettSak = new OpprettNySakPage(page);
    const pensjonist = new EuEosPensjonistBehandlingPage(page);
    const trygdeavgift = new TrygdeavgiftPage(page);

    // ── Første vedtak ──────────────────────────────────────────────────
    await hovedside.goto();
    await hovedside.klikkOpprettNySak();
    await opprettSak.fyllInnBrukerID(USER_ID_VALID);
    await opprettSak.velgSakstype(SAKSTYPER.EU_EOS);
    await opprettSak.velgSakstema(SAKSTEMA.TRYGDEAVGIFT);
    await opprettSak.velgBehandlingstema(BEHANDLINGSTEMA.PENSJONIST);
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
    await hovedside.åpneBehandling('TRIVIELL KARAFFEL -');
    await pensjonist.fyllUtPeriodeOgBostedsland(FRA_OG_MED, TIL_OG_MED, BOSTEDSLAND);
    const førsteBehandlingId = behandlingIdFraUrl(page);
    await pensjonist.klikkBekreftOgFortsett();

    await trygdeavgift.ventPåSideLastet();
    await trygdeavgift.velgSkattepliktig(false);
    await trygdeavgift.velgInntektskilde(INNTEKTSKILDE);
    await trygdeavgift.fyllInnBruttoinntektMedApiVent(BRUTTOINNTEKT_PER_MÅNED);
    await trygdeavgift.klikkBekreftOgFortsett();

    await pensjonist.assertions.verifiserBekreftOgSendSynlig();
    await runAndWaitForProcessInstances(page.request, () => pensjonist.klikkBekreftOgSend(), {
      timeoutSeconds: 60,
    });

    await verifiserBehandlingSluttilstand({
      behandlingId: førsteBehandlingId,
      forventetResultatType: 'FASTSATT_TRYGDEAVGIFT',
      forventetIverksettProsess: IVERKSETT_PROSESS,
    });

    // ── Ny vurdering ───────────────────────────────────────────────────
    await hovedside.goto();
    await hovedside.klikkOpprettNySak();
    await runAndWaitForProcessInstances(
      page.request,
      () => opprettSak.opprettNyVurdering(USER_ID_VALID, AARSAK.SØKNAD),
      { timeoutSeconds: 30 }
    );

    const nyVurderingId = await hentNyVurdering(førsteBehandlingId);
    await hovedside.goto();
    await hovedside.åpneBehandlingMedId(nyVurderingId);

    // Opplysningene er kopiert fra førstegangsbehandlingen: gå videre uten å endre dem
    await pensjonist.ventPåSideLastet();
    await pensjonist.klikkBekreftOgFortsett();
    await trygdeavgift.ventPåSideLastet();
    await trygdeavgift.klikkBekreftOgFortsett();

    await pensjonist.assertions.verifiserBekreftOgSendSynlig();
    await runAndWaitForProcessInstances(page.request, () => pensjonist.klikkBekreftOgSend(), {
      timeoutSeconds: 60,
    });

    await verifiserBehandlingSluttilstand({
      behandlingId: nyVurderingId,
      forventetResultatType: 'FASTSATT_TRYGDEAVGIFT',
      forventetIverksettProsess: IVERKSETT_PROSESS,
    });
    await verifiserVedtaksmetadata(førsteBehandlingId, { vedtakstype: 'FØRSTEGANGSVEDTAK' });
    await verifiserVedtaksmetadata(nyVurderingId, { vedtakstype: 'ENDRINGSVEDTAK' });
  });
});
