import { existsSync } from 'fs';
import { writeFile } from 'fs/promises';
import { createInterface } from 'readline/promises';
import { join } from 'path';
import { detectEnvironment, KeyProbe, probeApiKey } from './environment';

const DEFAULT_PRINTER_TYPE = 'epson';

export interface SetupIO {
  question(prompt: string): Promise<string>;
  log(message: string): void;
  close(): void;
}

function buildReadlineIO(): SetupIO {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  return {
    question: (prompt: string) => rl.question(prompt),
    log: (message: string) => console.log(message),
    close: () => rl.close(),
  };
}

/** pkg define `process.pkg` quando o código roda dentro do executável empacotado — nesse caso o
 * `.env` deve ficar ao lado do `.exe`, não da pasta de onde o processo foi iniciado. Em
 * desenvolvimento (`node dist/index.js`/`ts-node-dev`), `process.pkg` não existe e mantemos o
 * comportamento de sempre: `.env` na pasta atual. */
export function resolveConfigDir(): string {
  if ('pkg' in process) {
    return join(process.execPath, '..');
  }
  return process.cwd();
}

async function askRequired(io: SetupIO, prompt: string): Promise<string> {
  for (;;) {
    const answer = (await io.question(prompt)).trim();
    if (answer) return answer;
    io.log('Esse campo é obrigatório.');
  }
}

/**
 * specs/0149-prefixo-interface-impressora — achado testando com um usuário real: ele digitou só
 * o nome da impressora ("MP-4200"), sem o prefixo `printer:` do exemplo no prompt. Sem esse
 * prefixo, `node-thermal-printer` trata a resposta como caminho de arquivo (`fs.existsSync`), não
 * como impressora do Windows — sempre "não encontrada", sem nunca chegar no driver de verdade.
 * Completa sozinho quando a resposta não tem nenhum prefixo reconhecido (nem `scheme://`, nem
 * caminho absoluto `/...` ou `\...` — caso de quem já sabe que quer um dispositivo/porta serial).
 */
export function normalizePrinterInterface(raw: string): string {
  if (/^[a-z]+:\/\//i.test(raw) || raw.startsWith('printer:')) return raw;
  if (raw.startsWith('/') || raw.startsWith('\\')) return raw;
  return `printer:${raw}`;
}

async function askPrinterType(io: SetupIO): Promise<'epson' | 'star'> {
  for (;;) {
    const answer = (await io.question(`Tipo da impressora (epson/star) [${DEFAULT_PRINTER_TYPE}]: `))
      .trim()
      .toLowerCase();
    if (!answer) return DEFAULT_PRINTER_TYPE;
    if (answer === 'epson' || answer === 'star') return answer;
    io.log('Digite "epson" ou "star".');
  }
}

function buildEnvFileContents(values: {
  bffUrl: string;
  apiKey: string;
  printerInterface: string;
  printerType: string;
}): string {
  return [
    `BFF_URL=${values.bffUrl}`,
    `PRINT_API_KEY=${values.apiKey}`,
    `PRINTER_INTERFACE=${values.printerInterface}`,
    `PRINTER_TYPE=${values.printerType}`,
    '',
  ].join('\n');
}

/**
 * specs/0243 REQ-1 a REQ-4 — pede a chave e descobre o servidor (produção/homologação) testando a chave em cada um;
 * repete a pergunta enquanto nenhum aceitar. Nunca grava uma URL que recusou a chave.
 */
async function askApiKeyAndDetectServer(io: SetupIO, probe: KeyProbe): Promise<{ apiKey: string; bffUrl: string }> {
  for (;;) {
    const apiKey = await askRequired(io, 'Chave de API (copie em "Impressão automática" na retaguarda web): ');
    io.log('Conferindo a chave nos servidores...');
    const detection = await detectEnvironment(apiKey, probe);
    if (detection.kind === 'found') {
      io.log(`Chave reconhecida no servidor de ${detection.environment.name} (${detection.environment.bffUrl}).`);
      return { apiKey, bffUrl: detection.environment.bffUrl };
    }
    if (detection.kind === 'not-found') {
      io.log('Chave não encontrada em produção nem em homologação — copie de novo em "Impressão automática" na retaguarda.');
    } else {
      io.log('Não foi possível falar com os servidores — confira a internet deste computador e tente de novo.');
    }
  }
}

/** specs/0141-instalador-bridge-impressao REQ-4/REQ-5/REQ-6 — primeira execução sem `.env` ao
 * lado do executável pergunta a configuração interativamente e grava o `.env`; com `.env` já
 * presente, não pergunta nada (comportamento de sempre). specs/0243 — a URL do servidor não é
 * mais perguntada: vem da chave. */
export async function ensureConfigured(
  configDir: string,
  io: SetupIO = buildReadlineIO(),
  exists: (path: string) => boolean = existsSync,
  write: (path: string, contents: string) => Promise<void> = (path, contents) => writeFile(path, contents, 'utf-8'),
  probe: KeyProbe = probeApiKey,
): Promise<void> {
  const envPath = join(configDir, '.env');
  if (exists(envPath)) return;

  io.log('Primeira execução — configurando o mobbs-delivery-print.');
  try {
    const { apiKey, bffUrl } = await askApiKeyAndDetectServer(io, probe);
    const printerInterfaceAnswer = await askRequired(
      io,
      'Interface da impressora (nome dela como aparece no Windows, ex.: MP-4200, ou tcp://192.168.0.100 pra impressora de rede): ',
    );
    const printerInterface = normalizePrinterInterface(printerInterfaceAnswer);
    const printerType = await askPrinterType(io);

    await write(envPath, buildEnvFileContents({ bffUrl, apiKey, printerInterface, printerType }));
    io.log(`Configuração salva em ${envPath}.`);
  } finally {
    io.close();
  }
}
