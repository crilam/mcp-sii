import 'dotenv/config';
import { crearRegistroSesionesSii } from '../registroSesionesSii';
import { ProveedorCredencialesRuntime } from '../credencialesRuntime';
import { leerClaveDelLlavero } from '../claveLlavero';
import { SiiHttpClient } from '../http';
import { MipymeHttpScraper } from '../scrapers/mipymeHttp';

// Verifica sii_mipyme_datos_receptor contra el SII real. Solo lectura: reenvía
// el formulario de factura con el RUT del receptor, igual que el navegador al
// tipear el DV, y NO previsualiza, firma ni graba nada.
//
// La clave sale del Llavero de macOS (servicio mcp-sii), nunca del argv:
//   npx ts-node src/scripts/verificarDatosReceptor.ts <rut-sesion> <rut-receptor> [empresa]
async function main() {
  const [rutSesion, rutReceptor, empresa] = process.argv.slice(2);
  if (!rutSesion || !rutReceptor) throw new Error('Uso: verificarDatosReceptor <rut-sesion> <rut-receptor> [empresa]');
  const clave = await leerClaveDelLlavero(rutSesion);
  if (!clave) throw new Error(`No hay clave en el Llavero para ${rutSesion}`);
  const cred = new ProveedorCredencialesRuntime();
  cred.guardar(rutSesion, clave);
  const registro = crearRegistroSesionesSii(cred);
  await registro.ejecutar(rutSesion, async sesion => {
    const scraper = new MipymeHttpScraper(new SiiHttpClient(sesion), sesion);
    console.log(JSON.stringify(await scraper.datosReceptor(rutReceptor, empresa), null, 2));
  });
}
main().then(() => process.exit(0)).catch(e => { console.error('ERROR:', e.constructor.name, '-', e.message); process.exit(1); });
