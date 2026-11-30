import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { registerContribuyenteTools } from '../../src/tools/contribuyente';
import * as core from '../../src/core/situacionTributaria';

jest.mock('../../src/core/situacionTributaria');
const mockSituacion = core.situacionTributaria as jest.MockedFunction<typeof core.situacionTributaria>;

function herramienta() {
  const server = new McpServer({ name: 'test', version: '0.0.1' });
  registerContribuyenteTools(server);
  return (server as any)._registeredTools['sii_contribuyente_situacion_tributaria'];
}

describe('sii_contribuyente_situacion_tributaria', () => {
  afterEach(() => jest.clearAllMocks());

  it('consulta el RUT y devuelve la situación tributaria', async () => {
    mockSituacion.mockResolvedValue({
      rut: '11111111-1', razonSocial: 'FICTICIA SPA', inicioActividades: true,
      fechaInicioActividades: '01-01-2020', proPyme: true, monedaExtranjera: null, actividades: [],
    });
    const r = await herramienta().handler({ rut: '11.111.111-1' }, {});
    expect(mockSituacion).toHaveBeenCalledWith('11.111.111-1');
    expect(r.isError).toBeFalsy();
    expect(r.content[0].text).toContain('FICTICIA SPA');
  });

  it('rechaza un DV inválido sin consultar al SII', async () => {
    await expect(herramienta().handler({ rut: '11111111-2' }, {})).rejects.toThrow(/dígito verificador es 1/);
    expect(mockSituacion).not.toHaveBeenCalled();
  });
});
