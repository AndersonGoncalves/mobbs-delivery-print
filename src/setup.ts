import { existsSync } from 'fs';
import { chmod, stat, writeFile } from 'fs/promises';
import { createInterface } from 'readline/promises';
import { join } from 'path';
import { Writable } from 'stream';
import { detectEnvironment, KeyProbe, KNOWN_ENVIRONMENTS, KnownEnvironment, probeApiKey } from './environment';

const DEFAULT_PRINTER_TYPE = 'epson';

export interface SetupIO {
  question(prompt: string): Promise<string>;
  /** specs/0249 S67 (REQ-67) — pergunta sem mostrar o que é digitado/colado (a chave de API). Sem ele, cai em
   * `question` (testes e terminais sem suporte). */
  questionSecret?(prompt: string): Promise<string>;
  log(message: string): void;
  close(): void;
}

/** specs/0249 S67 — permissão do arquivo de configuração: só o dono do arquivo lê e grava (o computador do caixa
 * costuma ser compartilhado e o arquivo guarda a chave de API). */
export const CONFIG_FILE_MODE = 0o600;

/** specs/0249 S67 — saída do readline que pode ficar muda: enquanto `isMuted()`, nada do eco do que é digitado ou
 * colado chega à tela. Com `terminal: true` o próprio readline faz o eco (o terminal fica em modo cru), então
 * silenciar esta saída basta para esconder a chave. */
export function createMutableOutput(target: NodeJS.WritableStream, isMuted: () => boolean): Writable {
  return new Writable({
    write(chunk, _encoding, callback) {
      if (!isMuted()) target.write(chunk);
      callback();
    },
  });
}

function buildReadlineIO(): SetupIO {
  let muted = false;
  const rl = createInterface({
    input: process.stdin,
    output: createMutableOutput(process.stdout, () => muted),
    terminal: process.stdin.isTTY === true,
  });
  return {
    question: (prompt: string) => rl.question(prompt),
    questionSecret: async (prompt: string) => {
      process.stdout.write(prompt);
      muted = true;
      try {
        return await rl.question('');
      } finally {
        muted = false;
        process.stdout.write('\n');
      }
    },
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

async function askRequired(io: SetupIO, prompt: string, secret = false): Promise<string> {
  for (;;) {
    const ask = secret && io.questionSecret ? io.questionSecret.bind(io) : io.question.bind(io);
    const answer = (await ask(prompt)).trim();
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
    // Pedido do usuário (02/12/2026) — deixar claro que Enter já escolhe Epson.
    const answer = (await io.question(`Tipo da impressora — tecle Enter se for Epson, ou digite "star" [${DEFAULT_PRINTER_TYPE}]: `))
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
async function askApiKeyAndDetectServer(io: SetupIO, probe: KeyProbe): Promise<{ apiKey: string; environment: KnownEnvironment }> {
  for (;;) {
    const apiKey = await askRequired(io, 'Chave de API (copie em "Impressão automática" na retaguarda web; ela não aparece na tela ao colar): ', true);
    io.log('Conferindo a chave nos servidores...');
    const detection = await detectEnvironment(apiKey, probe);
    if (detection.kind === 'found') {
      io.log(`Chave reconhecida no servidor de ${detection.environment.name} (${detection.environment.bffUrl}).`);
      return { apiKey, environment: detection.environment };
    }
    if (detection.kind === 'not-found') {
      io.log('Chave não encontrada em produção nem em homologação — copie de novo em "Impressão automática" na retaguarda.');
    } else {
      io.log('Não foi possível falar com os servidores — confira a internet deste computador e tente de novo.');
    }
  }
}

/**
 * Pedido do usuário (02/12/2026) — escolhe o arquivo de configuração já existente: `.env` (produção) ou `.env-hml`
 * (homologação). Com os dois na mesma pasta, pergunta qual usar.
 */
async function chooseExistingConfig(configDir: string, io: SetupIO, exists: (path: string) => boolean): Promise<string | null> {
  const found = KNOWN_ENVIRONMENTS.filter((environment) => exists(join(configDir, environment.envFileName)));
  if (found.length === 0) return null;
  if (found.length === 1) return join(configDir, found[0].envFileName);
  io.log('Encontrei mais de uma configuração nesta pasta:');
  found.forEach((environment, index) => io.log(`  ${index + 1} = ${environment.name} (${environment.envFileName})`));
  for (;;) {
    const answer = Number((await io.question('Qual usar? Digite o número: ')).trim());
    if (Number.isInteger(answer) && answer >= 1 && answer <= found.length) return join(configDir, found[answer - 1].envFileName);
    io.log(`Digite um número de 1 a ${found.length}.`);
  }
}

/** specs/0141-instalador-bridge-impressao REQ-4/REQ-5/REQ-6 — primeira execução sem configuração ao lado do
 * executável pergunta a configuração interativamente e grava o arquivo; com configuração já presente, não pergunta
 * nada (comportamento de sempre). specs/0243 — a URL do servidor não é perguntada: vem da chave, e o arquivo é
 * `.env` (produção) ou `.env-hml` (homologação). Devolve o caminho do arquivo a carregar. */
export async function ensureConfigured(
  configDir: string,
  io: SetupIO = buildReadlineIO(),
  exists: (path: string) => boolean = existsSync,
  write: (path: string, contents: string) => Promise<void> = writeConfigFile,
  probe: KeyProbe = probeApiKey,
): Promise<string> {
  try {
    const existing = await chooseExistingConfig(configDir, io, exists);
    if (existing) return existing;

    io.log('Primeira execução — configurando o mobbs-delivery-print.');
    const { apiKey, environment } = await askApiKeyAndDetectServer(io, probe);
    const printerInterfaceAnswer = await askRequired(
      io,
      'Interface da impressora (nome dela como aparece no Windows, ex.: MP-4200, ou tcp://192.168.0.100 pra impressora de rede): ',
    );
    const printerInterface = normalizePrinterInterface(printerInterfaceAnswer);
    const printerType = await askPrinterType(io);

    const envPath = join(configDir, environment.envFileName);
    await write(envPath, buildEnvFileContents({ bffUrl: environment.bffUrl, apiKey, printerInterface, printerType }));
    io.log(`Configuração salva em ${envPath}.`);
    return envPath;
  } finally {
    io.close();
  }
}

/** specs/0249 S67 — grava o arquivo já com permissão 600 (e reforça com `chmod`, porque `mode` só vale na criação). */
export async function writeConfigFile(path: string, contents: string): Promise<void> {
  await writeFile(path, contents, { encoding: 'utf-8', mode: CONFIG_FILE_MODE });
  if (process.platform !== 'win32') await chmod(path, CONFIG_FILE_MODE);
}

export interface FilePermissionsFs {
  stat(path: string): Promise<{ mode: number }>;
  chmod(path: string, mode: number): Promise<void>;
}

/**
 * specs/0249 S67 — arquivo criado por versões antigas ficava legível por todos os usuários do computador (664). Ao
 * iniciar, fecha a permissão para 600 se o grupo ou outros tiverem qualquer acesso. No Windows não há esse modelo
 * de permissão: não faz nada. Falha aqui só gera aviso, nunca impede o programa de subir.
 */
export async function ensureConfigFilePrivate(
  path: string,
  log: (message: string) => void = console.log,
  platform: NodeJS.Platform = process.platform,
  fs: FilePermissionsFs = { stat, chmod },
): Promise<void> {
  if (platform === 'win32') return;
  try {
    const { mode } = await fs.stat(path);
    if ((mode & 0o077) === 0) return;
    await fs.chmod(path, CONFIG_FILE_MODE);
    log(`Permissão de ${path} ajustada: só o seu usuário pode ler o arquivo (ele guarda a chave de API).`);
  } catch (error) {
    log(`Aviso: não foi possível ajustar a permissão de ${path} (${error instanceof Error ? error.message : String(error)}).`);
  }
}
