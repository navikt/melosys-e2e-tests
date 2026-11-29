import { APIRequestContext } from '@playwright/test';
import { USER_ID_VALID } from '../pages/shared/constants';

/**
 * Helper for managing melosys-mock test data
 *
 * The mock service provides endpoints for clearing test data:
 * - DELETE http://localhost:8083/testdata/clear
 *
 * Usage:
 *   await clearMockData(page.request);
 */

/**
 * A SED document stored in the RINA CPI mock
 */
export interface RinaDocumentInfo {
  caseId: string;
  documentId: string;
  sedType: string | null;
  content: Record<string, unknown>;
}

/**
 * Fetch stored SED documents from the RINA CPI mock.
 *
 * These are the documents that melosys-eessi has submitted to RINA via
 * POST /eux/cpi/buc/{id}/sed. They contain the full SED JSON content.
 *
 * @param request - Playwright APIRequestContext
 * @param sedType - Optional SED type filter (e.g., 'A008')
 * @returns Array of stored SED documents with full content
 */
export async function fetchStoredSedDocuments(
  request: APIRequestContext,
  sedType?: string
): Promise<RinaDocumentInfo[]> {
  const url = sedType
    ? `http://localhost:8083/testdata/verification/rina/documents?sedType=${sedType}`
    : 'http://localhost:8083/testdata/verification/rina/documents';

  const response = await request.get(url);

  if (!response.ok()) {
    throw new Error(`Failed to fetch stored SED documents: ${response.status()}`);
  }

  return await response.json();
}

/**
 * Find the newest NAV-format SED document that was not present in a previous snapshot.
 *
 * The RINA CPI mock stores documents in both NAV format (from melosys-eessi)
 * and EU format (from eux-rina-api). NAV format documents have `sed` and `sedVer`
 * at the root level.
 *
 * Usage:
 *   // Before the action that creates the SED:
 *   const before = await fetchStoredSedDocuments(request, 'A008');
 *   // ... perform action ...
 *   const sedContent = await findNewNavFormatSed(request, 'A008', before);
 */
export async function findNewNavFormatSed(
  request: APIRequestContext,
  sedType: string,
  before: RinaDocumentInfo[],
  timeoutMs = 30000
): Promise<Record<string, any>> {
  const beforeKeys = new Set(before.map(d => `${d.caseId}:${d.documentId}`));
  const pollInterval = 500;
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const after = await fetchStoredSedDocuments(request, sedType);
    const newDocs = after.filter(d => !beforeKeys.has(`${d.caseId}:${d.documentId}`));

    // Filter to NAV format (has 'sed' and 'sedVer' at root)
    const navFormatDocs = newDocs.filter(d => {
      const c = d.content as Record<string, any>;
      return c.sed !== undefined && c.sedVer !== undefined;
    });

    if (navFormatDocs.length > 0) {
      return navFormatDocs[navFormatDocs.length - 1].content as Record<string, any>;
    }

    console.log(`⏳ Waiting for NAV-format ${sedType} SED... (new docs: ${newDocs.length})`);
    await new Promise(resolve => setTimeout(resolve, pollInterval));
  }

  // Final attempt with detailed error
  const after = await fetchStoredSedDocuments(request, sedType);
  const newDocs = after.filter(d => !beforeKeys.has(`${d.caseId}:${d.documentId}`));
  const formats = newDocs.map(d => Object.keys(d.content).join(',')).join(' | ');
  throw new Error(
    `Timed out waiting for NAV-format ${sedType} document (${timeoutMs}ms). ` +
    `New docs: ${newDocs.length}, formats: [${formats}]`
  );
}

/**
 * Find the newest NAV-format SED document (full RinaDocumentInfo, incl. caseId)
 * that was not present in a previous snapshot.
 *
 * Like {@link findNewNavFormatSed}, but returns the whole document — needed when
 * the caller must know the RINA case id (`caseId` === rinaSaksnummer) of the
 * outgoing SED, e.g. to reply on the SAME BUC by injecting an inbound SED with
 * that rinaSaksnummer (the A001 → A002/A011 anmodning-om-unntak svar flow).
 */
export async function findNewRinaSedDocument(
  request: APIRequestContext,
  sedType: string,
  before: RinaDocumentInfo[],
  timeoutMs = 30000
): Promise<RinaDocumentInfo> {
  const beforeKeys = new Set(before.map(d => `${d.caseId}:${d.documentId}`));
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const after = await fetchStoredSedDocuments(request, sedType);
    const navFormatDocs = after.filter(d => {
      if (beforeKeys.has(`${d.caseId}:${d.documentId}`)) return false;
      const c = d.content as Record<string, any>;
      return c.sed !== undefined && c.sedVer !== undefined;
    });
    if (navFormatDocs.length > 0) {
      return navFormatDocs[navFormatDocs.length - 1];
    }
    await new Promise(resolve => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out waiting for NAV-format ${sedType} document (${timeoutMs}ms)`);
}

/**
 * A journalpost stored in the SAF mock.
 * Mirrors JournalpostModell in melosys-mock.
 */
export interface JournalpostInfo {
  journalpostId: string;
  tittel: string | null;
  journalposttype: 'INNGAAENDE' | 'UTGAAENDE' | 'NOTAT' | null;
  journalStatus: 'J' | 'MO' | 'M' | 'A' | null;
  sakId: string | null;
  eksternReferanseId: string | null;
  kanal: string | null;
  tilleggsoppltsninger: Array<{ nokkel: string | null; verdi: string | null }>;
  avsenderMottaker: {
    id?: string;
    type?: string;
    navn?: string;
    land?: string;
  };
}

/**
 * Fetch all journalposter stored in the SAF mock.
 *
 * @param request - Playwright APIRequestContext
 */
export async function fetchStoredJournalposter(
  request: APIRequestContext
): Promise<JournalpostInfo[]> {
  const response = await request.get('http://localhost:8083/testdata/verification/journalpost');
  if (!response.ok()) {
    throw new Error(`Failed to fetch journalposter: ${response.status()}`);
  }
  return response.json();
}

/**
 * Poll for a new UTGAAENDE journalpost that was not present in a previous snapshot.
 *
 * Used to verify that OpprettUtgaaendeJournalpostService in melosys-eessi ran
 * successfully after a SED was sent — i.e. the full Kafka sed-sendt loop completed.
 *
 * Usage:
 *   // Before vedtak:
 *   const jpBefore = await fetchStoredJournalposter(request);
 *   // ... fatt vedtak ...
 *   const jp = await findNewUtgaaendeJournalpost(request, jpBefore);
 *
 * @param request  - Playwright APIRequestContext
 * @param before   - Snapshot taken BEFORE vedtak
 * @param timeoutMs - Max polling time (default: 30s)
 */
export async function findNewUtgaaendeJournalpost(
  request: APIRequestContext,
  before: JournalpostInfo[],
  timeoutMs = 30000
): Promise<JournalpostInfo | null> {
  const beforeIds = new Set(before.map((jp) => jp.journalpostId));
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const after = await fetchStoredJournalposter(request);
    const newEessiJournalpost = after.filter(
      (jp) =>
        !beforeIds.has(jp.journalpostId) &&
        jp.journalposttype === 'UTGAAENDE' &&
        jp.kanal === 'EESSI'
    );
    if (newEessiJournalpost.length > 0) {
      return newEessiJournalpost[0];
    }
    console.log(`⏳ Venter på UTGAAENDE EESSI-journalpost...`);
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

/**
 * A single document on a journalpost (mirrors DokumentModell in melosys-mock).
 *
 * The `brevkode` carries the dokgen mal-name (e.g. 'innvilgelse_ftrl',
 * 'trygdeavtale_au') — i.e. the actual brev-variant produced for the recipient.
 * `tittel` is the journalføringstittel set by DokumentNavnService.
 */
export interface BrevDokumentInfo {
  brevkode: string | null;
  tittel: string | null;
  dokumentTilknyttetJournalpost: string | null;
}

/**
 * A vedtaksbrev as journalført to the SAF/Joark mock, reduced to the fields
 * that carry brev-innhold per mottakertype: the recipient (avsenderMottaker)
 * and the HOVEDDOKUMENT (brevkode/tittel).
 */
export interface VedtaksbrevJournalpost {
  journalpostId: string;
  journalposttype: string | null;
  journalStatus: string | null;
  avsenderMottaker: { id?: string; type?: string; navn?: string; land?: string };
  hoveddokument: BrevDokumentInfo;
}

/**
 * Poll the SAF mock for an UTGAAENDE vedtaksbrev-journalpost addressed to a
 * specific recipient (fnr). Returns the journalpost reduced to its HOVEDDOKUMENT
 * so a test can assert the brev-variant (brevkode) and tittel per mottakertype.
 *
 * Used to verify dokgen-brevinnhold end-to-end: a FTRL §2-8-vedtak must produce
 * brevkode 'innvilgelse_ftrl', a trygdeavtale-vedtak 'trygdeavtale_<land>' osv.
 * Filtering on the recipient fnr means each flow's brev is found unambiguously
 * even when several saker (for ulike personer) coexist in the same test.
 *
 * @param request    - Playwright APIRequestContext
 * @param mottakerFnr - The recipient's fnr (avsenderMottaker.id)
 * @param timeoutMs  - Max polling time (default: 30s)
 */
export async function finnVedtaksbrevForMottaker(
  request: APIRequestContext,
  mottakerFnr: string,
  timeoutMs = 30000
): Promise<VedtaksbrevJournalpost | null> {
  const deadline = Date.now() + timeoutMs;

  while (Date.now() < deadline) {
    const response = await request.get('http://localhost:8083/testdata/verification/journalpost');
    if (!response.ok()) {
      throw new Error(`Failed to fetch journalposter: ${response.status()}`);
    }
    const journalposter = (await response.json()) as Array<{
      journalpostId: string;
      journalposttype: string | null;
      journalStatus: string | null;
      avsenderMottaker?: { id?: string; type?: string; navn?: string; land?: string };
      dokumentModellList?: Array<{
        brevkode: string | null;
        tittel: string | null;
        dokumentTilknyttetJournalpost: string | null;
      }>;
    }>;

    const match = journalposter.find((jp) => {
      if (jp.journalposttype !== 'UTGAAENDE') return false;
      if (jp.avsenderMottaker?.id !== mottakerFnr) return false;
      const hoved = (jp.dokumentModellList ?? []).find(
        (d) => d.dokumentTilknyttetJournalpost === 'HOVEDDOKUMENT' && d.brevkode
      );
      return hoved != null;
    });

    if (match) {
      const hoved = (match.dokumentModellList ?? []).find(
        (d) => d.dokumentTilknyttetJournalpost === 'HOVEDDOKUMENT' && d.brevkode
      )!;
      return {
        journalpostId: match.journalpostId,
        journalposttype: match.journalposttype,
        journalStatus: match.journalStatus,
        avsenderMottaker: match.avsenderMottaker ?? {},
        hoveddokument: {
          brevkode: hoved.brevkode,
          tittel: hoved.tittel,
          dokumentTilknyttetJournalpost: hoved.dokumentTilknyttetJournalpost,
        },
      };
    }
    console.log(`⏳ Venter på vedtaksbrev-journalpost for mottaker ${mottakerFnr}...`);
    await new Promise((r) => setTimeout(r, 500));
  }
  return null;
}

/**
 * A MEDL membership-exception period stored in the melosys-mock MEDL register.
 * Mirrors MedlemskapsunntakForGet in melosys-mock.
 *
 * The `status` field is a PeriodestatusMedl code: 'GYLD' (gyldig/active),
 * 'AVST' (avsluttet/withdrawn — set when melosys-api avviser a period) or 'UAVK'.
 */
export interface MedlPeriodeInfo {
  unntakId: number;
  status: string | null;
  grunnlag: string | null;
  lovvalg: string | null;
  lovvalgsland: string | null;
  fraOgMed: string | null;
  tilOgMed: string | null;
  medlem: boolean | null;
}

/**
 * Fetch a single MEDL membership-exception period from the melosys-mock MEDL
 * register by its periode id (the value stored in lovvalg_periode.medlperiode_id).
 *
 * Used to verify MEDL transitions end-to-end — e.g. that a period was avvist
 * (status flips GYLD → AVST) when a sak is annullert.
 *
 * @param request   - Playwright APIRequestContext
 * @param periodeId - The MEDL periode id (lovvalg_periode.medlperiode_id)
 */
export async function fetchMedlPeriode(
  request: APIRequestContext,
  periodeId: number
): Promise<MedlPeriodeInfo> {
  const response = await request.get(`http://localhost:8083/api/v1/medlemskapsunntak/${periodeId}`);
  if (!response.ok()) {
    throw new Error(`Failed to fetch MEDL periode ${periodeId}: ${response.status()}`);
  }
  return response.json();
}

/**
 * An oppgave stored in the melosys-mock Oppgave register.
 * Mirrors the relevant fields of Oppgave in melosys-mock's OppgaveApi.
 */
export interface OppgaveInfo {
  id: number;
  oppgavetype: string | null;
  status: string | null;
  saksreferanse: string | null;
  aktoerId: string | null;
  behandlingstema: string | null;
  tema: string | null;
  beskrivelse: string | null;
}

/**
 * Fetch all oppgaver stored in the melosys-mock Oppgave register.
 *
 * Used to assert oppgave transitions end-to-end — e.g. that exactly ONE
 * behandlingsoppgave (oppgavetype BEH_SAK_MK) exists for a sak, guarding
 * against the MELOSYS-6836 "to oppgaver" bug on svar-anmodning-om-unntak.
 */
export async function fetchOppgaver(request: APIRequestContext): Promise<OppgaveInfo[]> {
  const response = await request.get('http://localhost:8083/testdata/verification/oppgave');
  if (!response.ok()) {
    throw new Error(`Failed to fetch oppgaver: ${response.status()}`);
  }
  return response.json();
}

/**
 * An oppgave as returned by the melosys-mock Oppgave API v2.
 * Same oppgave-ids as v1; v2 additionally exposes the nokkelord list
 * (MELOSYS-8128 — «Årsavregning <år>» settes via PATCH /api/v2/oppgaver/{id}).
 */
export interface OppgaveV2Info {
  id: number;
  versjon: number;
  status: string | null;
  beskrivelse: string | null;
  nokkelord: string[];
}

/**
 * Fetch a single oppgave from the melosys-mock Oppgave API v2.
 *
 * Used to assert nøkkelord set by melosys-api via PATCH /api/v2/oppgaver/{id}
 * (MELOSYS-8128). Requires a mock image with the v2 endpoints
 * (melosys-docker-compose branch 8128-oppgave-v2-nokkelord-mock or newer).
 */
export async function fetchOppgaveV2(
  request: APIRequestContext,
  oppgaveId: number
): Promise<OppgaveV2Info> {
  const response = await request.get(`http://localhost:8083/api/v2/oppgaver/${oppgaveId}`);
  if (!response.ok()) {
    throw new Error(`Failed to fetch oppgave ${oppgaveId} from Oppgave API v2: ${response.status()}`);
  }
  return response.json();
}

export interface MockClearResponse {
  message: string;
  journalpostCleared?: string | number;
  oppgaveCleared?: string | number;
}

/**
 * Clear all test data from melosys-mock service
 * @param request - Playwright APIRequestContext (from page.request or request fixture)
 * @returns Response data with counts of cleared items
 */
export async function clearMockData(request: APIRequestContext): Promise<MockClearResponse> {
  try {
    const response = await request.delete('http://localhost:8083/testdata/clear');

    if (!response.ok()) {
      throw new Error(`Mock service returned status ${response.status()}`);
    }

    const data: MockClearResponse = await response.json();

    console.log('✅ Mock data cleared:');
    console.log(`   Journalposter: ${data.journalpostCleared || 0}`);
    console.log(`   Oppgaver: ${data.oppgaveCleared || 0}`);

    return data;
  } catch (error) {
    console.log(`⚠️  Could not clear mock data: ${(error as Error).message || error}`);
    throw error;
  }
}

/**
 * Clear all test data silently (no console output)
 * Useful for automatic cleanup in test fixtures
 */
export async function clearMockDataSilent(request: APIRequestContext): Promise<MockClearResponse> {
  const response = await request.delete('http://localhost:8083/testdata/clear');

  if (!response.ok()) {
    throw new Error(`Mock service returned status ${response.status()}`);
  }

  return await response.json();
}

/**
 * Options for creating journalføring oppgaver
 */
export interface CreateJfrOppgaveOptions {
  /** Number of oppgaver to create (default: 1) */
  antall?: number;
  /** Create for virksomhet (company) instead of person (default: false) */
  forVirksomhet?: boolean;
  /** Include logical attachments (default: false) */
  medLogiskVedlegg?: boolean;
  /** Include attachments (default: false) */
  medVedlegg?: boolean;
  /** Assigned resource/user ID (default: Z990693 - testuser) */
  tilordnetRessurs?: string;
  /** Fødselsnummer for bruker (default: USER_ID_VALID) */
  brukerIdent?: string;
}

/**
 * Create journalføring oppgaver in melosys-mock
 *
 * This creates test journalføring tasks that will appear in "Mine oppgaver"
 * and trigger JFR_NY_SAK_BRUKER process when completed.
 *
 * @param request - Playwright APIRequestContext
 * @param options - Configuration options
 * @returns true if successful
 *
 * @example
 * // Create 1 journalføring oppgave for the test user
 * await createJournalforingOppgaver(request);
 *
 * // Create 3 oppgaver with attachments
 * await createJournalforingOppgaver(request, { antall: 3, medVedlegg: true });
 */
export async function createJournalforingOppgaver(
  request: APIRequestContext,
  options: CreateJfrOppgaveOptions = {}
): Promise<boolean> {
  const payload: Record<string, unknown> = {
    antall: options.antall ?? 1,
    forVirksomhet: options.forVirksomhet ?? false,
    medLogiskVedlegg: options.medLogiskVedlegg ?? false,
    medVedlegg: options.medVedlegg ?? false,
    tilordnetRessurs: options.tilordnetRessurs ?? 'Z990693', // testuser
  };

  // Uten brukerIdent velger mocken første person i PersonRepo, som ikke er testpersonen vår.
  payload.brukerIdent = options.brukerIdent ?? USER_ID_VALID;

  try {
    const response = await request.post('http://localhost:8083/testdata/jfr-oppgave', {
      data: payload,
      headers: { 'Content-Type': 'application/json' },
    });

    if (!response.ok()) {
      console.log(`⚠️ Failed to create journalføring oppgaver: ${response.status()}`);
      return false;
    }

    console.log(`✅ Created ${payload.antall} journalføring oppgave(r)`);
    return true;
  } catch (error) {
    console.log(`⚠️ Could not create journalføring oppgaver: ${error}`);
    return false;
  }
}

/**
 * Response from creating a journalpost for a sak
 */
export interface JournalpostForSakResponse {
  journalpostId: string;
  fagsakId: string;
  dokumentInfoIds: string[];
}

/**
 * Options for creating a journalpost linked to a fagsak
 */
export interface CreateJournalpostForSakOptions {
  /** The saksnummer (e.g., "MEL-95") */
  fagsakId: string;
  /** The bruker's fødselsnummer */
  brukerIdent: string;
  /** Optional title for the document */
  tittel?: string;
}

/**
 * Create a journalpost (with document) linked to a specific fagsak.
 *
 * This is needed for flows that require documents attached to the sak,
 * such as "Videresend søknad" which requires at least one vedlegg.
 *
 * @param request - Playwright APIRequestContext
 * @param options - Configuration options including fagsakId and brukerIdent
 * @returns Response with journalpostId and dokumentInfoIds
 *
 * @example
 * // Create a journalpost for sak MEL-95
 * const result = await createJournalpostForSak(request, {
 *   fagsakId: 'MEL-95',
 *   brukerIdent: '30856910039'
 * });
 * console.log('Created journalpost:', result.journalpostId);
 * console.log('Document IDs:', result.dokumentInfoIds);
 */
/**
 * Pensjonsopptjening (POPP) inntekt-rad for seeding.
 *
 * Mocken eksponerer `POST /popp/admin/inntekt/seed` som overstyrer den
 * kanoniske default-responsen per fnr. Påkrevde felter for at API-en
 * (`PensjonsopptjeningOppslag`, PGI-whitelist) skal se raden er `inntektAr`,
 * `belop`, en PGI-`inntektType` (default `FL_PGI_LOENN`) og `kilde`.
 *
 * NB: POPP `/inntekt/hentgrunnlag` ekskluderer SUM_PI server-side (MELOSYS-8073,
 * POPP-commit 9e82f205), og mocken speiler dette — seeder du `SUM_PI` blir den
 * filtrert bort og dukker ikke opp i UI. Seed faktiske grunnlags-typer i stedet.
 *
 * Kilde-verdier sendes uendret videre til melosys-web, som rendrer SKATT/
 * AVGIFTSSYSTEMET/MELOSYS som «Skatt»/«Avgiftssystemet»/«Melosys» — andre
 * verdier vises som rå-tekst (default-branchen i `kildeLabel`).
 */
export interface PoppInntektSeed {
  inntektAr: number;
  belop: number;
  kilde: string;
  inntektType?: string;
  inntektTypeDekode?: string;
  /**
   * Tidsstempel for POPP changeStamp. API mapper `createdDate` → `registrert`
   * og `updatedDate` → `oppdatert` (LocalDate, Europe/Oslo). Sett eksplisitt
   * for deterministisk testing av tidsstempel-rendering; default-data fra
   * mocken bruker «1. mai året etter» som createdDate og «nå» som updatedDate.
   */
  changeStamp?: {
    createdDate?: string; // ISO instant — sendes som JSON-string til mocken
    updatedDate?: string;
    createdBy?: string;
    updatedBy?: string;
  };
}

/**
 * Seed POPP-inntekter for et fnr i melosys-mock.
 *
 * Overstyrer mockens default kanoniske data (SKD-kilde, PGI-grunnlag for
 * siste 5 år, uten SUM_PI). Bruk i POPP-pensjonsopptjenings-tester for
 * deterministisk styring av kilde-mix og år-vindu uten å gå via
 * `page.route(...)`-stubbing.
 *
 * Default `inntektType="FL_PGI_LOENN"` er en gyldig grunnlags-type som
 * slipper gjennom API-ets PGI-whitelist. Seed andre PGI-typer for å teste
 * breakdown, eller en ikke-PGI/SUM_PI-type for å teste at den filtreres bort.
 *
 * @example
 * await seedPoppInntekt(request, '30856910039', [
 *   { inntektAr: 2025, belop: 540_000, kilde: 'SKATT' },
 *   { inntektAr: 2025, belop: 120_000, kilde: 'AVGIFTSSYSTEMET' },
 * ]);
 */
export async function seedPoppInntekt(
  request: APIRequestContext,
  fnr: string,
  inntekter: PoppInntektSeed[],
): Promise<void> {
  const payload = {
    fnr,
    inntekter: inntekter.map((i) => ({
      inntektAr: i.inntektAr,
      belop: i.belop,
      kilde: i.kilde,
      inntektType: i.inntektType ?? 'FL_PGI_LOENN',
      inntektTypeDekode: i.inntektTypeDekode,
      changeStamp: i.changeStamp,
      fnr,
    })),
  };

  const response = await request.post('http://localhost:8083/popp/admin/inntekt/seed', {
    data: payload,
    headers: { 'Content-Type': 'application/json' },
  });

  if (!response.ok()) {
    const errorText = await response.text();
    throw new Error(
      `Failed to seed POPP inntekt for fnr=${fnr}: ${response.status()} - ${errorText}`,
    );
  }
}

/**
 * Fjern POPP-seed for et fnr (eller alle hvis `fnr` ikke oppgis).
 *
 * `clearMockData` rører ikke POPP-seeden — bruk denne eksplisitt før hver
 * test for å sikre ren baseline, ellers vil seeden persisten på tvers av
 * tester i samme mock-prosess.
 */
export async function clearPoppSeed(
  request: APIRequestContext,
  fnr?: string,
): Promise<void> {
  const url = fnr
    ? `http://localhost:8083/popp/admin/inntekt/seed/${encodeURIComponent(fnr)}`
    : 'http://localhost:8083/popp/admin/inntekt/seed';

  const response = await request.delete(url);

  if (!response.ok()) {
    throw new Error(
      `Failed to clear POPP seed${fnr ? ` for fnr=${fnr}` : ''}: ${response.status()}`,
    );
  }
}

export async function createJournalpostForSak(
  request: APIRequestContext,
  options: CreateJournalpostForSakOptions
): Promise<JournalpostForSakResponse> {
  const payload = {
    fagsakId: options.fagsakId,
    brukerIdent: options.brukerIdent,
    tittel: options.tittel ?? 'Søknad om A1 for utsendte arbeidstakere',
  };

  const response = await request.post('http://localhost:8083/testdata/journalpost', {
    data: payload,
    headers: { 'Content-Type': 'application/json' },
  });

  if (!response.ok()) {
    const errorText = await response.text();
    throw new Error(`Failed to create journalpost for sak: ${response.status()} - ${errorText}`);
  }

  const result: JournalpostForSakResponse = await response.json();
  console.log(`✅ Created journalpost ${result.journalpostId} for sak ${result.fagsakId}`);
  console.log(`   Documents: ${result.dokumentInfoIds.join(', ')}`);

  return result;
}
