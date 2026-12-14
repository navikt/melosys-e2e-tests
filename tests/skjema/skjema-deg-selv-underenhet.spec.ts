import { test } from '../../fixtures';
import { SkjemaAuthHelper } from '../../helpers/skjema-auth-helper';
import { SoknadUtsendtArbeidstakerPage } from '../../pages/skjema/soknad-utsendt-arbeidstaker.page';
import { SkjemaMottakAssertions } from '../../pages/skjema/skjema-mottak.assertions';

/**
 * Arbeidsgiveren i søknaden skal være en underenhet. Oppgir arbeidstakeren orgnr til en
 * hovedenhet under «Annen arbeidsgiver», viser skjema-web underenhetene fra EREG, og den valgte
 * underenheten er arbeidsgiveren melosys-api mottar.
 *
 * Testbruker (TESTBRUKERE.md scenario 11): LANSEN 12928056706 oppgir Trygves Tømmer AS
 * 310000019 (juridisk enhet) og velger avd. Tromsø 310000035, som ikke er i Aa-reg-lista hans.
 */
test.describe('skjema-web → melosys-api: DEG SELV oppgir hovedenhet', () => {
  test('orgnr til en hovedenhet gir valg av underenhet, og underenheten sendes til melosys-api', async ({
    page,
  }) => {
    test.setTimeout(120000); // async Kafka-mottak + DB-polling

    const auth = new SkjemaAuthHelper(page);
    await auth.login('12928056706'); // LANSEN, arbeidstaker NOR → Frankrike

    const soknad = new SoknadUtsendtArbeidstakerPage(page);
    const { skjemaId, referanse } = await soknad.fyllUtOgSendInnMedUnderenhetAv('310000019', {
      orgnr: '310000035',
      navn: 'Trygves Tømmer AS avd. Tromsø',
    });
    console.log('📨 Søknad sendt:', { skjemaId, referanse });

    const mottak = new SkjemaMottakAssertions();
    const { saksnummer } = await mottak.ventPaaSakForSkjema(skjemaId);
    await mottak.verifiserSakOgBehandling(saksnummer);
    await mottak.verifiserArbeidsgiverOrgnr(skjemaId, '310000035');
    await mottak.ventPaaJournalpostForSkjema(skjemaId);
  });
});
