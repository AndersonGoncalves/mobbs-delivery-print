import { config as loadDotenv } from 'dotenv';
import { loadConfig } from './config';
import { resolveConfigDir, ensureConfigured, ensureConfigFilePrivate } from './setup';
import { describePollError } from './environment';
import { BffClient } from './bffClient';
import { createPrinter } from './printer';
import { runPollCycle } from './pollCycle';
import { createLocalPrintServer } from './localServer';
import { sanitizePollIntervalSeconds } from './pollIntervalSeconds';
import { ensureAssemblyCompiled, warmUpPrinterConnectivity } from './windowsPrinterDriver';
import { BUILD_COMMIT, BUILD_DATE, BUILD_VERSION } from './buildInfo';

/**
 * specs/0139-impressao-automatica-bridge REQ-8 — roda em segundo plano, consultando o BFF no
 * intervalo configurado na retaguarda (`pollIntervalSeconds` devolvido a cada ciclo, REQ-5 —
 * mudar o intervalo na web passa a valer no próximo ciclo, sem reiniciar o processo). `setTimeout`
 * recursivo (não `setInterval`) — um ciclo nunca começa antes do anterior terminar, mesmo se a
 * consulta/impressão demorar mais que o intervalo configurado.
 */
async function main() {
  /** specs/0148-versao-visivel-bridge REQ-1 — primeira linha, sempre: deixa claro se um `.exe`
   * baixado é a versão mais recente ou uma cópia antiga em cache do navegador.
   * specs/0200-build-number-automatico-deploy — BUILD_VERSION (X.Y.Z+contagem de commits) junto. */
  console.log(`Versão: ${BUILD_VERSION} — ${BUILD_COMMIT} (${BUILD_DATE})`);

  /** specs/0141-instalador-bridge-impressao REQ-4/REQ-5 — primeiro uso sem `.env` ao lado do
   * executável pergunta a configuração sozinho; com `.env` já presente, segue direto. */
  const configDir = resolveConfigDir();
  // Pedido do usuário (02/12/2026) — `.env` (produção) ou `.env-hml` (homologação), escolhido por `ensureConfigured`.
  const envPath = await ensureConfigured(configDir);
  // specs/0249 S67 — arquivo de versões antigas (664) passa a ser legível só pelo usuário.
  await ensureConfigFilePrivate(envPath);
  loadDotenv({ path: envPath });
  console.log(`Configuração: ${envPath}`);

  const config = loadConfig();
  const bffClient = new BffClient(config);
  const printer = createPrinter(config);

  /** specs/0150-cache-assembly-driver-powershell REQ-2 — compila o driver de impressão (Windows)
   * uma vez já na inicialização, pra a primeira impressão de verdade (manual ou automática) já
   * ser rápida, sem esperar a primeira chamada pagar o custo de compilação. Só faz sentido pra
   * `printer:...` (impressora instalada no Windows) — `tcp://...` não usa esse driver. Melhor-
   * esforço: se falhar aqui (ex. PowerShell indisponível), não derruba o processo — a tentativa
   * de novo (e o erro de verdade, se persistir) acontece na primeira impressão mesmo. */
  if (config.printerInterface.startsWith('printer:')) {
    try {
      ensureAssemblyCompiled();
    } catch (error) {
      console.error(`Aviso: não foi possível preparar o driver de impressão de antemão (${error instanceof Error ? error.message : String(error)}) — vai tentar de novo na primeira impressão.`);
    }

    /** Achado da auditoria pré-produção (31/10/2026) — "checagem de impressora ainda é síncrona
     * e bloqueia o servidor de impressão manual": dispara a primeira checagem de conectividade
     * já aqui, em segundo plano (não bloqueia a subida do bridge) — assim, quando a primeira
     * impressão de verdade (manual ou automática) chegar, `getPrinter()` já tem cache e nunca
     * precisa do fallback síncrono. Mesmo nome que `node-thermal-printer` extrai de
     * `printer:Nome` (ver `getInterface`, `interfaces/index.js` da lib). */
    warmUpPrinterConnectivity(config.printerInterface.replace(/^printer:/i, ''));
  }

  /** specs/0147-impressao-manual-direta-bridge REQ-7 — roda em paralelo ao ciclo de consulta
   * abaixo; o botão "Imprimir" manual da retaguarda chama isso direto, sem esperar o próximo
   * ciclo automático. */
  createLocalPrintServer(printer, config.apiKey, console.log, config.localPrintServerPort);

  console.log('Serviço mobbs-delivery-print iniciado. Monitorando impressora e BFF...');
  console.log(`Servidor local de impressão manual ouvindo em http://127.0.0.1:${config.localPrintServerPort}`);

  let intervalSeconds = 10;
  async function tick() {
    try {
      const result = await runPollCycle(bffClient, printer);
      // Achado de auditoria pré-produção (01/11/2026) — "pollIntervalSeconds vindo do BFF não é
      // validado": um valor malformado (0, negativo, NaN) martelava o BFF sem pausa alguma.
      intervalSeconds = sanitizePollIntervalSeconds(result.pollIntervalSeconds, intervalSeconds);
    } catch (error) {
      // specs/0243 REQ-5 — chave recusada explica o que fazer, em vez de "Erro inesperado ... 401".
      console.error(describePollError(error, config.bffUrl));
    } finally {
      setTimeout(tick, intervalSeconds * 1000);
    }
  }

  await tick();
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
