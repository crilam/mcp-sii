import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { envolverParaMcp } from '../erroresSesion';
import * as core from '../core/situacionTributaria';
import { schemaSituacionTributaria } from '../core/schemas/situacionTributaria';
import { partirRut, digitoVerificador } from '../rut';

// Consulta pública de situación tributaria de terceros. Ya existía en el REST
// (POST /v1/contribuyente/situacion-tributaria) y `sii_verificar_rut` la nombra
// en su descripción, pero no estaba expuesta por MCP. No usa sesión ni clave.
export function registerContribuyenteTools(server: McpServer): void {
  server.tool(
    'sii_contribuyente_situacion_tributaria',
    'Consulta pública de "situación tributaria de terceros" del SII para CUALQUIER RUT, sin clave ' +
    'ni sesión: razón social, si tiene inicio de actividades y su fecha, si es Empresa de Menor ' +
    'Tamaño (pro-pyme) y sus actividades económicas (código, giro, categoría, afecta a IVA). NO ' +
    'trae dirección: el SII no la publica a terceros. Para la dirección, usar ' +
    'sii_mipyme_datos_receptor (requiere sesión con una empresa en Facturación Gratuita). ' +
    'Resultados cacheados 24 h por RUT.',
    schemaSituacionTributaria,
    async ({ rut }) => envolverParaMcp(async () => {
      // Igual que el REST: el SII resuelve por el CUERPO del RUT y devolvería
      // datos aunque el DV esté mal, así que se valida antes de consultar.
      const { rut: cuerpo, dv } = partirRut(rut);
      if (dv !== digitoVerificador(cuerpo)) {
        throw new Error(`RUT ${cuerpo}-${dv} inválido: para ${cuerpo} el dígito verificador es ${digitoVerificador(cuerpo)}.`);
      }
      return core.situacionTributaria(rut);
    })
  );
}
