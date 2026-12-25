import { expect } from '@playwright/test';
import { withDatabase } from '../../helpers/db-helper';

/**
 * Verifiserer lovvalgsperioden som er lagret fra periodesteget ved norsk lovvalg:
 * nøyaktig én periode med Norge som lovvalgsland, pliktig medlemskap og full dekning.
 *
 * @param periode - Forventet periode på formatet dd.MM.yyyy. Utelates når perioden ikke skal sjekkes.
 */
export async function verifiserNorskLovvalgsperiode(
  behandlingId: string,
  bestemmelse: string,
  periode?: { fom: string; tom: string },
  trygdedekning: string = 'FULL_DEKNING_EOSFO'
): Promise<void> {
  await withDatabase(async (db) => {
    const perioder = await db.query<{
      LOVVALGSLAND: string;
      LOVVALG_BESTEMMELSE: string;
      INNVILGELSE_RESULTAT: string;
      MEDLEMSKAPSTYPE: string;
      TRYGDE_DEKNING: string;
      FOM: string;
      TOM: string;
    }>(
      `SELECT LOVVALGSLAND, LOVVALG_BESTEMMELSE, INNVILGELSE_RESULTAT, MEDLEMSKAPSTYPE, TRYGDE_DEKNING,
              TO_CHAR(FOM_DATO, 'DD.MM.YYYY') AS FOM, TO_CHAR(TOM_DATO, 'DD.MM.YYYY') AS TOM
       FROM LOVVALG_PERIODE WHERE BEH_RESULTAT_ID = :id`,
      { id: behandlingId }
    );
    expect(perioder, 'Forventet nøyaktig én lovvalgsperiode').toHaveLength(1);
    const { FOM, TOM, ...lovvalg } = perioder[0];
    expect(lovvalg).toEqual({
      LOVVALGSLAND: 'NO',
      LOVVALG_BESTEMMELSE: bestemmelse,
      INNVILGELSE_RESULTAT: 'INNVILGET',
      MEDLEMSKAPSTYPE: 'PLIKTIG',
      TRYGDE_DEKNING: trygdedekning,
    });
    if (periode) {
      expect({ fom: FOM, tom: TOM }, 'Lovvalgsperioden').toEqual(periode);
    }
    console.log(`✅ Lovvalgsperiode ${bestemmelse} ${FOM}–${TOM}, NO, PLIKTIG, ${trygdedekning}`);
  });
}
