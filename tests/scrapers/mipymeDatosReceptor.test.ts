import * as fs from 'fs';
import * as path from 'path';
import { MipymeHttpScraper, parseReceptorDesdeFormulario } from '../../src/scrapers/mipymeHttp';
import { SiiHttpClient } from '../../src/http';
import { SessionManager } from '../../src/session';
import { RecursoNoEncontrado } from '../../src/erroresConsulta';

jest.mock('../../src/http');
jest.mock('../../src/session');

const MockHttp = SiiHttpClient as jest.MockedClass<typeof SiiHttpClient>;
const MockSession = SessionManager as jest.MockedClass<typeof SessionManager>;

function fixture(nombre: string): string {
  return fs.readFileSync(path.join(__dirname, '..', 'fixtures', nombre), 'latin1');
}

const FORM_33 = fixture('mipyme-form-emision-33.html');
const SEL_EMPRESA = fs.readFileSync(path.join(__dirname, '..', 'fixtures', 'mipyme-sel-empresa.html'), 'utf-8');

// La respuesta autocompletada se arma desde el formulario en blanco, cambiando
// sólo lo que el CGI completa: la razón social y los dos arreglos del receptor.
// Datos ficticios.
const FORM_AUTOCOMPLETADO = FORM_33
  .replace(
    /(name="EFXP_RZN_SOC_RECEP")/,
    '$1 value="RECEPTORA FICTICIA &amp; CIA SPA"'
  )
  .replace(/value=""\s+(name="EFXP_RZN_SOC_RECEP")/, '$1')
  .replace(
    /var\s+recptorDir\s*=\s*\[\["0","0","0"\]\];/,
    'var recptorDir     = [["CALLE FICTICIA 200   ","COMUNA DOS","CIUDAD DOS"],["PASAJE FALSO 5","COMUNA TRES",""],["0","0","0"]];'
  )
  .replace(
    /var\s+recptoActEco\s*=\s*\[\["0","0"\]\];/,
    'var recptoActEco   = [["869091","OTROS SERVICIOS DE SALUD"],["0","0"]];'
  );

describe('parseReceptorDesdeFormulario', () => {
  it('lee razón social, direcciones y actividades hasta la fila centinela', () => {
    const d = parseReceptorDesdeFormulario(FORM_AUTOCOMPLETADO, '11111111-1', '22222222-2');
    expect(d).toEqual({
      rut: '11111111-1',
      razonSocial: 'RECEPTORA FICTICIA & CIA SPA',
      direcciones: [
        { direccion: 'CALLE FICTICIA 200', comuna: 'COMUNA DOS', ciudad: 'CIUDAD DOS' },
        { direccion: 'PASAJE FALSO 5', comuna: 'COMUNA TRES', ciudad: '' },
      ],
      actividades: [{ codigo: 869091, glosa: 'OTROS SERVICIOS DE SALUD' }],
      consultadoDesde: '22222222-2',
    });
  });

  it('el formulario en blanco no tiene datos del receptor', () => {
    const d = parseReceptorDesdeFormulario(FORM_33, '11111111-1', '22222222-2');
    expect(d.razonSocial).toBeNull();
    expect(d.direcciones).toEqual([]);
    expect(d.actividades).toEqual([]);
  });
});

describe('MipymeHttpScraper.datosReceptor', () => {
  function armar(respuesta: string) {
    const session = new MockSession({} as any, {} as any);
    const http = new MockHttp(session);
    (session.conEmpresaExclusiva as jest.Mock) = jest.fn((fn: () => Promise<unknown>) => fn());
    (session.assertPuedeEntregarCookieJar as jest.Mock).mockImplementation(() => {});
    (http.get as jest.Mock).mockImplementation(async (url: string) =>
      url.includes('mipeGenFacEx') ? FORM_33 : SEL_EMPRESA);
    (http.postForm as jest.Mock).mockImplementation(async (url: string) =>
      url.includes('mipeSelEmpresa') ? '<html>ok</html>' : respuesta);
    return { scraper: new MipymeHttpScraper(http, session), http };
  }

  it('reenvía el formulario a mipeGenFacEx con RUT y DV del receptor, sin emitir', async () => {
    const { scraper, http } = armar(FORM_AUTOCOMPLETADO);
    const d = await scraper.datosReceptor('11.111.111-1', '22222222-2');

    expect(d.razonSocial).toBe('RECEPTORA FICTICIA & CIA SPA');
    expect(d.direcciones).toHaveLength(2);

    const posts = (http.postForm as jest.Mock).mock.calls;
    const urls = posts.map(c => c[0] as string);
    expect(urls.some(u => u.includes('mipeGenFacEx.cgi'))).toBe(true);
    // Nada que emita, previsualice o grabe.
    expect(urls.some(u => /mipeSendXML|mipeGenXMLFirma|mipeDisplayPreView|mipeGrabaBorrador/.test(u))).toBe(false);
    const campos = posts.find(c => (c[0] as string).includes('mipeGenFacEx'))![1];
    expect(campos.EFXP_RUT_RECEP).toBe('11111111');
    expect(campos.EFXP_DV_RECEP).toBe('1');
    expect(campos.PTDC_CODIGO).toBe('33');
  });

  it('rechaza un DV inválido sin tocar el portal', async () => {
    const { scraper, http } = armar(FORM_AUTOCOMPLETADO);
    await expect(scraper.datosReceptor('11111111-2')).rejects.toThrow(/dígito verificador es 1/);
    expect(http.get).not.toHaveBeenCalled();
  });

  it('sin datos autocompletados lanza RecursoNoEncontrado con el alert del portal', async () => {
    const conAlerta = FORM_33.replace('</body>', '<script>alert("Rut Receptor no registrado");</script></body>');
    const { scraper } = armar(conAlerta);
    const error = await scraper.datosReceptor('11111111-1', '22222222-2').catch(e => e);
    expect(error).toBeInstanceOf(RecursoNoEncontrado);
    expect(error.message).toMatch(/Rut Receptor no registrado/);
  });
});
