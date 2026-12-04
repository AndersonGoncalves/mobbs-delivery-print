import { mkdtempSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { CONFIG_FILE_MODE, createMutableOutput, ensureConfigFilePrivate, ensureConfigured, normalizePrinterInterface, SetupIO, writeConfigFile } from './setup';

function buildIO(answers: string[]): SetupIO & { questions: string[]; logs: string[]; closed: boolean } {
  const questions: string[] = [];
  const logs: string[] = [];
  let i = 0;
  return {
    questions,
    logs,
    closed: false,
    question: async (prompt: string) => {
      questions.push(prompt);
      const answer = answers[i];
      i += 1;
      return answer ?? '';
    },
    log: (message: string) => logs.push(message),
    close() {
      this.closed = true;
    },
  };
}

// specs/0243 — o servidor vem da chave; aqui produção aceita qualquer chave.
const acceptedInProduction = jest.fn(async (bffUrl: string) => (bffUrl === 'https://api.bsdelivery.com.br' ? 'accepted' as const : 'rejected' as const));

describe('ensureConfigured', () => {
  it('não pergunta nada quando o .env já existe (e devolve o caminho dele)', async () => {
    const io = buildIO([]);
    const exists = jest.fn((path: string) => path === '/configs/.env');
    const write = jest.fn();

    await expect(ensureConfigured('/configs', io, exists, write, acceptedInProduction)).resolves.toBe('/configs/.env');

    expect(io.questions).toHaveLength(0);
    expect(write).not.toHaveBeenCalled();
  });

  // Pedido do usuário (02/12/2026) — homologação usa `.env-hml`; com os dois na pasta, pergunta qual.
  it('usa o .env-hml quando só ele existe', async () => {
    const io = buildIO([]);
    await expect(ensureConfigured('/configs', io, (path) => path === '/configs/.env-hml', jest.fn(), acceptedInProduction)).resolves.toBe('/configs/.env-hml');
    expect(io.questions).toHaveLength(0);
  });

  it('com .env e .env-hml na mesma pasta, pergunta qual usar', async () => {
    const io = buildIO(['3', '2']);
    await expect(ensureConfigured('/configs', io, () => true, jest.fn(), acceptedInProduction)).resolves.toBe('/configs/.env-hml');
    expect(io.logs).toEqual(expect.arrayContaining(['  1 = produção (.env)', '  2 = homologação (.env-hml)', 'Digite um número de 1 a 2.']));
  });

  it('a pergunta do tipo explica que Enter escolhe Epson', async () => {
    const io = buildIO(['chave', 'MP-4200', '']);
    await ensureConfigured('/configs', io, () => false, jest.fn().mockResolvedValue(undefined), acceptedInProduction);
    expect(io.questions[2]).toContain('tecle Enter se for Epson');
  });

  it('pergunta tudo e grava o .env quando ele não existe', async () => {
    const io = buildIO(['minha-chave', 'printer:POS-80', '']);
    const exists = jest.fn().mockReturnValue(false);
    const write = jest.fn().mockResolvedValue(undefined);

    await ensureConfigured('/configs', io, exists, write, acceptedInProduction);

    expect(io.questions).toHaveLength(3);
    expect(io.questions.some((question) => question.includes('URL'))).toBe(false);
    expect(write).toHaveBeenCalledWith(
      '/configs/.env',
      [
        'BFF_URL=https://api.bsdelivery.com.br',
        'PRINT_API_KEY=minha-chave',
        'PRINTER_INTERFACE=printer:POS-80',
        'PRINTER_TYPE=epson',
        '',
      ].join('\n'),
    );
    expect(io.closed).toBe(true);
  });

  it('repete a pergunta quando a Chave de API vem em branco', async () => {
    const io = buildIO(['', '', 'chave-valida', 'printer:POS-80', 'star']);
    const exists = jest.fn().mockReturnValue(false);
    const write = jest.fn().mockResolvedValue(undefined);

    await ensureConfigured('/configs', io, exists, write, acceptedInProduction);

    expect(io.logs).toContain('Esse campo é obrigatório.');
    expect(write).toHaveBeenCalledWith(
      '/configs/.env',
      expect.stringContaining('PRINT_API_KEY=chave-valida'),
    );
    expect(write).toHaveBeenCalledWith('/configs/.env', expect.stringContaining('PRINTER_TYPE=star'));
  });

  it('repete a pergunta quando o tipo da impressora é inválido', async () => {
    const io = buildIO(['chave', 'printer:POS-80', 'zebra', 'epson']);
    const exists = jest.fn().mockReturnValue(false);
    const write = jest.fn().mockResolvedValue(undefined);

    await ensureConfigured('/configs', io, exists, write, acceptedInProduction);

    expect(io.logs).toContain('Digite "epson" ou "star".');
    expect(write).toHaveBeenCalledWith('/configs/.env', expect.stringContaining('PRINTER_TYPE=epson'));
  });

  it('fecha a interface de I/O mesmo se a escrita falhar', async () => {
    const io = buildIO(['chave', 'printer:POS-80', '']);
    const exists = jest.fn().mockReturnValue(false);
    const write = jest.fn().mockRejectedValue(new Error('disco cheio'));

    await expect(ensureConfigured('/configs', io, exists, write, acceptedInProduction)).rejects.toThrow('disco cheio');
    expect(io.closed).toBe(true);
  });

  // specs/0149-prefixo-interface-impressora — achado com um usuário real: digitar só o nome da
  // impressora (sem "printer:") faz a lib tratar como caminho de arquivo, nunca encontra a
  // impressora de verdade.
  it('completa "printer:" sozinho quando o usuário digita só o nome da impressora', async () => {
    const io = buildIO(['chave', 'MP-4200', '']);
    const exists = jest.fn().mockReturnValue(false);
    const write = jest.fn().mockResolvedValue(undefined);

    await ensureConfigured('/configs', io, exists, write, acceptedInProduction);

    expect(write).toHaveBeenCalledWith('/configs/.env', expect.stringContaining('PRINTER_INTERFACE=printer:MP-4200'));
  });

  // specs/0243 AC-1/AC-3/AC-4 — o servidor é descoberto pela chave; chave recusada ou sem conexão pede de novo.
  it('AC-1: chave de homologação grava o servidor de homologação, sem perguntar URL', async () => {
    const io = buildIO(['chave-hml', 'MP-4200', '']);
    const write = jest.fn().mockResolvedValue(undefined);
    const probe = jest.fn(async (bffUrl: string) => (bffUrl === 'https://api-hml.bsdelivery.com.br' ? 'accepted' as const : 'rejected' as const));

    await ensureConfigured('/configs', io, () => false, write, probe);

    expect(io.logs).toContain('Chave reconhecida no servidor de homologação (https://api-hml.bsdelivery.com.br).');
    expect(write).toHaveBeenCalledWith('/configs/.env-hml', expect.stringContaining('BFF_URL=https://api-hml.bsdelivery.com.br'));
    expect(io.logs).toContain('Configuração salva em /configs/.env-hml.');
  });

  it('AC-3: chave recusada nos dois servidores avisa e pede de novo', async () => {
    const io = buildIO(['chave-errada', 'chave-certa', 'MP-4200', '']);
    const write = jest.fn().mockResolvedValue(undefined);
    const probe = jest.fn(async (_bffUrl: string, apiKey: string) => (apiKey === 'chave-certa' ? 'accepted' as const : 'rejected' as const));

    await ensureConfigured('/configs', io, () => false, write, probe);

    expect(io.logs).toContain('Chave não encontrada em produção nem em homologação — copie de novo em "Impressão automática" na retaguarda.');
    expect(write).toHaveBeenCalledWith('/configs/.env', expect.stringContaining('PRINT_API_KEY=chave-certa'));
  });

  it('AC-4: sem conexão com nenhum servidor avisa e pede de novo, sem gravar URL errada', async () => {
    const io = buildIO(['chave', 'chave', 'MP-4200', '']);
    const write = jest.fn().mockResolvedValue(undefined);
    const probe = jest.fn()
      .mockResolvedValueOnce('unreachable').mockResolvedValueOnce('unreachable')
      .mockResolvedValue('accepted');

    await ensureConfigured('/configs', io, () => false, write, probe);

    expect(io.logs).toContain('Não foi possível falar com os servidores — confira a internet deste computador e tente de novo.');
    expect(write).toHaveBeenCalledTimes(1);
    expect(write).toHaveBeenCalledWith('/configs/.env', expect.stringContaining('BFF_URL=https://api.bsdelivery.com.br'));
  });
});

describe('normalizePrinterInterface', () => {
  it('completa "printer:" quando a resposta não tem nenhum prefixo reconhecido', () => {
    expect(normalizePrinterInterface('MP-4200')).toBe('printer:MP-4200');
    expect(normalizePrinterInterface('MP-4200 TH')).toBe('printer:MP-4200 TH');
  });

  it('não mexe quando já tem o prefixo "printer:"', () => {
    expect(normalizePrinterInterface('printer:MP-4200')).toBe('printer:MP-4200');
  });

  it('não mexe numa interface de rede (tcp://...)', () => {
    expect(normalizePrinterInterface('tcp://192.168.0.100')).toBe('tcp://192.168.0.100');
  });

  it('não mexe num caminho de dispositivo absoluto (Linux/Windows)', () => {
    expect(normalizePrinterInterface('/dev/usb/lp0')).toBe('/dev/usb/lp0');
    expect(normalizePrinterInterface('\\\\.\\COM1')).toBe('\\\\.\\COM1');
  });
});

describe('specs/0249 S67 — chave escondida e arquivo só do usuário', () => {
  it('pergunta a chave de API pelo modo que não mostra o que foi colado', async () => {
    const io = buildIO(['', 'MP-4200', '']);
    const questionSecret = jest.fn().mockResolvedValue('chave-secreta');
    const write = jest.fn().mockResolvedValue(undefined);

    await ensureConfigured('/configs', { ...io, questionSecret, close: () => undefined }, () => false, write, acceptedInProduction);

    expect(questionSecret).toHaveBeenCalledTimes(1);
    expect(questionSecret.mock.calls[0][0]).toContain('Chave de API');
    expect(io.questions.some((question) => question.includes('Chave de API'))).toBe(false);
    expect(write.mock.calls[0][1]).toContain('PRINT_API_KEY=chave-secreta');
  });

  const posixOnly = process.platform === 'win32' ? it.skip : it;

  posixOnly('grava o arquivo de configuração com permissão 600', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'print-s67-')), '.env-hml');
    await writeConfigFile(path, 'PRINT_API_KEY=x\n');
    expect(statSync(path).mode & 0o777).toBe(CONFIG_FILE_MODE);
  });

  posixOnly('ao iniciar, fecha para 600 um arquivo antigo com 664', async () => {
    const path = join(mkdtempSync(join(tmpdir(), 'print-s67-')), '.env');
    writeFileSync(path, 'PRINT_API_KEY=x\n', { mode: 0o664 });
    const logs: string[] = [];
    await ensureConfigFilePrivate(path, (message) => logs.push(message), 'linux');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(logs).toHaveLength(1);
  });

  it('arquivo já com 600 não é alterado', async () => {
    const fs = { stat: jest.fn().mockResolvedValue({ mode: 0o100600 }), chmod: jest.fn() };
    await ensureConfigFilePrivate('/x/.env', () => undefined, 'linux', fs);
    expect(fs.chmod).not.toHaveBeenCalled();
  });

  it('no Windows não mexe em permissão', async () => {
    const fs = { stat: jest.fn(), chmod: jest.fn() };
    await ensureConfigFilePrivate('C:\\bs\\.env', () => undefined, 'win32', fs);
    expect(fs.stat).not.toHaveBeenCalled();
  });

  it('falha ao ajustar só avisa, sem interromper', async () => {
    const logs: string[] = [];
    const fs = { stat: jest.fn().mockRejectedValue(new Error('EACCES')), chmod: jest.fn() };
    await expect(ensureConfigFilePrivate('/x/.env', (message) => logs.push(message), 'linux', fs)).resolves.toBeUndefined();
    expect(logs[0]).toContain('EACCES');
  });

  it('a saída do readline fica muda enquanto a chave é digitada', () => {
    const written: string[] = [];
    let muted = false;
    const output = createMutableOutput({ write: (chunk: string) => written.push(String(chunk)) } as unknown as NodeJS.WritableStream, () => muted);
    output.write('Interface: ');
    muted = true;
    output.write('CHAVE-SECRETA');
    muted = false;
    output.write('\n');
    expect(written.join('')).toBe('Interface: \n');
  });
});

